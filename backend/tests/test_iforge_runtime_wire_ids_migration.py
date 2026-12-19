"""The one-time wire-id data migration (06.5.10-15, D-19 (b), D-07).

The retired spellings come from the migration's own mapping, so this file never writes a retired
wire id as a literal.
"""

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
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncEngine

import app.models.channel  # noqa: F401  (registers channel_messages)
import app.models.hosted_runtime  # noqa: F401
import app.models.runtime_observation  # noqa: F401
from app.models.base import Base
from tests.migration_harness import load_migration

REVISION = "d4f1b8a2c6e3"
PREVIOUS_HEAD_REVISION = "c3e9a7f1d2b4"
MIGRATION_FILENAME = f"{REVISION}_iforge_runtime_wire_ids.py"

# JSONB columns the migration deliberately leaves alone: the session high-water maps hold
# counters, not wire ids. v2_runtime_observation_heads has no JSONB column at all.
_NO_WIRE_ID_COLUMNS = {
    ("v2_runtime_environment_fences", "replay_floor_session_high_waters"),
    ("v2_runtime_environment_fences", "final_session_high_waters"),
    ("v2_runtime_observation_consumer_cursors", "expiry_session_high_waters"),
}
_RUNTIME_TABLES = (
    "hosted_runtime_states",
    "hosted_runtime_config_observations",
    "v2_runtime_observation_inbox",
    "v2_runtime_observation_heads",
    "v2_runtime_observation_consumer_cursors",
    "v2_runtime_environment_fences",
)
_CLEAN_DOCUMENT = {"note": "nothing to rewrite", "n": 3, "list": ["a", None, True]}


def _migration():
    return load_migration(MIGRATION_FILENAME, "iforge_runtime_wire_ids_migration")


def test_migration_follows_the_previous_head_and_stays_on_the_single_chain() -> None:
    """Later migrations extend the chain (06.5.10-17 added the next head), so this revision is
    asserted to sit on the one linear history rather than to be its head; the single-head
    assertion lives with the newest migration's test."""
    backend_dir = Path(__file__).parents[1]
    config = Config(str(backend_dir / "alembic.ini"))
    config.set_main_option("script_location", str(backend_dir / "alembic"))
    scripts = ScriptDirectory.from_config(config)

    assert len(scripts.get_heads()) == 1
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS_HEAD_REVISION
    assert REVISION in {revision.revision for revision in scripts.walk_revisions("base", "heads")}


def test_target_columns_are_exactly_the_models_jsonb_columns() -> None:
    migrated = {
        (table, column) for table, columns, _mappings in _migration().TARGETS for column in columns
    }
    modelled = {
        (table, column.name)
        for table in _RUNTIME_TABLES
        for column in Base.metadata.tables[table].columns
        if isinstance(column.type, JSONB)
    }

    assert migrated - {("channel_messages", "payload")} == modelled - _NO_WIRE_ID_COLUMNS
    assert isinstance(Base.metadata.tables["channel_messages"].columns["payload"].type, JSONB)


def _run_on_throwaway_schema(engine: AsyncEngine, check) -> None:
    migration = _migration()
    schema = f"iforge_runtime_wire_ids_{uuid.uuid4().hex}"

    def run(sync_conn: sa.Connection) -> None:
        old_op = migration.op
        sync_conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        sync_conn.execute(sa.text(f'SET search_path TO "{schema}"'))
        try:
            for table, columns, _mappings in migration.TARGETS:
                column_sql = ", ".join(f'"{column}" jsonb' for column in columns)
                sync_conn.execute(
                    sa.text(f'CREATE TABLE "{table}" (id varchar(40) PRIMARY KEY, {column_sql})')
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


def _seed(conn: sa.Connection, migration, make_document) -> None:
    for table, columns, mappings in migration.TARGETS:
        column_sql = ", ".join(f'"{column}"' for column in columns)
        value_sql = ", ".join(f"CAST(:{column} AS jsonb)" for column in columns)
        for row_id, document in (
            ("row-wire", make_document(mappings)),
            ("row-clean", _CLEAN_DOCUMENT),
            ("row-null", None),
        ):
            payload = None if document is None else json.dumps(document)
            conn.execute(
                sa.text(f'INSERT INTO "{table}" (id, {column_sql}) VALUES (:id, {value_sql})'),
                {"id": row_id, **dict.fromkeys(columns, payload)},
            )


def _dump(conn: sa.Connection, migration) -> dict[str, dict[str, list[object]]]:
    state: dict[str, dict[str, list[object]]] = {}
    for table, columns, _mappings in migration.TARGETS:
        selected = ", ".join(f'"{column}"' for column in columns)
        rows = conn.execute(sa.text(f'SELECT id, {selected} FROM "{table}"')).all()
        state[table] = {row[0]: list(row[1:]) for row in rows}
    return state


def _retired_document(mappings) -> dict[str, object]:
    document: dict[str, object] = {"nested": [{"inner": [mappings[0][0]]}]}
    for index, (retired, _current, whole_string) in enumerate(mappings):
        document[f"direct{index}"] = retired
        # The audience and placeholder families continue past the token inside one string.
        document[f"continued{index}"] = f"{retired}-tail" if not whole_string else retired
    return document


def _expected_document(mappings) -> dict[str, object]:
    document: dict[str, object] = {"nested": [{"inner": [mappings[0][1]]}]}
    for index, (_retired, current, whole_string) in enumerate(mappings):
        document[f"direct{index}"] = current
        document[f"continued{index}"] = f"{current}-tail" if not whole_string else current
    return document


def test_wire_id_migration_rewrites_jsonb(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        _seed(conn, migration, _retired_document)

        migration.upgrade()

        after = _dump(conn, migration)
        for table, columns, mappings in migration.TARGETS:
            for position, column in enumerate(columns):
                assert after[table]["row-wire"][position] == _expected_document(mappings), (
                    table,
                    column,
                )
                assert after[table]["row-clean"][position] == _CLEAN_DOCUMENT
                assert after[table]["row-null"][position] is None

        # Idempotent: no retired token is left to match, so a second pass changes nothing.
        migration.upgrade()
        assert _dump(conn, migration) == after

    _run_on_throwaway_schema(engine, check)


def test_wire_id_migration_round_trips(engine: AsyncEngine) -> None:
    def check(migration, conn: sa.Connection) -> None:
        _seed(conn, migration, _retired_document)
        before = _dump(conn, migration)

        migration.upgrade()
        assert _dump(conn, migration) != before

        migration.downgrade()
        assert _dump(conn, migration) == before

    _run_on_throwaway_schema(engine, check)


def test_wire_id_migration_rewrites_only_whole_json_strings(engine: AsyncEngine) -> None:
    def untouched(mappings) -> dict[str, object]:
        document: dict[str, object] = {}
        for index, (retired, _current, whole_string) in enumerate(mappings):
            document[f"inside{index}"] = f"not-{retired}"
            document[f"word{index}"] = f"x{retired}"
            # An escaped quote inside a longer string never anchors a match.
            document[f"escaped{index}"] = f'say "{retired}'
            if whole_string:
                # A schema id that continues past its version is a different value.
                document[f"longer{index}"] = f"{retired}0"
        return document

    def check(migration, conn: sa.Connection) -> None:
        _seed(conn, migration, untouched)
        before = _dump(conn, migration)

        migration.upgrade()

        assert _dump(conn, migration) == before

    _run_on_throwaway_schema(engine, check)
