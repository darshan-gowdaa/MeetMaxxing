"""Uploaded context document management and Q&A endpoints."""

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from loguru import logger
from pydantic import BaseModel

from ..agents.docs_qa_agent import run_docs_qa_agent
from ..agents.memory_agent import run_memory_agent
from ..core import database as _db
from ..core.auth import get_current_user
from .base import (
    ContextVectorRepository,
    DocumentTextExtractor,
    ScopedSupabaseRepo,
    run_qdrant_op,
)

router = APIRouter(prefix="/context", tags=["context"])

extract_text_from_file = DocumentTextExtractor.extract_upload


def _ctx_repo(user: dict) -> ContextVectorRepository:
    return ContextVectorRepository(user["org_id"], user.get("user_id", ""))


@router.post("/upload")
async def upload_context(
    meeting_id: str = Form(...),
    file: UploadFile = File(...),
    user: dict = Depends(get_current_user),
):
    count = await run_qdrant_op(
        _ctx_repo(user).ingest_document(meeting_id, file),
        "Failed to upload and process document context. Please try again.",
    )
    return {
        "status": "success",
        "message": f"Successfully uploaded {file.filename} and processed {count} chunks.",
    }


class ContextChatRequest(BaseModel):
    meeting_id: str
    query: str
    target_file: list[str] | str | None = None


@router.post("/chat")
async def chat_context(req: ContextChatRequest, user: dict = Depends(get_current_user)):
    ScopedSupabaseRepo(_db.get_supabase_admin(), user).check_meeting_ids_access(
        req.meeting_id
    )
    try:
        if req.target_file:
            res = await run_docs_qa_agent(
                question=req.query,
                org_id=user["org_id"],
                user_id=user["user_id"],
                filters={"meeting_id": req.meeting_id, "speaker_name": req.target_file},
            )
            default_agent = "Docs QA Agent"
        else:
            res = await run_memory_agent(
                question=req.query,
                org_id=user["org_id"],
                user_id=user["user_id"],
                filters={"current_meeting_id": req.meeting_id},
            )
            default_agent = "Memory Agent"
        return {
            "answer": res.get("answer"),
            "powered_by": res.get("powered_by", default_agent),
            "sources": res.get("sources", []),
        }
    except Exception as exc:
        logger.error("Error in chat_context: {}", exc, exc_info=True)
        return {
            "answer": "Sorry, I couldn't answer that question right now. Please try again."
        }


class ContextClearRequest(BaseModel):
    meeting_id: str


@router.post("/clear")
async def clear_context(
    req: ContextClearRequest, user: dict = Depends(get_current_user)
):
    await run_qdrant_op(
        _ctx_repo(user).delete_points(req.meeting_id),
        "Failed to clear uploaded context. Please try again.",
    )
    return {"status": "success", "message": "Uploaded context cleared successfully."}


@router.get("/files")
async def list_all_files(user: dict = Depends(get_current_user)):
    files = await run_qdrant_op(
        _ctx_repo(user).list_files(), "Failed to list files. Please try again."
    )
    return {"files": files}


@router.get("/files/{meeting_id}")
async def list_files(meeting_id: str, user: dict = Depends(get_current_user)):
    files = await run_qdrant_op(
        _ctx_repo(user).list_files(meeting_id),
        "Failed to list files for meeting. Please try again.",
    )
    return {"files": files}


class ContextClearFileRequest(BaseModel):
    meeting_id: str
    filename: str


@router.post("/clear_file")
async def clear_file(
    req: ContextClearFileRequest, user: dict = Depends(get_current_user)
):
    await run_qdrant_op(
        _ctx_repo(user).delete_points(req.meeting_id, req.filename),
        "Failed to clear file. Please try again.",
    )
    return {"status": "success", "message": f"File {req.filename} cleared."}


class ContextRenameFileRequest(BaseModel):
    meeting_id: str
    old_filename: str
    new_filename: str


@router.post("/rename_file")
async def rename_file(
    req: ContextRenameFileRequest, user: dict = Depends(get_current_user)
):
    updated = await run_qdrant_op(
        _ctx_repo(user).rename_file(req.meeting_id, req.old_filename, req.new_filename),
        "Failed to rename file. Please try again.",
    )
    return {
        "status": "success",
        "message": f"File renamed to {req.new_filename}.",
        "updated": updated,
    }


class ContextFileContentRequest(BaseModel):
    meeting_id: str
    filename: str


@router.post("/file_content")
async def get_file_content(
    req: ContextFileContentRequest, user: dict = Depends(get_current_user)
):
    content = await run_qdrant_op(
        _ctx_repo(user).get_file_content(req.meeting_id, req.filename),
        "Failed to retrieve file content. Please try again.",
    )
    return {"content": content}
