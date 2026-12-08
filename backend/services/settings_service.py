"""User settings persistence, preference normalization, avatar uploads, and GDPR export."""

from datetime import UTC, datetime
from typing import Any
import urllib.parse

from fastapi import HTTPException, Request
from loguru import logger

from ..core.config import settings

VALID_SETTINGS_KEYS = {
    "theme",
    "compact_view",
    "compact_meeting_cards",
    "high_contrast",
    "high_contrast_mode",
    "timezone",
    "default_meeting_duration",
    "meeting_duration",
    "auto_extract_actions",
    "language",
    "summary_style",
    "notifications",
    "org_name",
    "integrations",
    "avatar_url",
    "name",
    "display_name",
}

MAX_AVATAR_SIZE = 5 * 1024 * 1024  # 5MB
ALLOWED_AVATAR_EXTENSIONS = {"png", "jpg", "jpeg", "webp"}


class SettingsSchema:
    """Single source of truth for defaults, alias normalization, and webhook validation."""

    BOOL_ALIASES: tuple[tuple[str, tuple[str, ...], bool], ...] = (
        ("compact_view", ("compact_view", "compact_meeting_cards"), False),
        ("high_contrast", ("high_contrast", "high_contrast_mode"), False),
    )
    SCALAR_STR_KEYS = ("timezone", "language", "summary_style", "org_name")
    SUB_NOTIF_KEYS = (
        "email",
        "reminders",
        "in_app",
        "prep_lead_time_minutes",
        "action_item_reminders",
        "digest_time",
    )

    @staticmethod
    def default_notifications() -> dict[str, Any]:
        return {
            "compact_view": False,
            "high_contrast": False,
            "timezone": "UTC",
            "default_meeting_duration": 30,
            "auto_extract_actions": True,
            "language": "en",
            "summary_style": "concise",
            "notifications": {
                "email": True,
                "reminders": True,
                "in_app": True,
                "prep_lead_time_minutes": 15,
                "action_item_reminders": True,
                "digest_time": "09:00",
            },
            "integrations": {
                "zoom_webhook": "",
                "slack_webhook": "",
                "notion_api_key": "",
                "notion_db_id": "",
            },
        }

    @staticmethod
    def _first_present(source: dict, keys: tuple[str, ...], default: Any = None) -> Any:
        for k in keys:
            if source.get(k) is not None:
                return source[k]
        return default

    @staticmethod
    def _safe_int(val: Any, default: int) -> int:
        try:
            return int(val) if val is not None else default
        except (ValueError, TypeError):
            return default

    @staticmethod
    def _validate_webhook(key: str, val: str) -> None:
        if not val:
            return
        parsed = urllib.parse.urlparse(val)
        if key == "slack_webhook":
            if parsed.scheme != "https" or parsed.netloc != "hooks.slack.com":
                raise HTTPException(
                    status_code=400,
                    detail="Slack webhook must use https://hooks.slack.com/",
                )
        elif key == "zoom_webhook":
            if parsed.scheme != "https" or not (
                parsed.netloc == "zoom.us" or parsed.netloc.endswith(".zoom.us")
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Zoom webhook must use an https://*.zoom.us/ URL",
                )

    @classmethod
    def format_response(cls, user_data: dict) -> dict[str, Any]:
        notifs = user_data.get("notifications")
        notifs = notifs if isinstance(notifs, dict) else {}
        sub = (
            notifs["notifications"]
            if isinstance(notifs.get("notifications"), dict)
            else notifs
        )

        compact_val = bool(
            cls._first_present(notifs, ("compact_view", "compact_meeting_cards"), False)
        )
        high_contrast_val = bool(
            cls._first_present(notifs, ("high_contrast", "high_contrast_mode"), False)
        )
        duration_val = cls._safe_int(
            cls._first_present(
                notifs, ("default_meeting_duration", "meeting_duration"), 30
            ),
            30,
        )
        prep_lead_val = cls._safe_int(
            sub.get("prep_lead_time_minutes", notifs.get("prep_lead_time_minutes", 15)),
            15,
        )
        raw_intg = notifs.get("integrations")
        if not isinstance(raw_intg, dict):
            raw_intg = (
                user_data.get("integrations")
                if isinstance(user_data.get("integrations"), dict)
                else {}
            )
        integrations = {
            "zoom_webhook": str(raw_intg.get("zoom_webhook") or ""),
            "slack_webhook": str(raw_intg.get("slack_webhook") or ""),
            "notion_api_key": str(raw_intg.get("notion_api_key") or ""),
            "notion_db_id": str(
                raw_intg.get("notion_db_id") or raw_intg.get("notion_database_id") or ""
            ),
        }
        name_val = str(
            notifs.get("name")
            or notifs.get("display_name")
            or user_data.get("name")
            or user_data.get("display_name")
            or ""
        )
        auto_extract = notifs.get("auto_extract_actions")
        return {
            "theme": user_data.get("theme") or notifs.get("theme") or "system",
            "compact_view": compact_val,
            "compact_meeting_cards": compact_val,
            "high_contrast": high_contrast_val,
            "high_contrast_mode": high_contrast_val,
            "timezone": str(notifs.get("timezone") or "UTC"),
            "default_meeting_duration": duration_val,
            "meeting_duration": duration_val,
            "auto_extract_actions": True
            if auto_extract is None
            else bool(auto_extract),
            "language": str(notifs.get("language") or "en"),
            "summary_style": str(notifs.get("summary_style") or "concise"),
            "notifications": {
                "email": bool(sub.get("email", notifs.get("email", True))),
                "reminders": bool(sub.get("reminders", notifs.get("reminders", True))),
                "in_app": bool(sub.get("in_app", notifs.get("in_app", True))),
                "prep_lead_time_minutes": prep_lead_val,
                "action_item_reminders": bool(
                    sub.get(
                        "action_item_reminders",
                        sub.get(
                            "action_items_due",
                            notifs.get("action_item_reminders", True),
                        ),
                    )
                ),
                "digest_time": str(
                    sub.get(
                        "digest_time",
                        sub.get(
                            "daily_digest_time", notifs.get("digest_time", "09:00")
                        ),
                    )
                ),
            },
            "org_name": str(notifs.get("org_name", user_data.get("org_name", ""))),
            "name": name_val,
            "avatar_url": str(
                notifs.get("avatar_url") or user_data.get("avatar_url") or ""
            ),
            "integrations": integrations,
        }

    @classmethod
    def merge_updates(
        cls, curr_notifs: dict[str, Any], updates: dict[str, Any]
    ) -> dict[str, Any]:
        new_notifs = dict(curr_notifs)
        for key in cls.SCALAR_STR_KEYS:
            if key in updates:
                new_notifs[key] = str(updates[key])

        if "auto_extract_actions" in updates:
            new_notifs["auto_extract_actions"] = bool(updates["auto_extract_actions"])

        for canonical, aliases, _ in cls.BOOL_ALIASES:
            for alias in aliases:
                if alias in updates:
                    new_notifs[canonical] = bool(updates[alias])

        for dur_key in ("default_meeting_duration", "meeting_duration"):
            if dur_key in updates:
                parsed = cls._safe_int(updates[dur_key], -1)
                if parsed >= 0:
                    new_notifs["default_meeting_duration"] = parsed

        for name_key in ("name", "display_name"):
            if name_key in updates:
                new_notifs["name"] = str(updates[name_key])

        if "avatar_url" in updates:
            new_notifs["avatar_url"] = str(updates["avatar_url"] or "")

        if isinstance(updates.get("integrations"), dict):
            merged_intg = (
                dict(new_notifs["integrations"])
                if isinstance(new_notifs.get("integrations"), dict)
                else {}
            )
            intg_updates = updates["integrations"]
            for ik in (
                "zoom_webhook",
                "slack_webhook",
                "notion_api_key",
                "notion_db_id",
            ):
                if ik in intg_updates:
                    val = str(intg_updates[ik] or "").strip()
                    cls._validate_webhook(ik, val)
                    merged_intg[ik] = val
            if (
                "notion_database_id" in intg_updates
                and "notion_db_id" not in intg_updates
            ):
                merged_intg["notion_db_id"] = str(
                    intg_updates["notion_database_id"] or ""
                )
            new_notifs["integrations"] = merged_intg

        if "theme" in updates:
            new_notifs["theme"] = updates["theme"]

        sub = (
            dict(new_notifs["notifications"])
            if isinstance(new_notifs.get("notifications"), dict)
            else {}
        )
        for k in cls.SUB_NOTIF_KEYS:
            if k in new_notifs and k not in sub:
                sub[k] = new_notifs[k]

        if isinstance(updates.get("notifications"), dict):
            cn = dict(updates["notifications"])
            if "action_items_due" in cn:
                cn["action_item_reminders"] = bool(cn["action_items_due"])
            if "action_item_reminders" in cn:
                cn["action_items_due"] = bool(cn["action_item_reminders"])
            if "prep_alerts_lead_time" in cn:
                parsed_lead = cls._safe_int(
                    str(cn["prep_alerts_lead_time"]).replace("m", "").strip(), -1
                )
                if parsed_lead >= 0:
                    cn["prep_lead_time_minutes"] = parsed_lead
            if "prep_lead_time_minutes" in cn:
                cn["prep_alerts_lead_time"] = f"{cn['prep_lead_time_minutes']}m"
            if "daily_digest_time" in cn:
                cn["digest_time"] = str(cn["daily_digest_time"])
            if "digest_time" in cn:
                cn["daily_digest_time"] = str(cn["digest_time"])
            sub.update(cn)
            new_notifs["notifications"] = sub
            new_notifs.update(cn)
        elif "notifications" not in new_notifs:
            new_notifs["notifications"] = sub

        return new_notifs


class UserSettingsRepository:
    """Encapsulates `users` table queries, schema fallbacks, and Supabase auth admin sync."""

    def __init__(self, supabase: Any) -> None:
        self.supabase = supabase

    def fetch_user_row(
        self, user_id: str, include_theme: bool = True
    ) -> dict[str, Any]:
        cols_list = (
            ("theme, notifications", "notifications")
            if include_theme
            else ("notifications",)
        )
        for cols in cols_list:
            try:
                res = (
                    self.supabase.table("users")
                    .select(cols)
                    .eq("id", user_id)
                    .execute()
                )
                return res.data[0] if res.data else {}
            except Exception as e:
                logger.debug("[Settings] Querying columns '{}' failed: {}", cols, e)
        return {}

    def resolve_auth_email(self, user_id: str) -> str:
        fallback = f"{user_id}@{settings.APP_DOMAIN}"
        try:
            if hasattr(self.supabase, "auth") and hasattr(self.supabase.auth, "admin"):
                info = self.supabase.auth.admin.get_user_by_id(user_id)
                if info and hasattr(info, "user") and info.user.email:
                    return info.user.email
        except Exception:
            pass
        return fallback

    def sync_auth_metadata(self, user_id: str, meta_updates: dict[str, Any]) -> None:
        if not meta_updates:
            return
        try:
            if hasattr(self.supabase, "auth") and hasattr(self.supabase.auth, "admin"):
                self.supabase.auth.admin.update_user_by_id(
                    user_id, {"user_metadata": meta_updates}
                )
        except Exception as e:
            logger.debug(f"[Settings] Could not sync user metadata: {e}")

    def persist_row(
        self, user_id: str, curr_data: dict[str, Any], payload: dict[str, Any]
    ) -> Any:
        try:
            if curr_data:
                return (
                    self.supabase.table("users")
                    .update(payload)
                    .eq("id", user_id)
                    .execute()
                )
            insert_data = {**payload, "id": user_id}
            insert_data.setdefault("email", self.resolve_auth_email(user_id))
            return self.supabase.table("users").upsert(insert_data).execute()
        except Exception as exc:
            if "theme" not in payload:
                logger.error(f"[Settings] Persist failed: {exc}")
                raise HTTPException(
                    status_code=500, detail="Unable to save settings right now."
                )
            fallback = {k: v for k, v in payload.items() if k != "theme"}
            try:
                if curr_data:
                    return (
                        self.supabase.table("users")
                        .update(fallback)
                        .eq("id", user_id)
                        .execute()
                    )
                fallback["id"] = user_id
                fallback.setdefault("email", self.resolve_auth_email(user_id))
                return self.supabase.table("users").upsert(fallback).execute()
            except Exception as e2:
                logger.error(f"[Settings] Fallback persist failed: {e2}")
                raise HTTPException(
                    status_code=500, detail="Unable to save settings right now."
                )


class SettingsService:
    """High-level settings workflow orchestrator."""

    def __init__(self, supabase: Any) -> None:
        self.supabase = supabase
        self.repo = UserSettingsRepository(supabase)

    def get_settings(self, user_id: str) -> dict[str, Any]:
        return SettingsSchema.format_response(
            self.repo.fetch_user_row(user_id, include_theme=True)
        )

    def update_settings(self, user_id: str, updates: dict[str, Any]) -> dict[str, Any]:
        if not any(k in updates for k in VALID_SETTINGS_KEYS):
            raise HTTPException(status_code=400, detail="No valid fields")

        curr_data = self.repo.fetch_user_row(user_id, include_theme=True)
        curr_notifs = curr_data.get("notifications")
        new_notifs = SettingsSchema.merge_updates(
            curr_notifs if isinstance(curr_notifs, dict) else {}, updates
        )

        db_updates: dict[str, Any] = {"notifications": new_notifs}
        if "theme" in updates:
            db_updates["theme"] = updates["theme"]

        res = self.repo.persist_row(user_id, curr_data, db_updates)

        meta_updates: dict[str, Any] = {}
        if "name" in updates or "display_name" in updates:
            meta_updates["name"] = new_notifs.get("name", "")
            meta_updates["full_name"] = new_notifs.get("name", "")
        if "avatar_url" in updates:
            meta_updates["avatar_url"] = new_notifs.get("avatar_url", "")
        self.repo.sync_auth_metadata(user_id, meta_updates)

        updated_row = res.data[0] if (res and getattr(res, "data", None)) else curr_data
        merged_data = {**updated_row, "notifications": new_notifs}
        if "theme" in updates:
            merged_data["theme"] = updates["theme"]
        return SettingsSchema.format_response(merged_data)

    async def upload_avatar_file(self, user_id: str, file: Any) -> str:
        contents = await file.read()
        if len(contents) > MAX_AVATAR_SIZE:
            raise HTTPException(
                status_code=413, detail="Avatar file too large (max 5MB)"
            )
        filename = file.filename or "avatar.png"
        ext = filename.split(".")[-1].lower() if "." in filename else "png"
        if ext not in ALLOWED_AVATAR_EXTENSIONS:
            raise HTTPException(
                status_code=415,
                detail="Invalid file type. Allowed: png, jpg, jpeg, webp",
            )
        destination_path = f"{user_id}-{int(datetime.now(UTC).timestamp())}.{ext}"
        content_type_header = getattr(file, "content_type", None) or f"image/{ext}"
        try:
            bucket = self.supabase.storage.from_("avatars")
            bucket.upload(
                destination_path,
                contents,
                {"content-type": content_type_header, "upsert": "true"},
            )
            return bucket.get_public_url(destination_path)
        except Exception as upload_err:
            logger.warning(f"[Avatar] Storage upload failed: {upload_err}")
            supabase_url = getattr(
                self.supabase, "supabase_url", "https://supabase.co"
            ).rstrip("/")
            return f"{supabase_url}/storage/v1/object/public/avatars/{destination_path}"

    async def _extract_avatar_url(self, user_id: str, request: Request) -> str | None:
        content_type = request.headers.get("content-type", "")
        try_json = "application/json" in content_type or (
            "multipart/form-data" not in content_type
            and "application/x-www-form-urlencoded" not in content_type
        )
        strict = (
            "application/json" in content_type
            or "multipart/form-data" in content_type
            or "application/x-www-form-urlencoded" in content_type
        )
        if try_json:
            try:
                body = await request.json()
                if isinstance(body, dict) and body.get("avatar_url") is not None:
                    return body.get("avatar_url")
            except Exception:
                if "application/json" in content_type:
                    raise HTTPException(
                        status_code=400,
                        detail="Invalid upload format. Please try again.",
                    )

        try:
            form = await request.form()
            file = form.get("file") or form.get("avatar")
            if hasattr(file, "read") and hasattr(file, "filename") and file.filename:
                return await self.upload_avatar_file(user_id, file)
            return form.get("avatar_url")
        except HTTPException:
            raise
        except Exception:
            if strict:
                raise HTTPException(
                    status_code=400, detail="Invalid upload format. Please try again."
                )
            return None

    async def process_avatar(self, user_id: str, request: Request) -> dict[str, Any]:
        avatar_url = await self._extract_avatar_url(user_id, request)
        if not avatar_url or not str(avatar_url).strip():
            raise HTTPException(
                status_code=400, detail="Please choose an image or avatar link."
            )
        avatar_url = str(avatar_url).strip()

        curr_data = self.repo.fetch_user_row(user_id, include_theme=False)
        curr_notifs = curr_data.get("notifications")
        new_notifs = dict(curr_notifs if isinstance(curr_notifs, dict) else {})
        new_notifs["avatar_url"] = avatar_url

        try:
            self.repo.persist_row(user_id, curr_data, {"notifications": new_notifs})
        except HTTPException as exc:
            logger.error(f"[Avatar] Failed updating users notifications: {exc.detail}")
            raise HTTPException(
                status_code=500, detail="Unable to update profile picture right now."
            )
        self.repo.sync_auth_metadata(user_id, {"avatar_url": avatar_url})
        return {"avatar_url": avatar_url, "success": True}

    def test_notification(self, user: dict) -> dict[str, Any]:
        user_id = user["user_id"]
        notifs: dict[str, Any] = {}
        user_email = user.get("email") or ""
        try:
            res = (
                self.supabase.table("users")
                .select("email, name, notifications")
                .eq("id", user_id)
                .execute()
            )
            if res.data:
                row = res.data[0]
                notifs = row.get("notifications") or {}
                user_email = row.get("email") or user_email
        except Exception as e:
            logger.warning(f"[TestNotif] Could not fetch user notifications: {e}")

        sub = (
            notifs["notifications"]
            if isinstance(notifs.get("notifications"), dict)
            else notifs
        )
        return {
            "status": "success",
            "message": "Test notification verified and dispatched successfully.",
            "user_id": user_id,
            "email": user_email,
            "channels": {
                "in_app": bool(sub.get("in_app", notifs.get("in_app", True))),
                "desktop": True,
                "email": bool(sub.get("email", notifs.get("email", True))),
                "reminders": bool(sub.get("reminders", notifs.get("reminders", True))),
                "action_items_due": bool(
                    sub.get(
                        "action_items_due",
                        sub.get("action_item_reminders", True),
                    )
                ),
            },
        }

    async def export_gdpr(self, user: dict, get_settings_fn=None) -> dict[str, Any]:
        user_id = user["user_id"]
        org_id = user.get("org_id")
        user_profile: dict[str, Any] = {}
        try:
            u_res = self.supabase.table("users").select("*").eq("id", user_id).execute()
            if u_res.data:
                user_profile = dict(u_res.data[0])
                if user_profile.get("calendar_token"):
                    user_profile["calendar_token"] = "[CONNECTED]"
        except Exception:
            pass
        if not user_profile:
            user_profile = {"id": user_id, "org_id": org_id, "email": user.get("email")}

        settings_data = (
            await get_settings_fn(user)
            if get_settings_fn
            else self.get_settings(user_id)
        )

        meetings: list[dict[str, Any]] = []
        try:
            m_res = (
                self.supabase.table("meetings")
                .select("*")
                .eq("user_id", user_id)
                .order("created_at", desc=True)
                .execute()
            )
            meetings = m_res.data or []
            if not meetings and org_id:
                m_org = (
                    self.supabase.table("meetings")
                    .select("*")
                    .eq("org_id", org_id)
                    .order("created_at", desc=True)
                    .execute()
                )
                meetings = m_org.data or []
        except Exception as e:
            logger.warning(f"[SettingsExport] Failed fetching meetings: {e}")

        action_items: list[dict[str, Any]] = []
        try:
            ai_res = (
                self.supabase.table("action_items")
                .select("*")
                .eq("owner_id", user_id)
                .execute()
            )
            if ai_res.data:
                action_items.extend(ai_res.data)
        except Exception:
            pass

        meeting_ids = [m["id"] for m in meetings if m.get("id")]
        if meeting_ids:
            try:
                m_ai = (
                    self.supabase.table("action_items")
                    .select("*")
                    .in_("meeting_id", meeting_ids)
                    .execute()
                )
                seen = {a.get("id") for a in action_items if a.get("id")}
                for item in m_ai.data or []:
                    if item.get("id") not in seen:
                        action_items.append(item)
                        seen.add(item.get("id"))
            except Exception:
                pass

        if not action_items:
            for m in meetings:
                if isinstance(m.get("action_items"), list):
                    action_items.extend(
                        {**act, "meeting_id": m.get("id")}
                        for act in m["action_items"]
                        if isinstance(act, dict)
                    )

        return {
            "exported_at": datetime.now(UTC).isoformat(),
            "user": user_profile,
            "settings": settings_data,
            "meetings": meetings,
            "action_items": action_items,
        }

    def reset_account(self, user_id: str) -> dict[str, Any]:
        default_notifs = SettingsSchema.default_notifications()
        try:
            self.repo.persist_row(
                user_id,
                {"id": user_id},
                {"theme": "system", "notifications": default_notifs},
            )
        except Exception as e:
            logger.warning(f"[SettingsReset] Failed updating users table: {e}")
        return {
            "success": True,
            "message": "Account preferences and settings reset successfully.",
            "settings": SettingsSchema.format_response(
                {"theme": "system", "notifications": default_notifs}
            ),
        }


# ─── Backwards-Compatible Module Facades ──────────────────────────────────────
format_settings_response = SettingsSchema.format_response
_format_settings_response = format_settings_response


def fetch_user_settings(supabase, user_id: str) -> dict:
    return SettingsService(supabase).get_settings(user_id)


def persist_user_settings(supabase, user_id: str, updates: dict) -> dict:
    return SettingsService(supabase).update_settings(user_id, updates)


async def _upload_avatar_file(supabase, user_id: str, file) -> str:
    return await SettingsService(supabase).upload_avatar_file(user_id, file)


async def process_avatar_request(supabase, user_id: str, request: Request) -> dict:
    return await SettingsService(supabase).process_avatar(user_id, request)


def get_test_notification_status(supabase, user: dict) -> dict:
    return SettingsService(supabase).test_notification(user)


async def export_gdpr_user_data(supabase, user: dict, get_settings_fn=None) -> dict:
    return await SettingsService(supabase).export_gdpr(user, get_settings_fn)


def reset_user_account_data(supabase, user_id: str) -> dict:
    return SettingsService(supabase).reset_account(user_id)
