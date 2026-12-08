import uuid
from datetime import UTC, datetime

from .config import settings
from .utils import generate_meeting_title, is_valid_uuid

try:
    from supabase import Client, create_client
except Exception:
    Client = object

    def create_client(*args, **kwargs):
        raise RuntimeError("supabase module not installed")


_client: Client | None = None
_admin_client: Client | None = None


def get_supabase() -> Client:
    global _client
    if _client is None:
        _client = create_client(settings.SUPABASE_URL, settings.SUPABASE_ANON_KEY)
    return _client


def get_supabase_admin() -> Client:
    """Service role client — bypasses RLS. Use only server-side."""
    global _admin_client
    if _admin_client is None:
        _admin_client = create_client(
            settings.SUPABASE_URL, settings.SUPABASE_SERVICE_ROLE_KEY
        )
    return _admin_client


def get_meeting_record(
    supabase, meeting_id: str, org_id: str = None, active_only: bool = False
) -> dict | None:
    """Fetch a meeting by UUID or google_meet_link / Meet title code."""
    if not meeting_id:
        return None

    is_uuid = is_valid_uuid(meeting_id)
    clean_id = meeting_id.replace("https://meet.google.com/", "").strip("/")

    def _run_query(filter_col: str, filter_val: str) -> dict | None:
        query = supabase.table("meetings").select("*").eq(filter_col, filter_val)
        if not is_uuid and active_only:
            query = query.eq("status", "active")
        if org_id:
            query = query.eq("org_id", org_id)
        res = query.order("created_at", desc=True).execute()
        return res.data[0] if res.data else None

    if is_uuid:
        try:
            return _run_query("id", meeting_id)
        except Exception as e:
            from loguru import logger

            logger.warning("[DB] get_meeting_record UUID query failed: {}", e)
            return None

    try:
        found = _run_query("google_meet_link", clean_id)
        if found:
            return found
    except Exception:
        # Deployed DB may omit google_meet_link; fall back to canonical Meet title
        pass

    try:
        return _run_query("title", f"Meet - {clean_id}")
    except Exception as e:
        from loguru import logger

        logger.warning("[DB] get_meeting_record fallback query failed: {}", e)
        return None


def ensure_meeting_record(
    supabase,
    meeting_id: str,
    org_id: str | None = None,
    user_id: str | None = None,
    title: str = "",
) -> dict:
    """Ensure a meeting record exists in Supabase, auto-creating if missing."""
    from loguru import logger

    is_uuid = is_valid_uuid(meeting_id)
    # Non-UUID lookups must only reuse currently active sessions so rejoining a room creates a new row.
    record = get_meeting_record(supabase, meeting_id, org_id, active_only=not is_uuid)
    if record:
        return record
    m_id = meeting_id if is_uuid else str(uuid.uuid4())
    clean_code = (
        meeting_id.replace("https://meet.google.com/", "").strip("/")
        if not is_uuid
        else ""
    )

    final_title = generate_meeting_title(title, clean_code)

    # Coerce placeholders to valid UUIDs where possible
    effective_user_id = user_id if (user_id and is_valid_uuid(user_id)) else None
    effective_org_id = (
        org_id if (org_id and is_valid_uuid(org_id)) else effective_user_id
    )

    insert_data = {
        "id": m_id,
        "title": final_title,
        "attendees": [],
        "start_at": datetime.now(UTC).isoformat(),
        "status": "active",
    }
    if effective_org_id:
        insert_data["org_id"] = effective_org_id
    elif org_id:
        insert_data["org_id"] = org_id

    if effective_user_id:
        insert_data["user_id"] = effective_user_id
    elif user_id:
        insert_data["user_id"] = user_id

    if clean_code:
        insert_data["google_meet_link"] = clean_code

    try:
        res = supabase.table("meetings").insert(insert_data).execute()
        if res.data:
            return res.data[0]
    except Exception as e:
        logger.warning(
            "[DB] Insert meeting failed: {}, checking ownership / retrying", e
        )
        # If collision happened because another org already owns this UUID, fail closed
        if is_uuid:
            existing = get_meeting_record(supabase, meeting_id)
            if (
                existing
                and existing.get("org_id") != org_id
                and existing.get("user_id") != user_id
            ):
                from fastapi import HTTPException

                raise HTTPException(status_code=403, detail="Access denied to meeting")
        if "google_meet_link" in str(e):
            insert_data.pop("google_meet_link", None)
            try:
                res = supabase.table("meetings").insert(insert_data).execute()
                if res.data:
                    return res.data[0]
            except Exception as retry_e:
                logger.error(
                    "[DB] Failed to insert meeting in ensure_meeting_record: {}",
                    retry_e,
                )
        if "23505" in str(e) or "duplicate" in str(e).lower():
            existing_active = get_meeting_record(
                supabase, meeting_id, org_id, active_only=not is_uuid
            )
            if existing_active:
                return existing_active
        raise RuntimeError(f"Failed to persist meeting record for {meeting_id}") from e


def require_scoped_meeting(
    meeting_id: str,
    org_id: str,
    user_id: str = "",
    *,
    create_if_missing: bool = False,
) -> dict:
    """Verify meeting belongs to caller's org; raise 403/404 otherwise."""
    from fastapi import HTTPException

    supabase = get_supabase_admin()
    is_uuid = is_valid_uuid(meeting_id)
    meeting = (
        get_meeting_record(
            supabase,
            meeting_id,
            org_id,
            active_only=bool(create_if_missing and not is_uuid),
        )
        if org_id
        else None
    )
    if not meeting:
        # For auto-created meet_code sessions, only treat another org's *active* session as a conflict;
        # completed rows from another org sharing the same room code must not block new sessions.
        unscoped = get_meeting_record(
            supabase, meeting_id, active_only=bool(create_if_missing and not is_uuid)
        )
        if unscoped:
            m_org = unscoped.get("org_id")
            m_user = unscoped.get("user_id")
            if (org_id and m_org == org_id) or (user_id and m_user == user_id):
                meeting = unscoped
            else:
                raise HTTPException(status_code=403, detail="Access denied to meeting")
    if not meeting and create_if_missing and user_id:
        meeting = ensure_meeting_record(supabase, meeting_id, org_id, user_id)
    if not meeting:
        raise HTTPException(status_code=404, detail="Meeting not found")
    return meeting
