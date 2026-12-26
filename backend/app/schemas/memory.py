from typing import Literal

from pydantic import BaseModel, Field


class MemoryCreate(BaseModel):
    content: str
    category: str = "fact"
    source: str = "manual"
    tags: list[str] | None = None


class MemoryResponse(BaseModel):
    id: str
    content: str
    category: str
    source: str
    tags: list[str] | None = None
    access_count: int | None = None
    created_at: str | None = None
    # Provenance: which session this memory was extracted from, plus
    # the machine that ran that session. Lets the dashboard render
    # "learned from session on my-mac" so multi-machine users can
    # tell which device an agent picked something up on. Null when
    # the memory was added manually or its session has been deleted.
    source_session_id: str | None = None
    source_environment_id: str | None = None
    source_machine_name: str | None = None


class MemoryCreatedResponse(BaseModel):
    id: str
    # False when the same fact was already stored; `id` is then the existing row's.
    created: bool = True


class MemoryDeleteResponse(BaseModel):
    status: Literal["deleted"]


class EmbedBackfillResponse(BaseModel):
    processed: int
    failed: int


class MemoryUpdate(BaseModel):
    content: str = Field(min_length=1, max_length=100_000, pattern=r"\S")


class MemoryRecallRequest(BaseModel):
    """What a runtime sends before a turn: the user's words, in a body so no URL holds them."""

    query: str = ""
    limit: int = Field(default=5, ge=1, le=10)
    pinned_limit: int = Field(default=10, ge=0, le=20)


class MemoryRecallItem(BaseModel):
    id: str
    content: str
    category: str


class MemoryRecallResponse(BaseModel):
    matches: list[MemoryRecallItem]
    pinned: list[MemoryRecallItem]


class MemoryUpdatedResponse(BaseModel):
    status: Literal["updated"]
    memory_id: str
