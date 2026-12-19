"""The one-time `hosted_runtime_states.cli_package_spec` data migration (06.5.10-13, D-03, D-07)."""

from __future__ import annotations

import uuid
from pathlib import Path

import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import AsyncEngine

from app.schemas.runtime import CLI_PACKAGE_SPEC_PREFIX
from tests.migration_harness import load_migration

REVISION = "c3e9a7f1d2b4"
PREVIOUS_HEAD_REVISION = "1426f804ee66"
MIGRATION_FILENAME = f"{REVISION}_iforge_cli_package_spec.py"
RETIRED_PREFIX = "clawdi@"


def test_migration_follows_the_previous_head_and_stays_on_the_single_chain() -> None:
    """Later migrations extend the chain (06.5.10-15 added the next head), so this revision is
    asserted to sit on the one linear history rather than to be its head; the single-head
    assertion lives with the newest migration's test."""
    backend_dir = Path(__file__).parents[1]
    config = Config(str(backend_dir / "alembic.ini"))
    config.set_main_option("script_location", str(backend_dir / "alembic"))
    scripts = ScriptDirectory.from_config(config)

    assert len(scripts.get_heads()) == 1
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS_HEAD_REVISION
    assert REVISION in {revision.revision for revision in scripts.walk_revisions("base", "heads")}


def _specs(conn: sa.Connection) -> dict[str, str | None]:
    return {
        row.environment_id: row.cli_package_spec
        for row in conn.execute(
            sa.text("SELECT environment_id, cli_package_spec FROM hosted_runtime_states")
        )
    }


def _run_on_throwaway_schema(engine: AsyncEngine, check) -> None:
    migration = load_migration(MIGRATION_FILENAME, "iforge_cli_package_spec_migration")
    schema = f"iforge_cli_package_spec_migration_{uuid.uuid4().hex}"

    def run(sync_conn: sa.Connection) -> None:
        old_op = migration.op
        sync_conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        sync_conn.execute(sa.text(f'SET search_path TO "{schema}"'))
        try:
            sync_conn.execute(
                sa.text(
                    """
                    CREATE TABLE hosted_runtime_states (
                        environment_id varchar(40) PRIMARY KEY,
                        cli_package_spec varchar(200)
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


def _seed(conn: sa.Connection, rows: dict[str, str | None]) -> None:
    for environment_id, spec in rows.items():
        conn.execute(
            sa.text("INSERT INTO hosted_runtime_states VALUES (:environment_id, :spec)"),
            {"environment_id": environment_id, "spec": spec},
        )


def test_upgrade_rewrites_only_retired_specs(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        _seed(
            conn,
            {
                "env-zero": f"{RETIRED_PREFIX}0.0.0",
                "env-beta": f"{RETIRED_PREFIX}1.2.3-beta.1",
                "env-current": f"{CLI_PACKAGE_SPEC_PREFIX}2.0.0",
                "env-null": None,
            },
        )

        migration.upgrade()

        expected = {
            "env-zero": f"{CLI_PACKAGE_SPEC_PREFIX}0.0.0",
            "env-beta": f"{CLI_PACKAGE_SPEC_PREFIX}1.2.3-beta.1",
            "env-current": f"{CLI_PACKAGE_SPEC_PREFIX}2.0.0",
            "env-null": None,
        }
        assert _specs(conn) == expected

        # Idempotent: the retired prefix no longer matches, so a second run changes nothing.
        migration.upgrade()
        assert _specs(conn) == expected

    _run_on_throwaway_schema(engine, check)


def test_downgrade_restores_the_retired_prefix(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        before = {
            "env-zero": f"{RETIRED_PREFIX}0.0.0",
            "env-beta": f"{RETIRED_PREFIX}1.2.3-beta.1",
            "env-null": None,
        }
        _seed(conn, before)

        migration.upgrade()
        assert all(
            spec is None or spec.startswith(CLI_PACKAGE_SPEC_PREFIX)
            for spec in _specs(conn).values()
        )

        migration.downgrade()
        assert _specs(conn) == before

    _run_on_throwaway_schema(engine, check)
