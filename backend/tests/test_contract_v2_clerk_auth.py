"""Offline coverage for the hosted contract suite's Clerk session-token helper."""

import json

import httpx
import pytest

from tests.contract_v2 import conftest as contract


async def test_session_token_mint_uses_json_and_refreshes_the_same_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx.Request] = []
    tokens = iter(("first-token", "refreshed-token"))

    def clerk(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert request.headers["Authorization"] == "Bearer test-secret"
        if request.url.path == "/v1/sessions" and request.method == "GET":
            # The helper first looks for the user's active session (ed2bb2ea7); none exists here,
            # so it falls through to creating one.
            assert dict(request.url.params) == {"user_id": "user_test", "status": "active"}
            return httpx.Response(200, json={"data": []})
        assert request.method == "POST"
        if request.url.path == "/v1/sessions":
            assert json.loads(request.content) == {"user_id": "user_test"}
            return httpx.Response(200, json={"id": "sess_test"})
        assert request.url.path == "/v1/sessions/sess_test/tokens"
        if request.headers.get("Content-Type") != "application/json":
            return httpx.Response(415, json={"error": "JSON content type required"})
        assert json.loads(request.content) == {}
        return httpx.Response(200, json={"jwt": next(tokens)})

    client = httpx.AsyncClient
    transport = httpx.MockTransport(clerk)
    monkeypatch.setattr(
        contract.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=transport, **kwargs),
    )
    auth = contract.ClerkSessionTokenAuth("test-secret", "user_test")

    assert await auth._current_token() == "first-token"
    assert await auth._current_token() == "first-token"
    assert len(requests) == 3  # list active sessions, create one, mint

    auth._minted_at -= contract.CLERK_TOKEN_MAX_AGE_SECONDS + 1
    assert await auth._current_token() == "refreshed-token"
    assert len(requests) == 4  # the refresh re-mints on the same session; no second lookup
    assert sum(request.url.path == "/v1/sessions" for request in requests) == 2
    assert sum(request.url.path == "/v1/sessions/sess_test/tokens" for request in requests) == 2
