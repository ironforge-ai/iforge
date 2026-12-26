"""A memory call never waits for the local embedding model (G-09-01 production walk, 2026-12-24).

The model is a ~1 GB download. In production its cache directory belonged to root, so every memory
search and save tried the download again for 40 seconds and the agent saw a gateway time-out. The
cache must be writable by the image's user, and a model that is not ready costs a call a bounded
wait at most: search falls back to text search and a save goes through without its vector.
"""

import asyncio
import re
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import fastembed
import pytest

from app.services import embedding
from app.services.embedding import EMBEDDING_DIM, EmbeddingUpstreamError, LocalEmbedder

ROOT = Path(__file__).resolve().parents[2]


class SlowModel:
    release = threading.Event()
    started = 0

    def __init__(self, model_name: str) -> None:
        type(self).started += 1
        type(self).release.wait(timeout=5)

    def embed(self, documents: list[str]) -> Iterator[list[float]]:
        yield [0.25] * EMBEDDING_DIM


async def test_a_call_does_not_wait_for_a_loading_model(monkeypatch: pytest.MonkeyPatch) -> None:
    SlowModel.release.clear()
    SlowModel.started = 0
    monkeypatch.setattr(fastembed, "TextEmbedding", SlowModel)
    monkeypatch.setattr(embedding, "LOCAL_MODEL_READY_WAIT_SECONDS", 0.05)
    embedder = LocalEmbedder()
    try:
        began = time.monotonic()
        with pytest.raises(EmbeddingUpstreamError, match="not ready"):
            await embedder.embed("hello")
        assert time.monotonic() - began < 2
    finally:
        SlowModel.release.set()

    # The load went on behind the call, once, and the next call uses it.
    await embedder.initialize()
    assert len(await embedder.embed("hello")) == EMBEDDING_DIM
    assert SlowModel.started == 1


async def test_a_failed_load_is_not_tried_again_by_every_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loads: list[str] = []

    class Failing:
        def __init__(self, model_name: str) -> None:
            loads.append(model_name)
            raise PermissionError("cache-path-detail")

    monkeypatch.setattr(fastembed, "TextEmbedding", Failing)
    embedder = LocalEmbedder()
    for _ in range(3):
        with pytest.raises(EmbeddingUpstreamError) as raised:
            await embedder.embed("hello")
        assert "cache-path-detail" not in str(raised.value)
    assert len(loads) == 1

    monkeypatch.setattr(embedding, "LOCAL_MODEL_RETRY_SECONDS", 0.0)
    with pytest.raises(EmbeddingUpstreamError):
        await embedder.embed("hello")
    assert len(loads) == 2


async def test_a_load_that_fails_after_the_wait_is_seen_by_the_next_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    release = threading.Event()
    loads: list[int] = []

    class FailsLate:
        def __init__(self, model_name: str) -> None:
            loads.append(1)
            release.wait(timeout=5)
            raise OSError("late")

    monkeypatch.setattr(fastembed, "TextEmbedding", FailsLate)
    monkeypatch.setattr(embedding, "LOCAL_MODEL_READY_WAIT_SECONDS", 0.05)
    embedder = LocalEmbedder()
    try:
        with pytest.raises(EmbeddingUpstreamError, match="not ready"):
            await embedder.embed("hello")
    finally:
        release.set()
    for _ in range(100):
        if embedder._initialization_task is None:
            break
        await asyncio.sleep(0.01)
    with pytest.raises(EmbeddingUpstreamError):
        await embedder.embed("hello")
    assert len(loads) == 1


def _cache_path() -> str:
    dockerfile = (ROOT / "backend/Dockerfile").read_text()
    found = re.search(r"FASTEMBED_CACHE_PATH=(\S+)", dockerfile)
    assert found, "backend/Dockerfile names no FASTEMBED_CACHE_PATH"
    return found.group(1)


def test_the_image_owns_the_cache_directory_the_model_is_kept_in() -> None:
    # Docker gives a new named volume the owner of the image's directory at the mount path, and
    # root when the image has none: the fault in production.
    dockerfile = (ROOT / "backend/Dockerfile").read_text()
    path = _cache_path()
    made = re.search(r"RUN mkdir -p ([^\n]*?)\\\n(.*?)\n\n", dockerfile, re.DOTALL)
    assert made and path in made.group(1).split()
    owned = re.search(r"chown -R app:app ([^\n]*)", made.group(2))
    assert owned
    assert any(path == p or path.startswith(p + "/") for p in owned.group(1).split())
    assert dockerfile.index("chown -R app:app") < dockerfile.index("\nUSER app")


@pytest.mark.parametrize("file", ["config/deploy.yml", "deploy/self-host/docker-compose.yml"])
def test_every_deployment_mounts_its_cache_volume_there(file: str) -> None:
    text = (ROOT / file).read_text()
    mounts = re.findall(r"^\s*- ([\w-]*fastembed[\w-]*):([^\s:]+)", text, re.MULTILINE)
    assert mounts
    assert {path for _, path in mounts} == {_cache_path()}
    # The volumes made before belong to root and are empty; the name is new so none is taken over.
    assert not {name for name, _ in mounts} & {"iforge-fastembed", "fastembed_cache"}
    if file.endswith("docker-compose.yml"):
        declared = set(
            re.findall(r"^  ([\w-]+):\s*$", text.split("\nvolumes:\n")[-1], re.MULTILINE)
        )
        assert {name for name, _ in mounts} <= declared
