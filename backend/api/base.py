"""Shared OOP repositories and service primitives for API routes."""

import asyncio
from collections.abc import Callable
import datetime
import io
from typing import Any, ClassVar
import uuid

import docx
import PyPDF2
from fastapi import HTTPException, UploadFile
from loguru import logger
from qdrant_client.http import models as qmodels

from ..core.config import settings
from ..core.database import get_meeting_record, require_scoped_meeting
from ..memory.embeddings import embed_batch
from ..memory.qdrant_client import get_qdrant, upsert_memories
from ..memory.schemas import MemoryPoint, MemoryType

MAX_FILE_SIZE = 15 * 1024 * 1024  # 15MB
MAX_PDF_PAGES = 200
MAX_EXTRACTED_CHARS = 500_000


class ScopedSupabaseRepo:
    """Tenant-scoped Supabase helper injected with a caller-supplied client."""

    def __init__(self, supabase: Any, user: dict[str, Any] | None = None):
        self.supabase = supabase
        self.user = user if isinstance(user, dict) else {}
        self.org_id: str = self.user.get("org_id") or ""
        self.user_id: str = self.user.get("user_id") or self.user.get("id") or ""

    @staticmethod
    async def run(fn: Callable[[], Any]) -> Any:
        return await asyncio.to_thread(fn)

    def get_meeting_or_404(self, meeting_id: str) -> dict[str, Any]:
        meeting = get_meeting_record(self.supabase, meeting_id, self.org_id)
        if not meeting:
            raise HTTPException(status_code=404, detail="Meeting not found")
        return meeting

    def resolve_meeting_with_access_check(
        self, meeting_id: str, *, required: bool = False
    ) -> dict[str, Any] | None:
        """Fetch org-scoped meeting; reject cross-tenant access with 403."""
        meeting = (
            get_meeting_record(self.supabase, meeting_id, self.org_id)
            if self.org_id
            else None
        )
        if not meeting:
            unscoped = get_meeting_record(self.supabase, meeting_id)
            if unscoped:
                m_org = unscoped.get("org_id")
                m_user = unscoped.get("user_id")
                if (self.org_id and m_org == self.org_id) or (
                    self.user_id and m_user == self.user_id
                ):
                    meeting = unscoped
                else:
                    raise HTTPException(
                        status_code=403, detail="Access denied to meeting"
                    )
        if not meeting and required:
            raise HTTPException(status_code=404, detail="Meeting not found")
        return meeting

    def check_meeting_ids_access(
        self, raw_ids: str | list[str] | tuple[str, ...]
    ) -> None:
        """Verify none of the referenced meeting IDs belong to a different tenant."""
        id_list = [raw_ids] if isinstance(raw_ids, str) else list(raw_ids)
        for m_id in id_list:
            if not m_id or m_id == "global":
                continue
            existing = get_meeting_record(self.supabase, m_id)
            if (
                existing
                and existing.get("org_id") != self.org_id
                and existing.get("user_id") != self.user_id
            ):
                raise HTTPException(status_code=403, detail="Access denied to meeting")

    @staticmethod
    def require_scoped(
        meeting_id: str,
        org_id: str,
        user_id: str = "",
        *,
        create_if_missing: bool = True,
    ) -> dict[str, Any]:
        return require_scoped_meeting(
            meeting_id, org_id, user_id, create_if_missing=create_if_missing
        )

    async def get_calendar_token(self, *, required: bool = True) -> Any:
        res = await self.run(
            lambda: (
                self.supabase.table("users")
                .select("calendar_token")
                .eq("id", self.user_id)
                .execute()
            )
        )
        raw = getattr(res, "data", None)
        row = (
            raw[0]
            if isinstance(raw, list) and raw
            else (raw if isinstance(raw, dict) else None)
        )
        token = row.get("calendar_token") if isinstance(row, dict) else None
        if not token and required:
            raise HTTPException(
                status_code=400, detail="Google Calendar is not connected"
            )
        return token

    async def update_scoped(
        self,
        table: str,
        row_id: str,
        safe_updates: dict[str, Any],
        *,
        org_scoped: bool = True,
    ) -> dict[str, Any]:
        def _op():
            q = self.supabase.table(table).update(safe_updates).eq("id", row_id)
            if org_scoped and self.org_id:
                q = q.eq("org_id", self.org_id)
            return q.execute()

        result = await self.run(_op)
        return result.data[0] if getattr(result, "data", None) else {}


class DocumentTextExtractor:
    """Strategy-backed text extractor for PDF, DOCX, and plain-text uploads."""

    @staticmethod
    def _extract_pdf(bio: io.BytesIO, _raw: bytes) -> str:
        content = ""
        reader = PyPDF2.PdfReader(bio)
        for idx, page in enumerate(reader.pages):
            if idx >= MAX_PDF_PAGES or len(content) >= MAX_EXTRACTED_CHARS:
                break
            text = page.extract_text()
            if text:
                content += text + "\n"
        return content

    @staticmethod
    def _extract_docx(bio: io.BytesIO, _raw: bytes) -> str:
        content = ""
        doc = docx.Document(bio)
        for para in doc.paragraphs:
            if len(content) >= MAX_EXTRACTED_CHARS:
                break
            content += para.text + "\n"
        return content

    @staticmethod
    def _extract_txt(_bio: io.BytesIO, raw: bytes) -> str:
        return raw[:MAX_EXTRACTED_CHARS].decode("utf-8", errors="replace")

    _EXTRACTORS: ClassVar[dict[str, str]] = {
        ".pdf": "_extract_pdf",
        ".docx": "_extract_docx",
        ".txt": "_extract_txt",
    }

    @classmethod
    def sync_extract(cls, raw: bytes, filename: str) -> str:
        lower = filename.lower()
        for ext, method_name in cls._EXTRACTORS.items():
            if lower.endswith(ext):
                return getattr(cls, method_name)(io.BytesIO(raw), raw)[
                    :MAX_EXTRACTED_CHARS
                ]
        raise HTTPException(status_code=400, detail="Unsupported file type")

    @classmethod
    async def extract_upload(cls, file: UploadFile) -> str:
        await file.seek(0)
        raw = await file.read()
        if len(raw) > MAX_FILE_SIZE:
            raise HTTPException(status_code=413, detail="File too large (max 15MB)")
        return await asyncio.to_thread(cls.sync_extract, raw, file.filename or "")


class ContextVectorRepository:
    """Qdrant repository encapsulating org-scoped uploaded_context CRUD & search."""

    def __init__(self, org_id: str, user_id: str = ""):
        self.org_id = org_id
        self.user_id = user_id

    def build_filter(
        self, meeting_id: str | None = None, filename: str | None = None
    ) -> qmodels.Filter:
        conditions = [
            qmodels.FieldCondition(
                key="org_id", match=qmodels.MatchValue(value=self.org_id)
            ),
            qmodels.FieldCondition(
                key="topic", match=qmodels.MatchValue(value="uploaded_context")
            ),
        ]
        if meeting_id is not None:
            conditions.append(
                qmodels.FieldCondition(
                    key="meeting_id", match=qmodels.MatchValue(value=meeting_id)
                )
            )
        if filename is not None:
            conditions.append(
                qmodels.FieldCondition(
                    key="speaker_name", match=qmodels.MatchValue(value=filename)
                )
            )
        return qmodels.Filter(must=conditions)

    @staticmethod
    async def scroll_all(
        client: Any,
        scroll_filter: qmodels.Filter,
        *,
        with_payload: bool | list[str] = True,
        with_vectors: bool = False,
        page_size: int = 250,
    ) -> list[Any]:
        """Cursor-paginated scroll to fetch all matching Qdrant points safely."""
        all_points: list[Any] = []
        offset = None
        while True:
            results, next_offset = await client.scroll(
                collection_name=settings.QDRANT_COLLECTION,
                scroll_filter=scroll_filter,
                limit=page_size,
                offset=offset,
                with_payload=with_payload,
                with_vectors=with_vectors,
            )
            all_points.extend(results)
            if next_offset is None or not results:
                break
            offset = next_offset
        return all_points

    async def ingest_document(self, meeting_id: str, file: UploadFile) -> int:
        text = await DocumentTextExtractor.extract_upload(file)
        if not text.strip():
            raise HTTPException(status_code=400, detail="File is empty")

        chunks = [text[i : i + 1000] for i in range(0, len(text), 1000)]
        valid_chunks = [c for c in chunks if c.strip()]
        vectors = await embed_batch(valid_chunks)
        today_str = datetime.datetime.now().strftime("%Y-%m-%d")

        points = [
            MemoryPoint(
                id=str(uuid.uuid4()),
                vector=vector,
                text=chunk,
                org_id=self.org_id,
                user_id=self.user_id,
                meeting_id=meeting_id,
                memory_type=MemoryType.KEY_TOPIC,
                meeting_date=today_str,
                topic="uploaded_context",
                speaker_name=file.filename,
                timestamp_ms=idx,
                priority=idx,
            )
            for idx, (chunk, vector) in enumerate(zip(valid_chunks, vectors))
        ]
        await upsert_memories(points)
        return len(points)

    async def delete_points(self, meeting_id: str, filename: str | None = None) -> None:
        client = await get_qdrant()
        await client.delete(
            collection_name=settings.QDRANT_COLLECTION,
            points_selector=self.build_filter(meeting_id=meeting_id, filename=filename),
        )

    async def list_files(self, meeting_id: str | None = None) -> list[dict[str, Any]]:
        client = await get_qdrant()
        fields = (
            ["speaker_name"]
            if meeting_id is not None
            else ["speaker_name", "meeting_id", "meeting_date"]
        )
        points = await self.scroll_all(
            client, self.build_filter(meeting_id=meeting_id), with_payload=fields
        )
        counts: dict[tuple[str, ...], int] = {}
        for pt in points:
            fname = pt.payload.get("speaker_name", "Unknown File")
            key = (
                (fname,)
                if meeting_id is not None
                else (
                    fname,
                    pt.payload.get("meeting_id", "Unknown Meeting"),
                    pt.payload.get("meeting_date", "Unknown Date"),
                )
            )
            counts[key] = counts.get(key, 0) + 1
        if meeting_id is not None:
            return [{"filename": k[0], "chunks": v} for k, v in counts.items()]
        return [
            {"filename": k[0], "meeting_id": k[1], "date": k[2], "chunks": v}
            for k, v in counts.items()
        ]

    async def rename_file(
        self, meeting_id: str, old_filename: str, new_filename: str
    ) -> int:
        client = await get_qdrant()
        points = await self.scroll_all(
            client,
            self.build_filter(meeting_id=meeting_id, filename=old_filename),
            with_payload=False,
        )
        point_ids = [pt.id for pt in points]
        if not point_ids:
            raise HTTPException(
                status_code=404, detail=f"No points found for file '{old_filename}'"
            )
        await client.set_payload(
            collection_name=settings.QDRANT_COLLECTION,
            payload={"speaker_name": new_filename},
            points=point_ids,
            wait=True,
        )
        return len(point_ids)

    async def get_file_content(self, meeting_id: str, filename: str) -> str:
        client = await get_qdrant()
        points = await self.scroll_all(
            client,
            self.build_filter(meeting_id=meeting_id, filename=filename),
            with_payload=True,
        )
        points.sort(
            key=lambda pt: (
                pt.payload.get("priority")
                if pt.payload.get("priority") is not None
                else pt.payload.get("timestamp_ms", 0)
            )
        )
        return "\n\n".join(pt.payload.get("text", "") for pt in points)


async def run_qdrant_op(coro: Any, error_detail: str) -> Any:
    """Translate unexpected vector-store failures into clean 500 HTTP responses."""
    try:
        return await coro
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("[QdrantOp] {}: {}", error_detail, exc)
        raise HTTPException(status_code=500, detail=error_detail)
