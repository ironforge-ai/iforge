"""The channel-message dedup marker key moves from `clawdi_system` to `iforge_system`
(06.5.10-18, D-07)."""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import AsyncEngine

from tests.migration_harness import load_migration

REVISION = "f6b3d1e8a4c2"
PREVIOUS_HEAD_REVISION = "e5a2c9d3f7b1"
MIGRATION_FILENAME = f"{REVISION}_iforge_channel_marker.py"
RETIRED_KEY = "_".join(("clawdi", "system"))
CURRENT_KEY = "iforge_system"


def test_marker_migration_sits_on_top_of_the_previous_head_in_one_line() -> None:
    backend_dir = Path(__file__).parents[1]
    config = Config(str(backend_dir / "alembic.ini"))
    config.set_main_option("script_location", str(backend_dir / "alembic"))
    scripts = ScriptDirectory.from_config(config)

    [head] = scripts.get_heads()
    assert REVISION in {revision.revision for revision in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS_HEAD_REVISION


def _run_on_throwaway_schema(engine: AsyncEngine, check) -> None:
    migration = load_migration(MIGRATION_FILENAME, "iforge_channel_marker_migration")
    schema = f"iforge_channel_marker_{uuid.uuid4().hex}"

    def run(sync_conn: sa.Connection) -> None:
        old_op = migration.op
        sync_conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        sync_conn.execute(sa.text(f'SET search_path TO "{schema}"'))
        try:
            sync_conn.execute(
                sa.text(
                    "CREATE TABLE channel_messages (label varchar(40) PRIMARY KEY, payload jsonb)"
                )
            )
            migration.op = Operations(MigrationContext.configure(sync_conn))
            check(migration, sync_conn)
        finally:
            migration.op = old_op

    sync_engine = create_engine(engine.url.set(drivername="postgresql+psycopg2"))
    try:
        with sync_engine.begin() as conn:
            run(conn)
    finally:
        with sync_engine.begin() as conn:
            conn.execute(sa.text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        sync_engine.dispose()


def _seed(conn: sa.Connection) -> dict[str, object]:
    rows: dict[str, object] = {
        "tutorial": {RETIRED_KEY: "telegram_unpaired_tutorial", "message_id": 7},
        "tutorial-structured": {RETIRED_KEY: {"kind": "discord_unpaired_tutorial"}, "n": 1},
        "ordinary": {"text": "hello", "message_id": 8},
        "already-current": {CURRENT_KEY: "telegram_unpaired_tutorial"},
        "not-an-object": [RETIRED_KEY],
        "null-payload": None,
    }
    for label, payload in rows.items():
        conn.execute(
            sa.text("INSERT INTO channel_messages VALUES (:label, CAST(:payload AS jsonb))"),
            {"label": label, "payload": None if payload is None else json.dumps(payload)},
        )
    return rows


def _payloads(conn: sa.Connection) -> dict[str, object]:
    return {
        row.label: row.payload
        for row in conn.execute(sa.text("SELECT label, payload FROM channel_messages"))
    }


def test_upgrade_renames_the_marker_key_and_keeps_its_value(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        seeded = _seed(conn)

        migration.upgrade()

        after = _payloads(conn)
        assert after["tutorial"] == {CURRENT_KEY: "telegram_unpaired_tutorial", "message_id": 7}
        assert after["tutorial-structured"] == {
            CURRENT_KEY: {"kind": "discord_unpaired_tutorial"},
            "n": 1,
        }
        assert RETIRED_KEY not in after["tutorial"]
        for untouched in ("ordinary", "already-current", "not-an-object", "null-payload"):
            assert after[untouched] == seeded[untouched]

        # Idempotent: no retired key is left, so a second pass changes nothing.
        migration.upgrade()
        assert _payloads(conn) == after

    _run_on_throwaway_schema(engine, check)


def test_downgrade_restores_the_retired_key(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        seeded = _seed(conn)
        migration.upgrade()

        migration.downgrade()

        restored = _payloads(conn)
        # A row already holding the new key is renamed back too: the downgrade is the inverse
        # of the upgrade, and the older code reads only the retired key.
        assert restored.pop("already-current") == {RETIRED_KEY: "telegram_unpaired_tutorial"}
        assert restored == {k: v for k, v in seeded.items() if k != "already-current"}

    _run_on_throwaway_schema(engine, check)
