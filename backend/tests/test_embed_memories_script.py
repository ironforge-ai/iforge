"""`python -m scripts.embed_memories` as an operator runs it: a process of its own on a migrated
database, with a model that takes longer to load than a memory call waits for it.

The database is made here and dropped again: `--all` in the suite's own would fill other tests'
rows. `fastembed` is stood in for by a package on PYTHONPATH, so nothing is downloaded.
"""

from __future__ import annotations

import os
import subprocess
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy import create_engine, delete, text
from sqlalchemy.engine import URL, Engine, make_url
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.memory import Memory
from app.models.project import Project
from app.models.session import AgentEnvironment
from app.models.user import User
from app.services.embedding import EMBEDDING_DIM, LOCAL_MODEL_READY_WAIT_SECONDS

BACKEND_DIR = Path(__file__).parents[1]
SLOW_LOAD_SECONDS = LOCAL_MODEL_READY_WAIT_SECONDS + 1
REFUSED = "the user's locker is number 12"
OLD_VECTOR = [0.5] * EMBEDDING_DIM

FASTEMBED = """
import os
import time


class TextEmbedding:
    def __init__(self, model_name, **options):
        time.sleep(float(os.environ["FAKE_LOAD_SECONDS"]))
        if os.environ.get("FAKE_LOAD_FAILS"):
            raise PermissionError("cache-path-detail")

    def embed(self, documents):
        for document in documents:
            if document == os.environ.get("FAKE_REFUSED_TEXT"):
                raise LookupError(document)
            yield [0.25] * 768
"""


def _sync_url(url: URL, *, database: str) -> URL:
    return url.set(drivername="postgresql+psycopg2", database=database)


@pytest.fixture(scope="module")
def database() -> Iterator[tuple[str, Engine]]:
    """The address of a migrated database of this module's own, and an engine on it."""
    source_url = make_url(os.getenv("DATABASE_URL", settings.database_url))
    name = f"iforge_embed_memories_{uuid.uuid4().hex}"
    address = source_url.set(database=name).render_as_string(hide_password=False)
    admin = create_engine(_sync_url(source_url, database="postgres"), isolation_level="AUTOCOMMIT")
    engine = create_engine(_sync_url(source_url, database=name))
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    try:
        subprocess.run(
            [str(Path(sys.executable).with_name("alembic")), "upgrade", "head"],
            cwd=BACKEND_DIR,
            env={**os.environ, "DATABASE_URL": address},
            check=True,
        )
        yield address, engine
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        admin.dispose()


class Owners:
    """Two owners: the first has two memories without a vector, one of them written by an agent,
    and one with a vector; the second has one without."""

    def __init__(self, db: Session) -> None:
        db.execute(delete(Memory))
        db.execute(delete(User))
        self.first, self.second = uuid.uuid4(), uuid.uuid4()
        db.add_all(User(id=owner, clerk_id=f"embed-{owner}") for owner in (self.first, self.second))
        db.flush()
        project = Project(user_id=self.first, name="p", slug="p", kind="environment")
        db.add(project)
        db.flush()
        agent = AgentEnvironment(
            user_id=self.first,
            machine_id="m",
            machine_name="m",
            agent_type="hermes",
            os="linux",
            default_project_id=project.id,
        )
        db.add(agent)
        db.flush()

        def memory(owner: uuid.UUID, content: str, **more: object) -> uuid.UUID:
            row = Memory(id=uuid.uuid4(), user_id=owner, content=content, **more)
            db.add(row)
            return row.id

        self.plain = memory(self.first, "the user likes green")
        self.by_agent = memory(self.first, REFUSED, source_environment_id=agent.id)
        self.filled = memory(self.first, "the user likes tea", embedding=OLD_VECTOR)
        self.other = memory(self.second, "the user likes jazz")


@pytest.fixture
def owners(database: tuple[str, Engine]) -> Owners:
    with Session(database[1]) as db, db.begin():
        return Owners(db)


def _vectors(engine: Engine) -> dict[uuid.UUID, list[float] | None]:
    with engine.connect() as connection:
        rows = connection.execute(text("SELECT id, CAST(embedding AS text) FROM memories"))
        return {
            memory: None if vector is None else [float(n) for n in vector.strip("[]").split(",")]
            for memory, vector in rows
        }


def _fill(
    address: str, directory: Path, *arguments: str, seconds: float = 0, **stand_in: str
) -> tuple[int, str]:
    package = directory / "fastembed"
    package.mkdir()
    (package / "__init__.py").write_text(FASTEMBED, encoding="utf-8")
    done = subprocess.run(
        [sys.executable, "-m", "scripts.embed_memories", *arguments],
        cwd=BACKEND_DIR,
        env={
            **os.environ,
            "DATABASE_URL": address,
            "MEMORY_EMBEDDING_MODE": "local",
            "PYTHONPATH": str(directory),
            "FAKE_LOAD_SECONDS": str(seconds),
            **stand_in,
        },
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=120,
    )
    print(done.stdout)
    return done.returncode, done.stdout


NEW_VECTOR = [0.25] * EMBEDDING_DIM


@pytest.mark.parametrize("seconds", [0, SLOW_LOAD_SECONDS], ids=["quick-model", "slow-model"])
def test_every_memory_without_a_vector_is_filled(database, owners, tmp_path, seconds):
    address, engine = database
    status, _ = _fill(address, tmp_path, "--all", seconds=seconds)
    assert _vectors(engine) == {
        owners.plain: NEW_VECTOR,
        owners.by_agent: NEW_VECTOR,
        owners.filled: OLD_VECTOR,
        owners.other: NEW_VECTOR,
    }
    assert status == 0


def test_one_owner_is_filled_alone(database, owners, tmp_path):
    address, engine = database
    status, _ = _fill(address, tmp_path, "--user-id", str(owners.first), seconds=SLOW_LOAD_SECONDS)
    assert _vectors(engine) == {
        owners.plain: NEW_VECTOR,
        owners.by_agent: NEW_VECTOR,
        owners.filled: OLD_VECTOR,
        owners.other: None,
    }
    assert status == 0


def test_a_model_that_does_not_load_is_a_failure_and_changes_nothing(database, owners, tmp_path):
    address, engine = database
    before = _vectors(engine)
    status, output = _fill(address, tmp_path, "--all", "--force", FAKE_LOAD_FAILS="1")
    assert status == 1
    assert "PermissionError" in output
    assert "cache-path-detail" not in output
    assert _vectors(engine) == before


def test_one_memory_that_fails_leaves_the_others_filled_and_is_a_failure(
    database, owners, tmp_path
):
    address, engine = database
    status, output = _fill(address, tmp_path, "--all", FAKE_REFUSED_TEXT=REFUSED)
    assert _vectors(engine) == {
        owners.plain: NEW_VECTOR,
        owners.by_agent: None,
        owners.filled: OLD_VECTOR,
        owners.other: NEW_VECTOR,
    }
    assert status == 1
    assert str(owners.by_agent) in output and "LookupError" in output
    assert "locker" not in output
