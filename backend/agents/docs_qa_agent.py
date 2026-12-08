"""Docs QA Agent — answers questions about uploaded documents with rich Markdown."""

from typing import Any

from ..memory.embeddings import embed_query
from ..memory.qdrant_client import search_memories
from ..memory.schemas import MemoryFilter
from .base import BaseRagAgent

_SYSTEM_PROMPT = """Role: Document Intelligence Specialist. You are an expert AI answering questions about uploaded documents with clarity and rich Markdown.
Rules:
1. Answer directly and concisely using structured Markdown with bullet points or tables where appropriate.
2. If the provided context is relevant, use it. Do NOT include inline citations like [Context 0] in the text.
3. If context is NOT relevant or insufficient, state clearly that the uploaded documents do not contain this information, then provide helpful general context if applicable.
4. Output valid JSON matching this schema:
{
  "answer": "Structured markdown answer...",
  "confidence": "high|medium|low",
  "sources_used": [0, 1]
}"""


class DocsQAAgent(BaseRagAgent):
    """RAG agent scoped strictly to `uploaded_context` document chunks in Qdrant."""

    name = "DocsQAAgent"
    system_prompt = _SYSTEM_PROMPT
    error_answer = "An error occurred while querying documents. Please try again."

    def _format_context_item(self, idx: int, r: Any) -> tuple[str, dict[str, Any]]:
        line = (
            f"[Context {idx}] File: {r.speaker_name or 'Document'} "
            f"(Meeting {r.meeting_id})\n{r.text}"
        )
        src = {
            "index": idx,
            "meeting_id": r.meeting_id,
            "speaker_name": r.speaker_name,
            "excerpt": f"{r.text[:200]}..." if len(r.text) > 200 else r.text,
            "score": round(r.score, 3),
        }
        return line, src

    async def retrieve(
        self, question: str, org_id: str, user_id: str, filters: dict[str, Any]
    ) -> tuple[list[Any], dict[str, Any]]:
        mem_filter = MemoryFilter(
            org_id=org_id,
            user_id=filters.get("user_id") or user_id,
            meeting_id=filters.get("meeting_id"),
            speaker_name=filters.get("speaker_name"),
            topic="uploaded_context",
        )
        query_vec = await embed_query(question, user_id=user_id)
        results = await search_memories(
            query_vector=query_vec, memory_filter=mem_filter, limit=6
        )
        return results, {}

    def build_prompt(
        self, question: str, context_block: str, extra: dict[str, Any]
    ) -> str:
        return (
            f"Question: {question}\n\n"
            f"Retrieved context from documents:\n{context_block or '(No relevant document context found)'}\n\n"
            "Answer the question based on the document context above. Ensure valid JSON output:\n"
            '{\n  "answer": "...",\n  "confidence": "high|medium|low",\n  "sources_used": [0, 1]\n}'
        )


_AGENT = DocsQAAgent()
_build_context_block = _AGENT._build_context_block


async def run_docs_qa_agent(
    question: str,
    org_id: str,
    user_id: str,
    filters: dict | None = None,
) -> dict:
    return await _AGENT.run(
        question=question, org_id=org_id, user_id=user_id, filters=filters
    )
