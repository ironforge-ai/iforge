import asyncio
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Protocol

from app.core.config import settings
from app.services.file_store_s3 import (
    S3_MAX_IN_FLIGHT,
    S3Object,
    S3ObjectStoreClient,
    S3ObjectStoreError,
    create_s3_object_store_client,
)

S3_OPERATION_TIMEOUT_SECONDS = 30.0


class FileStore(Protocol):
    async def put(self, key: str, data: bytes, content_type: str | None = None) -> None: ...
    async def get(self, key: str) -> bytes: ...
    async def delete(self, key: str) -> None: ...
    async def exists(self, key: str) -> bool: ...
    async def presigned_get_url(self, key: str, expires_in_seconds: int) -> str: ...
    async def list_keys(self, prefix: str) -> list[str]: ...
    async def delete_prefix(self, prefix: str) -> int: ...


class LocalFileStore:
    """File store backed by local filesystem.

    All methods wrap the blocking syscalls in `asyncio.to_thread` so they
    don't stall the event loop under concurrent load.
    """

    def __init__(self, base_path: str):
        self.base_path = Path(base_path).resolve()

    def _path(self, key: str) -> Path:
        # Defense-in-depth path-traversal guard. The route layer
        # already validates skill_key / local_session_id against
        # safe-character patterns, but a future caller forgetting
        # that check, or a derived key passed unsanitised, would
        # otherwise escape the configured base via ".." segments.
        # `resolve()` collapses all relative components, then we
        # confirm the result still lives under base. Belt-and-
        # braces, cheap, no behavior change for legitimate keys.
        candidate = (self.base_path / key).resolve()
        if not candidate.is_relative_to(self.base_path):
            raise ValueError(f"file-store key escapes base path: {key!r}")
        return candidate

    async def put(self, key: str, data: bytes, content_type: str | None = None) -> None:
        del content_type

        def _write() -> None:
            path = self._path(key)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

        await asyncio.to_thread(_write)

    async def get(self, key: str) -> bytes:
        return await asyncio.to_thread(self._path(key).read_bytes)

    async def delete(self, key: str) -> None:
        def _unlink() -> None:
            path = self._path(key)
            if path.exists():
                path.unlink()

        await asyncio.to_thread(_unlink)

    async def exists(self, key: str) -> bool:
        return await asyncio.to_thread(self._path(key).exists)

    async def presigned_get_url(self, key: str, expires_in_seconds: int) -> str:
        """Return a ``file://`` URI for the resolved key path.

        Dev-only semantics: there is no signing infrastructure for local files,
        so the expiry cannot be enforced — ``expires_in_seconds`` is accepted
        for protocol parity and ignored.
        """
        del expires_in_seconds
        return await asyncio.to_thread(lambda: self._path(key).as_uri())

    async def list_keys(self, prefix: str) -> list[str]:
        def _list() -> list[str]:
            root = self._path(prefix)
            if not root.is_dir():
                return []
            return [
                candidate.relative_to(self.base_path).as_posix()
                for candidate in sorted(root.rglob("*"))
                if candidate.is_file()
            ]

        return await asyncio.to_thread(_list)

    async def delete_prefix(self, prefix: str) -> int:
        def _delete() -> int:
            root = self._path(prefix)
            if not root.is_dir():
                return 0
            removed = 0
            for candidate in sorted(root.rglob("*"), reverse=True):
                if candidate.is_file():
                    candidate.unlink()
                    removed += 1
            return removed

        return await asyncio.to_thread(_delete)


class S3FileStore:
    """File store backed by S3-compatible object storage."""

    def __init__(
        self,
        *,
        bucket: str,
        region: str,
        endpoint_url: str,
        access_key_id: str,
        secret_access_key: str,
        force_path_style: bool = False,
    ):
        if not bucket:
            raise RuntimeError("FILE_STORE_S3_BUCKET is required when FILE_STORE_TYPE=s3")
        self.bucket = bucket
        self._slots = asyncio.Semaphore(S3_MAX_IN_FLIGHT)
        self.client: S3ObjectStoreClient = create_s3_object_store_client(
            bucket=bucket,
            region=region,
            endpoint_url=endpoint_url,
            access_key_id=access_key_id,
            secret_access_key=secret_access_key,
            force_path_style=force_path_style,
        )

    async def _call[T](self, operation: Callable[[], T]) -> T:
        # Cancelling to_thread cannot stop boto3. Keep its admission slot until
        # the real operation ends, including after the caller's deadline.
        def completed(task: asyncio.Task[T]) -> None:
            self._slots.release()
            if not task.cancelled():
                task.exception()

        try:
            async with asyncio.timeout(S3_OPERATION_TIMEOUT_SECONDS):
                await self._slots.acquire()
                task = asyncio.create_task(asyncio.to_thread(operation))
                task.add_done_callback(completed)
                return await asyncio.shield(task)
        except TimeoutError:
            raise S3ObjectStoreError("S3 operation deadline exceeded") from None

    async def put(self, key: str, data: bytes, content_type: str | None = None) -> None:
        await self._call(lambda: self.client.put(key, data, content_type))

    async def get(self, key: str) -> bytes:
        return await self._call(lambda: self.client.get(key))

    async def delete(self, key: str) -> None:
        await self._call(lambda: self.client.delete(key))

    async def exists(self, key: str) -> bool:
        return await self._call(lambda: self.client.exists(key))

    async def list_objects(
        self, prefix: str, *, start_after: str = "", limit: int = 1000
    ) -> list[S3Object]:
        return await self._call(
            lambda: self.client.list_objects(prefix, start_after=start_after, limit=limit)
        )

    async def presigned_get_url(self, key: str, expires_in_seconds: int) -> str:
        return await asyncio.to_thread(self.client.presigned_get_url, key, expires_in_seconds)

    async def list_keys(self, prefix: str) -> list[str]:
        return await asyncio.to_thread(self.client.list_keys, prefix)

    async def delete_prefix(self, prefix: str) -> int:
        return await asyncio.to_thread(self.client.delete_prefix, prefix)


@lru_cache(maxsize=1)
def get_file_store() -> FileStore:
    """Return the configured FileStore.

    Single factory read from `Settings`. Cached so route modules reuse
    the same local path / S3 client.
    """
    kind = settings.file_store_type
    if kind == "local":
        return LocalFileStore(settings.file_store_local_path)
    if kind == "s3":
        return S3FileStore(
            bucket=settings.file_store_s3_bucket,
            region=settings.file_store_s3_region,
            endpoint_url=settings.file_store_s3_endpoint_url,
            access_key_id=settings.file_store_s3_access_key_id,
            secret_access_key=settings.file_store_s3_secret_access_key,
            force_path_style=settings.file_store_s3_force_path_style,
        )
    raise RuntimeError(f"Unknown FILE_STORE_TYPE={kind!r}. Expected 'local' or 's3'.")
