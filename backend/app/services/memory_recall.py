"""Recall for a runtime's turn, and recall counting.

`recall_for_turn` picks the saved notes a runtime adds to a turn before the model sees it.

Counting bumps `Memory.access_count` when agents retrieve memories. The counter owns a
short-lived database session and never raises. REST searches schedule it as a FastAPI background
task; MCP searches await it before returning so their tool result and recall count stay in step.
In both paths a failed UPDATE can never break search.

Kill switch: `MEMORY_RECALL_COUNTING=false` disables counting entirely
(no deploy needed) if the extra write per agent search ever matters.
"""

from __future__ import annotations

import logging
from uuid import UUID

from pydantic import JsonValue
from sqlalchemy import update

from app.core.config import settings
from app.core.database import async_session_factory
from app.models.memory import Memory
from app.services.memory_provider import BuiltinProvider
from app.services.memory_types import MemoryItem, MemoryProvider

log = logging.getLogger(__name__)

# The categories that describe the user, so they go with every turn whatever it asks.
PINNED_CATEGORIES = ("fact", "preference")
QUERY_MIN_CHARS = 2
QUERY_MAX_CHARS = 500
ITEM_MAX_CHARS = 300
ANSWER_MAX_CHARS = 1500
# A turn waits on this, so a model that is still loading is not waited for.
VECTOR_WAIT_SECONDS = 1.5


async def recall_for_turn(
    provider: MemoryProvider,
    user_id: str,
    query: str,
    limit: int,
    pinned_limit: int,
) -> tuple[list[MemoryItem], list[MemoryItem]]:
    """The owner's notes for one turn: those matching `query`, then the newest pinned ones.

    Never raises for a failing provider: the answer is what could be read. Each note is one line
    of `ITEM_MAX_CHARS` at most, and all of them together hold `ANSWER_MAX_CHARS` at most.
    """
    # Pinned first: a search that fails in the database leaves the session unusable.
    pinned = await _pinned(provider, user_id, pinned_limit + limit) if pinned_limit else []
    matches = await _matches(provider, user_id, query, limit)

    matched = {str(item.get("id")) for item in matches}
    pinned = [item for item in pinned if str(item.get("id")) not in matched][:pinned_limit]

    matches, budget = _capped(matches, ANSWER_MAX_CHARS)
    pinned, _ = _capped(pinned, budget)
    return matches, pinned


async def _matches(
    provider: MemoryProvider, user_id: str, query: str, limit: int
) -> list[MemoryItem]:
    query = query.strip()[:QUERY_MAX_CHARS]
    if len(query) < QUERY_MIN_CHARS:
        return []
    try:
        if isinstance(provider, BuiltinProvider):
            hits = await provider.search(
                user_id,
                query,
                limit=limit,
                strict=True,
                vector_wait_seconds=VECTOR_WAIT_SECONDS,
            )
        else:
            hits = await provider.search(user_id, query, limit=limit)
    except Exception as error:  # noqa: BLE001 — a turn goes on with what could be read
        # The type only: a message can quote the query or a note.
        log.warning("memory_recall_search_failed error=%s", type(error).__name__)
        return []
    return hits[:limit]


async def _pinned(provider: MemoryProvider, user_id: str, limit: int) -> list[MemoryItem]:
    items: list[MemoryItem] = []
    try:
        for category in PINNED_CATEGORIES:
            rows = await provider.list_all(user_id, limit=limit, category=category)
            # An external provider's category filter is not taken on trust.
            items += [row for row in rows if row.get("category") == category]
    except Exception as error:  # noqa: BLE001 — a turn goes on with what could be read
        log.warning("memory_recall_pinned_failed error=%s", type(error).__name__)
    items.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return items


def _capped(items: list[MemoryItem], budget: int) -> tuple[list[MemoryItem], int]:
    """The items that fit in `budget` characters, each cut to one short line, and what is left."""
    kept: list[MemoryItem] = []
    for item in items:
        content = " ".join(str(item.get("content") or "").split())[:ITEM_MAX_CHARS]
        if content and len(content) <= budget:
            budget -= len(content)
            kept.append({**item, "content": content})
    return kept, budget


def recall_counting_enabled() -> bool:
    return settings.memory_recall_counting


async def bump_recall_counts(user_id: UUID, memory_ids: list[UUID]) -> None:
    """Increment access_count for the given memories. Never raises.

    The task owns a short-lived session from the process-wide bounded pool;
    it never reuses the request session or creates an engine per recall.
    """
    if not memory_ids:
        return
    try:
        async with async_session_factory() as db:
            await db.execute(
                update(Memory)
                .where(Memory.user_id == user_id, Memory.id.in_(memory_ids))
                .values(access_count=Memory.access_count + 1)
            )
            await db.commit()
    except Exception:  # noqa: BLE001 — counting must never break anything
        log.warning("memory_recall_count_failed user=%s n=%d", user_id, len(memory_ids))


def recall_ids_from_hits(hits: list[dict[str, JsonValue]]) -> list[UUID]:
    """Parse memory ids out of provider hits; unparseable ids are skipped
    (Mem0-backed hits may carry non-UUID ids — they have no local row to
    count against anyway)."""
    ids: list[UUID] = []
    for m in hits:
        try:
            ids.append(UUID(str(m["id"])))
        except (KeyError, ValueError):
            continue
    return ids
