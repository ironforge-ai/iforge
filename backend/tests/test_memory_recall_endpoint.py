"""`POST /v1/memories/recall`: the notes a runtime adds to a turn before the model sees it.

Owner-only, strict about what matches, capped in size and quick whatever the query or the
embedding model's state. Every request here carries a real, scoped API key, so the scope check
that runs is the shipped one.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
import uuid
from collections.abc import AsyncIterator, Sequence
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import pytest_asyncio
from httpx import ASGITransport
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_session
from app.main import app
from app.models.memory import Memory
from app.models.user import User
from app.services import memory_provider
from app.services.api_key import mint_api_key
from app.services.embedding import LocalEmbedder
from app.services.memory_types import MemoryItem, MemoryProviderUnavailableError

DIMENSIONS = 768
RECALL_LOGGER = "app.services.memory_recall"


def _vector(distance: float) -> list[float]:
    """A unit vector at `distance` (cosine) from `_vector(0)`."""
    cosine = 1 - distance
    return [cosine, math.sqrt(1 - cosine * cosine), *([0.0] * (DIMENSIONS - 2))]


class _FixedEmbedder:
    """Every query embeds to the same vector; a row's distance is set when it is stored."""

    async def embed(self, text: str) -> list[float]:
        return _vector(0)


async def _remember(
    db: AsyncSession,
    user_id: uuid.UUID,
    content: str,
    category: str = "fact",
    *,
    age_minutes: int = 0,
    embedding: list[float] | None = None,
) -> str:
    memory = Memory(
        user_id=user_id,
        content=content,
        category=category,
        source="manual",
        embedding=embedding,
        created_at=datetime.now(UTC) - timedelta(minutes=age_minutes),
    )
    db.add(memory)
    await db.commit()
    return str(memory.id)


@pytest_asyncio.fixture
async def recall_client(db_session: AsyncSession, seed_user: User):
    """`recall_client(scopes)` is a client whose requests carry a key with those scopes."""
    clients: list[httpx.AsyncClient] = []

    async def _session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = _session
    user_id = seed_user.id

    async def make(scopes: Sequence[str] = ("memories:read",)) -> httpx.AsyncClient:
        minted = await mint_api_key(db_session, user_id=user_id, label="recall", scopes=[*scopes])
        client = httpx.AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
            headers={"Authorization": f"Bearer {minted.raw_key}"},
        )
        clients.append(client)
        return client

    yield make
    for client in clients:
        await client.aclose()


async def _recall(client: httpx.AsyncClient, **body: object) -> dict[str, list[dict[str, str]]]:
    response = await client.post("/v1/memories/recall", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def _contents(items: list[dict[str, str]]) -> list[str]:
    return [item["content"] for item in items]


@pytest.mark.asyncio
async def test_recall_answer_is_never_stored_on_the_way(recall_client) -> None:
    client = await recall_client()

    response = await client.post("/v1/memories/recall", json={})

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_recall_never_answers_with_another_owners_memories(
    db_session: AsyncSession, seed_user: User, recall_client
) -> None:
    other = User(
        clerk_id=f"test_other_{uuid.uuid4().hex}", email="other@clawdi.local", name="Other"
    )
    db_session.add(other)
    await db_session.commit()
    await _remember(db_session, other.id, "the launch code is heron")
    await _remember(db_session, seed_user.id, "the launch window is Tuesday")

    answer = await _recall(await recall_client(), query="launch")

    assert _contents(answer["matches"]) == ["the launch window is Tuesday"]
    assert answer["pinned"] == []


@pytest.mark.asyncio
async def test_recall_needs_the_memories_read_scope(recall_client) -> None:
    client = await recall_client(["memories:write"])

    response = await client.post("/v1/memories/recall", json={"query": "launch"})

    assert response.status_code == 403, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(("distance", "matched"), [(0.60, True), (0.75, False)])
async def test_recall_matches_by_vector_only_under_the_strict_distance(
    db_session: AsyncSession,
    seed_user: User,
    recall_client,
    monkeypatch: pytest.MonkeyPatch,
    distance: float,
    matched: bool,
) -> None:
    monkeypatch.setattr(memory_provider, "resolve_embedder", _FixedEmbedder)
    # No word in common with the query, and a category that is never pinned.
    await _remember(db_session, seed_user.id, "bravo", "decision", embedding=_vector(distance))

    answer = await _recall(await recall_client(), query="zzq kkv")

    assert _contents(answer["matches"]) == (["bravo"] if matched else [])


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["", "a", "   ", " a "])
async def test_recall_answers_pinned_only_for_a_query_under_two_characters(
    db_session: AsyncSession, seed_user: User, recall_client, query: str
) -> None:
    await _remember(db_session, seed_user.id, "a fact about a cat")

    answer = await _recall(await recall_client(), query=query)

    assert answer["matches"] == []
    assert _contents(answer["pinned"]) == ["a fact about a cat"]


@pytest.mark.asyncio
async def test_recall_cuts_a_long_query_to_500_characters(
    db_session: AsyncSession, seed_user: User, recall_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[str] = []

    class _Recording(_FixedEmbedder):
        async def embed(self, text: str) -> list[float]:
            seen.append(text)
            return await super().embed(text)

    monkeypatch.setattr(memory_provider, "resolve_embedder", _Recording)
    client = await recall_client()

    await _recall(client, query="q" * 2000)

    assert seen == ["q" * 500]


@pytest.mark.asyncio
async def test_pinned_holds_the_newest_facts_and_preferences_not_already_matched(
    db_session: AsyncSession, seed_user: User, recall_client
) -> None:
    user_id = seed_user.id
    matched = await _remember(db_session, user_id, "the heron nests by the pond", age_minutes=0)
    await _remember(db_session, user_id, "fact one", "fact", age_minutes=1)
    await _remember(db_session, user_id, "preference two", "preference", age_minutes=2)
    await _remember(db_session, user_id, "decision", "decision", age_minutes=3)
    await _remember(db_session, user_id, "pattern", "pattern", age_minutes=4)
    await _remember(db_session, user_id, "fact three", "fact", age_minutes=5)
    await _remember(db_session, user_id, "preference four", "preference", age_minutes=6)

    answer = await _recall(await recall_client(), query="heron", pinned_limit=3)

    assert [item["id"] for item in answer["matches"]] == [matched]
    assert _contents(answer["pinned"]) == ["fact one", "preference two", "fact three"]


@pytest.mark.asyncio
async def test_recall_makes_each_note_one_line_of_at_most_300_characters(
    db_session: AsyncSession, seed_user: User, recall_client
) -> None:
    await _remember(db_session, seed_user.id, "x" * 900, age_minutes=1)
    await _remember(db_session, seed_user.id, "first line\r\nsecond\n\n\tthird\u2028fourth")

    answer = await _recall(await recall_client())

    assert _contents(answer["pinned"]) == ["first line second third fourth", "x" * 300]


@pytest.mark.asyncio
async def test_recall_holds_at_most_1500_characters_matches_first(
    db_session: AsyncSession, seed_user: User, recall_client
) -> None:
    user_id = seed_user.id
    matched = await _remember(db_session, user_id, f"heron {'m' * 400}", "decision")
    for index in range(20):
        await _remember(db_session, user_id, f"{index:02d} {'p' * 400}", age_minutes=index + 1)

    answer = await _recall(await recall_client(), query="heron", pinned_limit=20)

    assert [item["id"] for item in answer["matches"]] == [matched]
    items = answer["matches"] + answer["pinned"]
    assert sum(len(item["content"]) for item in items) == 1500
    assert [item["content"][:2] for item in answer["pinned"]] == ["00", "01", "02", "03"]


@pytest.mark.asyncio
async def test_recall_does_not_wait_for_a_loading_embedding_model(
    db_session: AsyncSession, seed_user: User, recall_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    loads: list[object] = []
    model = object()

    def slow_load() -> object:
        loads.append(model)
        time.sleep(5)
        return model

    embedder = LocalEmbedder()
    monkeypatch.setattr(LocalEmbedder, "_load_model", staticmethod(slow_load))
    monkeypatch.setattr(memory_provider, "resolve_embedder", lambda: embedder)
    await _remember(db_session, seed_user.id, "the heron nests by the pond", "decision")
    await _remember(db_session, seed_user.id, "the user is called Sam")
    client = await recall_client()

    started = time.monotonic()
    answer = await _recall(client, query="heron")
    elapsed = time.monotonic() - started

    assert elapsed < 2, elapsed
    assert _contents(answer["matches"]) == ["the heron nests by the pond"]
    assert _contents(answer["pinned"]) == ["the user is called Sam"]
    load = embedder._initialization_task
    assert load is not None and not load.done()
    assert await asyncio.wait_for(load, 10) is model
    assert loads == [model]


class _FailingSearch:
    """A provider like Mem0: plain `search` only, and its search does not answer."""

    def __init__(self, pinned: list[MemoryItem], error: Exception) -> None:
        self.pinned = pinned
        self.error = error

    async def search(
        self, user_id: str, query: str, limit: int = 50, category: str | None = None
    ) -> list[MemoryItem]:
        raise self.error

    async def list_all(
        self,
        user_id: str,
        limit: int = 50,
        offset: int = 0,
        category: str | None = None,
        order: str = "desc",
    ) -> list[MemoryItem]:
        return [item for item in self.pinned if item["category"] == category]


@pytest.mark.asyncio
async def test_recall_answers_with_what_is_left_when_a_provider_search_fails(
    recall_client, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    provider = _FailingSearch(
        [{"id": "mem0-1", "content": "the user is called Sam", "category": "fact"}],
        MemoryProviderUnavailableError("upstream said: heron secret words"),
    )

    async def fake_provider(user_id: str, db: AsyncSession) -> _FailingSearch:
        return provider

    monkeypatch.setattr("app.routes.memories.get_memory_provider", fake_provider)
    client = await recall_client()

    with caplog.at_level(logging.DEBUG):
        answer = await _recall(client, query="heron secret words")

    assert answer["matches"] == []
    assert _contents(answer["pinned"]) == ["the user is called Sam"]
    warnings = [record for record in caplog.records if record.name == RECALL_LOGGER]
    assert [record.levelno for record in warnings] == [logging.WARNING]
    assert "MemoryProviderUnavailableError" in warnings[0].getMessage()
    assert "heron secret words" not in caplog.text
    assert "called Sam" not in caplog.text


@pytest.mark.asyncio
async def test_recall_keeps_the_pinned_notes_when_the_text_search_breaks_in_the_database(
    db_session: AsyncSession,
    seed_user: User,
    recall_client,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def broken_search(self: memory_provider.BuiltinProvider, *args: object) -> None:
        await self.db.execute(text("SELECT * FROM no_such_table WHERE 'heron words' = ''"))

    monkeypatch.setattr(memory_provider.BuiltinProvider, "_search_fts", broken_search)
    await _remember(db_session, seed_user.id, "the user is called Sam")
    client = await recall_client()

    with caplog.at_level(logging.DEBUG):
        answer = await _recall(client, query="heron words")

    assert answer["matches"] == []
    assert _contents(answer["pinned"]) == ["the user is called Sam"]
    warnings = [record for record in caplog.records if record.name == RECALL_LOGGER]
    assert len(warnings) == 1
    assert "heron words" not in caplog.text


@pytest.mark.asyncio
async def test_a_failed_vector_search_logs_no_query(
    db_session: AsyncSession,
    seed_user: User,
    recall_client,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _Echoing:
        async def embed(self, text: str) -> list[float]:
            raise RuntimeError(f"cannot embed {text}")

    monkeypatch.setattr(memory_provider, "resolve_embedder", _Echoing)
    await _remember(db_session, seed_user.id, "the heron nests by the pond", "decision")
    client = await recall_client()

    with caplog.at_level(logging.DEBUG):
        answer = await _recall(client, query="heron")

    assert _contents(answer["matches"]) == ["the heron nests by the pond"]
    assert "cannot embed" not in caplog.text


@pytest.mark.asyncio
async def test_recall_counts_the_matches_and_never_the_pinned_notes(
    db_session: AsyncSession, seed_user: User, recall_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    counted: list[tuple[uuid.UUID, list[uuid.UUID]]] = []

    async def record(user_id: uuid.UUID, memory_ids: list[uuid.UUID]) -> None:
        counted.append((user_id, memory_ids))

    monkeypatch.setattr("app.routes.memories.bump_recall_counts", record)
    user_id = seed_user.id
    matched = await _remember(db_session, user_id, "the heron nests by the pond", "decision")
    await _remember(db_session, user_id, "the user is called Sam")
    client = await recall_client()

    await _recall(client, query="heron")
    await _recall(client, query="")

    assert counted == [(user_id, [uuid.UUID(matched)])]
