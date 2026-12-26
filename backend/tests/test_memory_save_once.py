"""One fact, one row: an exact repeat answers with the row that is already there.

Two things save the same words: a runtime add-on, through `POST /v1/memories`, and the model,
through the `memory_create` tool. Only case, whitespace, surrounding quotes and closing
punctuation are ignored, so a correction or a rewording is always a row of its own.
"""

from __future__ import annotations

import asyncio
import uuid

import httpx
import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.memory import Memory
from app.models.user import User
from app.services import memory_provider
from app.services.embedding import EmbeddingUpstreamError
from app.services.memory_provider import BuiltinProvider

DIMENSIONS = 768


class _Embedder:
    async def embed(self, text: str) -> list[float]:
        return [1.0, *([0.0] * (DIMENSIONS - 1))]


class _DeadEmbedder:
    async def embed(self, text: str) -> list[float]:
        raise EmbeddingUpstreamError("the model is away")


async def _rows(db: AsyncSession, user_id: uuid.UUID) -> list[Memory]:
    result = await db.execute(
        select(Memory).where(Memory.user_id == user_id).order_by(Memory.created_at, Memory.id)
    )
    return list(result.scalars().all())


async def _post(client: httpx.AsyncClient, content: str, **extra: object) -> dict[str, object]:
    response = await client.post("/v1/memories", json={"content": content, **extra})
    assert response.status_code == 200, response.text
    return response.json()


async def _memory_create(client: httpx.AsyncClient, content: str) -> str:
    response = await client.post(
        "/v1/mcp/clawdi",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "memory_create", "arguments": {"content": content}},
        },
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert not result.get("isError"), result
    return result["content"][0]["text"]


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("my favourite colour is green", "My favourite colour is green."),
        ("My favourite colour is green!", "  my   favourite\ncolour is GREEN  "),
        ('"I park on level 3."', "I park on level 3"),
        ("\u201cI park on level 3\u201d.", "i park on level 3?!"),
        ("the gate code is on the fridge", "'The gate code is on the fridge'"),
        ("I live on Haupt Stra\u00dfe", "I live on Haupt Stra\u00dfe."),
        ("100%_sure the meeting is at 3\\4", "100%_sure the meeting is at 3\\4."),
    ],
)
async def test_an_exact_repeat_is_the_first_row(
    client: httpx.AsyncClient, db_session: AsyncSession, seed_user: User, first: str, second: str
) -> None:
    saved = await _post(client, first)
    repeated = await _post(client, second)

    assert saved["created"] is True
    assert repeated == {"id": saved["id"], "created": False}
    assert [row.content for row in await _rows(db_session, seed_user.id)] == [first]


async def test_the_first_rows_category_tags_and_source_are_kept(
    client: httpx.AsyncClient, db_session: AsyncSession, seed_user: User
) -> None:
    await _post(client, "I take the 8:12 train", category="preference", tags=["travel"])
    await _post(client, "I take the 8:12 train.", category="fact", source="mcp", tags=["other"])

    [row] = await _rows(db_session, seed_user.id)
    assert (row.category, row.source, row.tags) == ("preference", "manual", ["travel"])


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("my phone number ends in 4411", "my phone number ends in 4417"),
        ("my favourite colour is green", "green is my favourite colour"),
        ("my favourite colour is green", "my favourite colour is not green"),
        ("my favourite colour is green", "my favourite colour is green, mostly"),
        ('the screen is 6"', "the screen is 6"),
        ('she said "yes" and "no"', 'she said "yes" and "no'),
        ("I have 1.5 cats", "I have 15 cats"),
        ("my initials are J.B", "my initials are JB"),
        ("...", "!!!"),
        ("?", "."),
    ],
)
async def test_a_changed_fact_is_a_row_of_its_own(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    seed_user: User,
    first: str,
    second: str,
) -> None:
    saved = await _post(client, first)
    other = await _post(client, second)

    assert other["created"] is True
    assert other["id"] != saved["id"]
    assert len(await _rows(db_session, seed_user.id)) == 2


async def test_another_owners_same_sentence_is_a_row_of_its_own(
    db_session: AsyncSession, seed_user: User
) -> None:
    provider = BuiltinProvider(db_session)
    other_owner = uuid.uuid4()

    theirs = await provider.add(str(other_owner), "my favourite colour is green")
    mine = await provider.add(str(seed_user.id), "my favourite colour is green")

    assert mine["created"] is True
    assert mine["id"] != theirs["id"]
    assert len(await _rows(db_session, seed_user.id)) == 1


async def test_the_tool_after_the_route_stores_nothing_new(
    client: httpx.AsyncClient, db_session: AsyncSession, seed_user: User
) -> None:
    saved = await _post(client, "my favourite colour is green")

    said = await _memory_create(client, "My favourite colour is green.")

    assert said == f"Memory already stored ({str(saved['id'])[:8]})"
    assert len(await _rows(db_session, seed_user.id)) == 1


async def test_the_route_after_the_tool_stores_nothing_new(
    client: httpx.AsyncClient, db_session: AsyncSession, seed_user: User
) -> None:
    said = await _memory_create(client, "my favourite colour is green")
    repeated = await _post(client, "My favourite colour is green.")

    [row] = await _rows(db_session, seed_user.id)
    assert said == f"Memory stored ({str(row.id)[:8]})"
    assert repeated == {"id": str(row.id), "created": False}


async def test_a_repeat_fills_in_a_missing_vector(
    db_session: AsyncSession, seed_user: User
) -> None:
    owner = str(seed_user.id)
    first = await BuiltinProvider(db_session, _DeadEmbedder()).add(owner, "I keep bees")

    repeated = await BuiltinProvider(db_session, _Embedder()).add(owner, "I keep bees.")

    assert repeated == {"id": first["id"], "created": False}
    [row] = await _rows(db_session, seed_user.id)
    await db_session.refresh(row)
    assert row.embedding is not None
    assert row.content == "I keep bees"


async def test_a_repeat_while_the_embedder_is_away_is_still_one_row(
    db_session: AsyncSession, seed_user: User
) -> None:
    owner = str(seed_user.id)
    first = await BuiltinProvider(db_session, _Embedder()).add(owner, "I keep bees")

    repeated = await BuiltinProvider(db_session, _DeadEmbedder()).add(owner, "I keep bees")

    assert repeated == {"id": first["id"], "created": False}
    [row] = await _rows(db_session, seed_user.id)
    await db_session.refresh(row)
    assert row.embedding is not None


async def test_a_save_logs_nothing_of_the_content(
    db_session: AsyncSession, seed_user: User, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level("DEBUG", logger=memory_provider.__name__)
    provider = BuiltinProvider(db_session)

    await provider.add(str(seed_user.id), "my locker is heron")
    await provider.add(str(seed_user.id), "my locker is heron")

    assert "heron" not in caplog.text


@pytest.mark.committed_db
async def test_two_saves_at_the_same_moment_leave_one_row(
    engine, db_session: AsyncSession, seed_user: User
) -> None:
    """The first save is held between its insert and its commit while the second one runs.

    The second cannot see the uncommitted row, so only waiting for the first can keep it from
    adding its own.
    """
    owner = seed_user.id
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    inserted = asyncio.Event()
    release = asyncio.Event()

    try:
        async with sessions() as first_session, sessions() as second_session:
            commit = first_session.commit

            async def held_commit() -> None:
                await first_session.flush()
                inserted.set()
                await release.wait()
                await commit()

            first_session.commit = held_commit  # type: ignore[method-assign]

            first = asyncio.create_task(
                BuiltinProvider(first_session).add(str(owner), "my favourite colour is green")
            )
            await asyncio.wait_for(inserted.wait(), 5)
            second = asyncio.create_task(
                BuiltinProvider(second_session).add(str(owner), "My favourite colour is green.")
            )
            finished_early, _ = await asyncio.wait({second}, timeout=0.5)
            release.set()
            saved, repeated = await asyncio.wait_for(asyncio.gather(first, second), 5)

        assert not finished_early
        assert repeated == {"id": saved["id"], "created": False}
        assert len(await _rows(db_session, owner)) == 1
    finally:
        release.set()
        await db_session.rollback()
        await db_session.execute(delete(Memory).where(Memory.user_id == owner))
        await db_session.commit()
