"""The one-time revocation of retired-prefix API keys (06.5.10-17, D-23, D-07)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from pathlib import Path

import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import AsyncEngine

from app.core.auth import API_KEY_PREFIX
from tests.migration_harness import load_migration

REVISION = "e5a2c9d3f7b1"
PREVIOUS_HEAD_REVISION = "d4f1b8a2c6e3"
MIGRATION_FILENAME = f"{REVISION}_revoke_retired_api_keys.py"
RETIRED_PREFIX = "clawdi_"
EARLIER_REVOCATION = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)


def test_revocation_is_single_head_and_downgrade_is_a_noop() -> None:
    backend_dir = Path(__file__).parents[1]
    config = Config(str(backend_dir / "alembic.ini"))
    config.set_main_option("script_location", str(backend_dir / "alembic"))
    scripts = ScriptDirectory.from_config(config)

    # Later migrations extend the chain (06.5.10-18 added the next head), so this revision is
    # asserted to sit on the one linear history rather than to be its head; the single-head
    # assertion lives with the newest migration's test.
    assert len(scripts.get_heads()) == 1
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS_HEAD_REVISION
    assert REVISION in {revision.revision for revision in scripts.walk_revisions("base", "heads")}

    migration = load_migration(MIGRATION_FILENAME, "revoke_retired_api_keys_migration")
    assert "not undone" in (migration.downgrade.__doc__ or "")


def _run_on_throwaway_schema(engine: AsyncEngine, check) -> None:
    migration = load_migration(MIGRATION_FILENAME, "revoke_retired_api_keys_migration")
    schema = f"revoke_retired_api_keys_{uuid.uuid4().hex}"

    def run(sync_conn: sa.Connection) -> None:
        old_op = migration.op
        sync_conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        sync_conn.execute(sa.text(f'SET search_path TO "{schema}"'))
        try:
            sync_conn.execute(
                sa.text(
                    """
                    CREATE TABLE api_keys (
                        label varchar(40) PRIMARY KEY,
                        key_prefix varchar(16) NOT NULL,
                        revoked_at timestamptz
                    )
                    """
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


def _seed(conn: sa.Connection) -> None:
    rows = [
        ("retired-active", f"{RETIRED_PREFIX}abcdefgh", None),
        ("retired-managed", f"{RETIRED_PREFIX}managed", None),
        ("retired-revoked", f"{RETIRED_PREFIX}revoked1", EARLIER_REVOCATION),
        ("current-active", f"{API_KEY_PREFIX}abcdefgh", None),
        # The underscore is literal: this prefix is `clawdi` plus one other character.
        ("lookalike", "clawdiXabcdefgh", None),
    ]
    for label, prefix, revoked_at in rows:
        conn.execute(
            sa.text("INSERT INTO api_keys VALUES (:label, :prefix, :revoked_at)"),
            {"label": label, "prefix": prefix, "revoked_at": revoked_at},
        )


def _revocations(conn: sa.Connection) -> dict[str, datetime | None]:
    return {
        row.label: row.revoked_at
        for row in conn.execute(sa.text("SELECT label, revoked_at FROM api_keys"))
    }


def test_revocation_sets_revoked_at_on_retired_prefix_rows_only(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        _seed(conn)

        migration.upgrade()

        revoked = _revocations(conn)
        assert revoked["retired-active"] is not None
        assert revoked["retired-managed"] is not None
        assert revoked["retired-revoked"] == EARLIER_REVOCATION
        assert revoked["current-active"] is None
        assert revoked["lookalike"] is None

        # Idempotent: the rows are already revoked, so a second run changes nothing.
        migration.upgrade()
        assert _revocations(conn) == revoked

    _run_on_throwaway_schema(engine, check)


def test_downgrade_does_not_undo_a_revocation(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        _seed(conn)
        migration.upgrade()
        revoked = _revocations(conn)

        migration.downgrade()

        assert _revocations(conn) == revoked

    _run_on_throwaway_schema(engine, check)
