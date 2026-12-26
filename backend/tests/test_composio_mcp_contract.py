"""Pinned SDK error and paginated catalog failure contracts."""

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import composio_client
import httpx
import httpx2
import pytest
from composio.client import HttpClient
from composio.core.models.tool_router import ToolRouter
from composio.core.provider._openai import OpenAIProvider
from composio.exceptions import ComposioSDKTimeoutError
from mcp.types import CallToolResult, ListToolsResult

from app.services import composio


@pytest.mark.asyncio
@pytest.mark.parametrize("status,kind", [(401, "authentication"), (503, "status")])
async def test_session_maps_real_generated_sdk_errors(monkeypatch, status, kind):
    def handle(request):
        assert request.url.path.endswith("/tool_router/session")
        return httpx.Response(status, json={"message": "provider-private-detail"})

    with HttpClient(
        provider="openai",
        auth=composio_client.ProjectAuth("test"),
        max_retries=0,
        http_client=httpx.Client(transport=httpx.MockTransport(handle)),
    ) as client:
        monkeypatch.setattr(
            composio,
            "get_composio_sdk",
            lambda: SimpleNamespace(sessions=ToolRouter(client, provider=OpenAIProvider())),
        )
        with pytest.raises(composio.ComposioProviderError) as error:
            await composio._create_tool_router_mcp_session("test-user")
    assert error.value.failure.kind == kind
    assert "provider-private-detail" not in str(error.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation,family", [("create", "generated"), ("close", "high-level")])
async def test_high_level_sdk_boundaries_map_both_timeout_families(monkeypatch, operation, family):
    def fail(**kwargs):
        del kwargs
        if family == "generated":
            raise composio_client.APITimeoutError(
                request=httpx.Request("POST", "https://test.invalid")
            )
        raise ComposioSDKTimeoutError("private timeout detail")

    sdk = SimpleNamespace(sessions=SimpleNamespace(create=fail), client=SimpleNamespace(close=fail))
    monkeypatch.setattr(composio, "get_composio_sdk", lambda: sdk)
    monkeypatch.setattr(composio, "_sdk_client", sdk)
    monkeypatch.setattr(composio, "_client", None)
    with pytest.raises(composio.ComposioProviderError) as error:
        if operation == "create":
            await composio._create_tool_router_mcp_session("test-user")
        else:
            await composio.close_composio_client()
    assert error.value.failure.kind == "timeout"
    assert "private" not in str(error.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["empty", "repeated", "endless"])
async def test_mcp_listing_rejects_broken_pagination_without_partial_catalog(monkeypatch, mode):
    calls = []
    closed = False

    class Pages:
        async def list_tools(self, *, cursor=None):
            calls.append(cursor)
            next_cursor = (
                "" if mode == "empty" else "same" if mode == "repeated" else str(len(calls))
            )
            return ListToolsResult.model_validate({"tools": [], "nextCursor": next_cursor})

    @asynccontextmanager
    async def client(_session):
        nonlocal closed
        try:
            yield Pages()
        finally:
            closed = True

    monkeypatch.setattr(composio, "_tool_router_mcp_client", client)
    session = composio.ComposioMcpSession(
        url="https://test.invalid", headers={}, expires_at=datetime.now(UTC)
    )
    with pytest.raises(composio.ComposioMcpUpstreamError, match="pagination"):
        await composio.list_tool_router_mcp_tools(session)
    assert closed


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["list_tools", "call_tool"])
async def test_mcp_operations_normalize_nested_upstream_exception_groups(monkeypatch, operation):
    failure = ExceptionGroup(
        "MCP transport failed",
        [
            ExceptionGroup("connect failed", [httpx2.ConnectError("connection failed")]),
            httpx2.RemoteProtocolError("invalid upstream response"),
        ],
    )

    class Client:
        async def list_tools(self, *, cursor=None):
            assert cursor is None
            return ListToolsResult(tools=[])

        async def call_tool(self, _name, _arguments):
            return CallToolResult(content=[])

    @asynccontextmanager
    async def client(_session):
        yield Client()
        raise failure

    monkeypatch.setattr(composio, "_tool_router_mcp_client", client)
    session = composio.ComposioMcpSession(
        url="https://test.invalid", headers={}, expires_at=datetime.now(UTC)
    )

    with pytest.raises(composio.ComposioMcpUpstreamError, match="operation failed"):
        if operation == "list_tools":
            await composio.list_tool_router_mcp_tools(session)
        else:
            await composio.call_tool_router_mcp_tool(session, "COMPOSIO_TEST", {})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "unhandled",
    [
        asyncio.CancelledError(),
        KeyboardInterrupt(),
        SystemExit(),
        AssertionError("program bug"),
    ],
    ids=["cancellation", "keyboard-interrupt", "system-exit", "program-error"],
)
async def test_mcp_operation_preserves_exception_groups_with_unhandled_failures(
    monkeypatch, unhandled
):
    failure = BaseExceptionGroup(
        "mixed failure",
        [httpx2.ConnectError("connection failed"), unhandled],
    )

    class Client:
        async def list_tools(self, *, cursor=None):
            assert cursor is None
            return ListToolsResult(tools=[])

    @asynccontextmanager
    async def client(_session):
        yield Client()
        raise failure

    monkeypatch.setattr(composio, "_tool_router_mcp_client", client)
    session = composio.ComposioMcpSession(
        url="https://test.invalid", headers={}, expires_at=datetime.now(UTC)
    )

    with pytest.raises(BaseExceptionGroup) as error:
        await composio.list_tool_router_mcp_tools(session)
    assert error.value is failure


@pytest.mark.asyncio
async def test_session_sdk_bounds_transport_without_retries(monkeypatch):
    monkeypatch.setattr(composio, "_sdk_client", None)
    monkeypatch.setattr(composio.settings, "composio_api_key", "test-key")
    monkeypatch.setattr(composio.settings, "composio_api_base_url", "https://composio.test")
    sdk = composio.get_composio_sdk()
    try:
        assert sdk.client.timeout == 5.0
        assert sdk.client.max_retries == 0
    finally:
        sdk.client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_late_session_creation_never_publishes_after_timeout_or_cancellation(
    monkeypatch, cancel
):
    import asyncio
    import threading

    started = asyncio.Event()
    finished = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def create(**kwargs):
        loop.call_soon_threadsafe(started.set)
        try:
            assert release.wait(2)
            return SimpleNamespace(
                mcp=SimpleNamespace(
                    type="http", url="https://composio.test/mcp", headers={"x-api-key": "test"}
                )
            )
        finally:
            loop.call_soon_threadsafe(finished.set)

    monkeypatch.setattr(composio, "_TOOL_ROUTER_SESSION_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(composio, "_tool_router_session_cache", {})
    monkeypatch.setattr(composio, "_tool_router_session_creations", {})
    monkeypatch.setattr(
        composio,
        "get_composio_sdk",
        lambda: SimpleNamespace(sessions=SimpleNamespace(create=create)),
    )
    task = asyncio.create_task(composio.get_tool_router_mcp_session("cold-user"))
    try:
        await asyncio.wait_for(started.wait(), 1)
        if cancel:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            with pytest.raises(composio.ComposioProviderError) as error:
                await asyncio.wait_for(task, 1)
            assert error.value.failure.kind == "timeout"
        assert not composio._tool_router_session_cache
        assert not composio._tool_router_session_creations
    finally:
        release.set()
        await asyncio.wait_for(finished.wait(), 1)
        await asyncio.gather(task, return_exceptions=True)
    assert not composio._tool_router_session_cache
    assert not composio._tool_router_session_creations


@pytest.mark.asyncio
async def test_tool_router_session_is_limited_to_the_allowlist(monkeypatch):
    # 06.5.7 D-09: the agent-facing session can only reach the allowlisted toolkits.
    calls: list[dict] = []

    def create(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(
            mcp=SimpleNamespace(type="http", url="https://composio.test/mcp", headers={"x": "y"})
        )

    monkeypatch.setattr(composio.settings, "composio_toolkit_allowlist", " Slack,GMAIL ,, ")
    monkeypatch.setattr(
        composio,
        "get_composio_sdk",
        lambda: SimpleNamespace(sessions=SimpleNamespace(create=create)),
    )

    await composio._create_tool_router_mcp_session("clerk_user_123")

    assert calls == [
        {
            "user_id": "clerk_user_123",
            "mcp": True,
            "multi_account": {"enable": True, "require_explicit_selection": False},
            "toolkits": ["gmail", "slack"],
            "connected_accounts": None,
        }
    ]


@pytest.mark.asyncio
async def test_tool_router_session_is_not_created_for_an_empty_allowlist(monkeypatch):
    calls: list[dict] = []

    def create(**kwargs):
        calls.append(kwargs)

    monkeypatch.setattr(composio.settings, "composio_toolkit_allowlist", "")
    monkeypatch.setattr(
        composio,
        "get_composio_sdk",
        lambda: SimpleNamespace(sessions=SimpleNamespace(create=create)),
    )

    with pytest.raises(composio.ComposioConfigurationError):
        await composio._create_tool_router_mcp_session("clerk_user_123")
    assert calls == []


def _account(toolkit: str, account_id: str):
    return SimpleNamespace(id=account_id, toolkit=SimpleNamespace(slug=toolkit))


def _session_calls(monkeypatch) -> list[dict]:
    calls: list[dict] = []

    def create(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(
            mcp=SimpleNamespace(type="http", url="https://composio.test/mcp", headers={"x": "y"})
        )

    monkeypatch.setattr(composio.settings, "composio_toolkit_allowlist", "gmail,slack")
    monkeypatch.setattr(
        composio,
        "get_composio_sdk",
        lambda: SimpleNamespace(sessions=SimpleNamespace(create=create)),
    )
    return calls


@pytest.mark.asyncio
async def test_tool_router_session_uses_the_accounts_the_dashboard_connected(monkeypatch):
    # 06.5.7 F-1: a project can hold two auth configs for one toolkit. A session that names no
    # account looks under one of them only, and told agents that a connected Gmail was not
    # connected.
    calls = _session_calls(monkeypatch)
    asked: list[str] = []

    async def active(user_id: str):
        asked.append(user_id)
        return [
            _account("gmail", "ca_one"),
            _account("gmail", "ca_two"),
            _account("linear", "ca_not_allowed"),
        ]

    monkeypatch.setattr(composio, "_get_active_connected_accounts", active)

    await composio._create_tool_router_mcp_session("clerk_user_123")

    assert asked == ["clerk_user_123"]
    assert calls[0]["connected_accounts"] == {"gmail": ["ca_one", "ca_two"]}
    assert calls[0]["toolkits"] == ["gmail", "slack"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["none", "provider"])
async def test_tool_router_session_without_known_accounts_is_still_created(monkeypatch, failure):
    calls = _session_calls(monkeypatch)

    async def active(user_id: str):
        if failure == "provider":
            raise composio.ComposioProviderError(composio.ComposioFailure("timeout"))
        return []

    monkeypatch.setattr(composio, "_get_active_connected_accounts", active)

    await composio._create_tool_router_mcp_session("clerk_user_123")

    assert len(calls) == 1
    assert calls[0]["connected_accounts"] is None
