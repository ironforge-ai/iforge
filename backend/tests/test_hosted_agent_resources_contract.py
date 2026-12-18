"""Cross-repo contract (06.5.7 plan 04): what iforge-hosted sends, against the real backend.

iforge-hosted (`app/compute/backend_agents.py` in the private iforge-hosted repo) registers each
hosted agent with this backend and mints the connectors-only key its tenant host uses. This file
reproduces that module's wire shapes VERBATIM, so a drift on either side fails a test:

- ``assertion_kid`` / ``public_jwk``: ``iforge-hosted-`` + the RFC 7638 thumbprint of the P-256
  public JWK (members crv, kty, x, y, lexicographic, no whitespace, SHA-256, base64url unpadded);
- ``PLATFORM_SCOPES``: the six workload scopes the compute role asks for;
- ``ASSERTION_TTL_SECONDS == 240`` (the backend refuses more than 300);
- the client assertion claims (``iss == sub == client_id``, ``aud`` the exact token endpoint, a
  uuid4 ``jti``) and the form fields of the token request;
- the ``POST /v1/platform/agents`` body and its ``Idempotency-Key``;
- the tenant key: ``POST /v1/platform/auth/keys`` with the explicit scopes
  ``["connectors:read", "connectors:invoke"]`` (D-24).

A change to any of those in backend_agents.py MUST change this file in the same breath, and the
other way round. The backend itself is unchanged by this plan: these are contract tests over
existing behaviour. The agent-facing MCP wire path stays ``/v1/mcp/clawdi`` (D-25, D-07: a
PERMANENT carve-out in config/rebrand-allowlist.txt), so no ``/v1/mcp/iforge`` alias exists.

Only the Composio boundary is faked; authentication is the real API-key path.
"""

from __future__ import annotations

import base64
import hashlib
import json
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode

import httpx
import jwt
import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric import ec
from httpx import ASGITransport
from mcp.types import CallToolResult, TextContent
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import get_control_session, get_runtime_observation_session, get_session
from app.main import app
from app.models.platform_workload_auth import (
    PLATFORM_WORKLOAD_CLIENT_ACTIVE,
    PlatformWorkloadAssertionReplay,
    PlatformWorkloadClient,
    PlatformWorkloadSigningKey,
)
from app.routes import mcp_bridge
from app.services.platform_workload_auth import (
    PLATFORM_WORKLOAD_CLIENT_ASSERTION_TYPE,
    InMemoryPlatformWorkloadKeyResolver,
    canonical_platform_workload_token_endpoint,
    get_platform_workload_key_resolver,
)

pytestmark = pytest.mark.committed_db

_ADMIN_KEY = "test-hosted-contract-admin-secret"
_CLERK_ISSUER = "https://hosted-contract.clerk.example.test"
_PUBLIC_API_URL = "http://test"
_DEPLOYMENT_ID = "hdep_contract01"

# --- iforge-hosted app/compute/backend_agents.py, reproduced verbatim --------------------------
_PLATFORM_TOKEN_PATH = "/v1/platform/oauth/token"
_PLATFORM_AGENTS_PATH = "/v1/platform/agents"
_PLATFORM_KEYS_PATH = "/v1/platform/auth/keys"
_KID_PREFIX = "iforge-hosted-"
_ASSERTION_TTL_SECONDS = 240
_PLATFORM_SCOPES = (
    "platform:agents:create",
    "platform:agents:delete",
    "platform:keys:mint",
    "platform:keys:revoke",
    "platform:runtime-state:write",
    "platform:runtime-environments:retire",
)
# D-24: the tenant host's key is minted with exactly these, never the default set.
_TENANT_KEY_SCOPES = ["connectors:read", "connectors:invoke"]


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _hosted_public_jwk(public_key: ec.EllipticCurvePublicKey) -> dict[str, str]:
    numbers = public_key.public_numbers()
    return {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url(numbers.x.to_bytes(32, "big")),
        "y": _b64url(numbers.y.to_bytes(32, "big")),
    }


def _raw_thumbprint(public_key: ec.EllipticCurvePublicKey) -> str:
    canonical = json.dumps(_hosted_public_jwk(public_key), separators=(",", ":"), sort_keys=True)
    return _b64url(hashlib.sha256(canonical.encode("ascii")).digest())


def _hosted_kid(public_key: ec.EllipticCurvePublicKey) -> str:
    return _KID_PREFIX + _raw_thumbprint(public_key)


# -----------------------------------------------------------------------------------------------


@dataclass
class HostedHarness:
    client: httpx.AsyncClient
    client_id: str
    kid: str
    client_key: ec.EllipticCurvePrivateKey


@pytest_asyncio.fixture
async def hosted_harness(db_session, seed_user) -> AsyncIterator[HostedHarness]:
    """An ES256 workload client seeded the way iforge-hosted's operator registers it."""
    client_key = ec.generate_private_key(ec.SECP256R1())
    signing_key = ec.generate_private_key(ec.SECP256R1())
    client_id = f"iforge-hosted-{uuid.uuid4().hex}"
    kid = _hosted_kid(client_key.public_key())
    signing_kid = f"issuer-{uuid.uuid4().hex}"
    private_key_ref = f"memory://{signing_kid}"
    now = datetime.now(UTC)
    public_jwk = {**_hosted_public_jwk(client_key.public_key()), "kid": kid, "alg": "ES256"}
    public_jwk["use"] = "sig"
    credential = PlatformWorkloadClient(
        client_id=client_id,
        assertion_kid=kid,
        assertion_algorithm="ES256",
        public_jwk=public_jwk,
        status=PLATFORM_WORKLOAD_CLIENT_ACTIVE,
        allowed_scopes=list(_PLATFORM_SCOPES),
        token_version=1,
    )
    issuer_key = PlatformWorkloadSigningKey(
        kid=signing_kid,
        algorithm="ES256",
        private_key_ref=private_key_ref,
        status="active",
        not_before=now - timedelta(minutes=1),
        expires_at=now + timedelta(hours=1),
    )
    db_session.add_all([credential, issuer_key])
    await db_session.commit()

    resolver = InMemoryPlatformWorkloadKeyResolver({private_key_ref: signing_key})

    async def _override_get_session():
        yield db_session

    async def _override_get_control_session():
        # A route transaction stays separate from the fixture's ORM identity map.
        await db_session.flush()
        connection = await db_session.connection()
        async with AsyncSession(
            bind=connection, expire_on_commit=False, join_transaction_mode="create_savepoint"
        ) as session:
            yield session

    async def _override_get_observation_session():
        async for session in _override_get_control_session():
            yield session

    originals = {
        name: getattr(settings, name)
        for name in (
            "admin_api_key",
            "clerk_jwt_issuer",
            "platform_legacy_admin_auth_enabled",
            "public_api_url",
            "platform_workload_token_endpoint",
            "platform_workload_issuer",
        )
    }
    settings.admin_api_key = _ADMIN_KEY
    settings.clerk_jwt_issuer = _CLERK_ISSUER
    settings.platform_legacy_admin_auth_enabled = True
    settings.public_api_url = _PUBLIC_API_URL
    settings.platform_workload_token_endpoint = ""
    settings.platform_workload_issuer = "iforge-cloud-platform"
    app.dependency_overrides[get_control_session] = _override_get_control_session
    app.dependency_overrides[get_session] = _override_get_session
    app.dependency_overrides[get_runtime_observation_session] = _override_get_observation_session
    app.dependency_overrides[get_platform_workload_key_resolver] = lambda: resolver
    try:
        async with httpx.AsyncClient(
            transport=ASGITransport(app=app), base_url=_PUBLIC_API_URL
        ) as client:
            yield HostedHarness(client=client, client_id=client_id, kid=kid, client_key=client_key)
    finally:
        app.dependency_overrides.clear()
        for name, value in originals.items():
            setattr(settings, name, value)
        await db_session.rollback()
        await db_session.execute(
            delete(PlatformWorkloadAssertionReplay).where(
                PlatformWorkloadAssertionReplay.client_id == client_id
            )
        )
        await db_session.execute(
            delete(PlatformWorkloadClient).where(PlatformWorkloadClient.client_id == client_id)
        )
        await db_session.execute(
            delete(PlatformWorkloadSigningKey).where(PlatformWorkloadSigningKey.kid == signing_kid)
        )
        await db_session.commit()


def _hosted_assertion(harness: HostedHarness) -> str:
    """`BackendPlatformClient._assertion`, line for line."""
    issued_at = int(datetime.now(UTC).timestamp())
    claims = {
        "iss": harness.client_id,
        "sub": harness.client_id,
        "aud": f"{_PUBLIC_API_URL}{_PLATFORM_TOKEN_PATH}",
        "iat": issued_at,
        "exp": issued_at + _ASSERTION_TTL_SECONDS,
        "jti": str(uuid.uuid4()),
    }
    assert claims["exp"] - claims["iat"] == 240
    return jwt.encode(
        claims,
        harness.client_key,
        algorithm="ES256",
        headers={"kid": _hosted_kid(harness.client_key.public_key())},
    )


async def _hosted_token(harness: HostedHarness) -> httpx.Response:
    """`BackendPlatformClient.access_token`: the urlencoded form, byte for byte."""
    form = urlencode(
        {
            "grant_type": "client_credentials",
            "client_id": harness.client_id,
            "scope": " ".join(_PLATFORM_SCOPES),
            "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            "client_assertion": _hosted_assertion(harness),
        }
    )
    return await harness.client.post(
        _PLATFORM_TOKEN_PATH,
        content=form,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )


async def _bearer(harness: HostedHarness) -> str:
    response = await _hosted_token(harness)
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


def _owner(user) -> dict[str, str]:
    assert user.clerk_id is not None
    return {"kind": "clerk", "ref": user.clerk_id}


def _register_body(owner: dict[str, str], agent_id: uuid.UUID) -> dict[str, Any]:
    """`BackendPlatformClient.register_agent`'s body."""
    return {
        "owner": owner,
        "agent_id": str(agent_id),
        "machine_id": f"iforge-hosted:{_DEPLOYMENT_ID}",
        "machine_name": "Contract agent",
        "agent_type": "openclaw",
        "agent_version": None,
        "os_name": "linux",
        "default_name": "Contract agent",
    }


async def _register(harness: HostedHarness, token: str, owner: dict[str, str]) -> uuid.UUID:
    agent_id = uuid.uuid4()
    response = await harness.client.post(
        _PLATFORM_AGENTS_PATH,
        json=_register_body(owner, agent_id),
        headers={
            "Authorization": f"Bearer {token}",
            "Idempotency-Key": f"iforge-hosted:agent:create:{_DEPLOYMENT_ID}",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["id"] == str(agent_id)
    return agent_id


async def _mint_tenant_key(
    harness: HostedHarness,
    token: str,
    owner: dict[str, str],
    agent_id: uuid.UUID,
    *,
    scopes: list[str] | None = None,
) -> httpx.Response:
    body: dict[str, Any] = {
        "owner": owner,
        "label": f"iforge-hosted tenant {_DEPLOYMENT_ID}",
        "environment_id": str(agent_id),
    }
    if scopes is not None:
        body["scopes"] = scopes
    return await harness.client.post(
        _PLATFORM_KEYS_PATH,
        json=body,
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": str(uuid.uuid4())},
    )


async def _mcp(
    client: httpx.AsyncClient, raw_key: str, request_id: int, method: str, params: dict
) -> httpx.Response:
    return await client.post(
        "/v1/mcp/clawdi",
        json={"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
        headers={"Authorization": f"Bearer {raw_key}"},
    )


class _FakeToolRouter:
    """The Composio boundary, the only thing faked: authentication stays real."""

    tools = (
        {"name": "GITHUB_LIST_REPOS", "inputSchema": {"type": "object"}},
        {"name": "COMPOSIO_MANAGE_CONNECTIONS", "inputSchema": {"type": "object"}},
    )

    def __init__(self) -> None:
        self.sessions_for: list[str] = []
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get_tools(self, clerk_id: str) -> list[dict[str, Any]]:
        return [dict(tool) for tool in self.tools]

    async def get_session(self, clerk_id: str) -> str:
        self.sessions_for.append(clerk_id)
        return "fake-session"

    async def call_tool(self, session: str, name: str, arguments: dict[str, Any]) -> CallToolResult:
        assert session == "fake-session"
        self.calls.append((name, arguments))
        return CallToolResult(content=[TextContent(type="text", text="reached the tool router")])


@pytest.fixture
def tool_router(monkeypatch) -> _FakeToolRouter:
    fake = _FakeToolRouter()
    monkeypatch.setattr(mcp_bridge, "get_tool_router_mcp_tools", fake.get_tools)
    monkeypatch.setattr(mcp_bridge, "get_tool_router_mcp_session", fake.get_session)
    monkeypatch.setattr(mcp_bridge, "call_tool_router_mcp_tool", fake.call_tool)
    return fake


@pytest.mark.asyncio
async def test_hosted_assertion_shape_registers_an_agent(
    hosted_harness, seed_user, db_session
) -> None:
    assert (
        f"{_PUBLIC_API_URL}{_PLATFORM_TOKEN_PATH}" == canonical_platform_workload_token_endpoint()
    )
    assert hosted_harness.kid.startswith("iforge-hosted-")
    assert PLATFORM_WORKLOAD_CLIENT_ASSERTION_TYPE.endswith(":jwt-bearer")

    issued = await _hosted_token(hosted_harness)
    assert issued.status_code == 200, issued.text
    assert issued.json()["expires_in"] == 300
    token = issued.json()["access_token"]

    owner = _owner(seed_user)
    agent_id = uuid.uuid4()
    headers = {
        "Authorization": f"Bearer {token}",
        "Idempotency-Key": f"iforge-hosted:agent:create:{_DEPLOYMENT_ID}",
    }
    body = _register_body(owner, agent_id)
    first = await hosted_harness.client.post(_PLATFORM_AGENTS_PATH, json=body, headers=headers)
    assert first.status_code == 200, first.text
    assert first.json()["id"] == str(agent_id)  # hosted reads only `id`

    again = await hosted_harness.client.post(_PLATFORM_AGENTS_PATH, json=body, headers=headers)
    assert again.status_code == 200, again.text
    assert again.json()["id"] == str(agent_id)

    # A second assertion is a second, unrelated jti: hosted re-asks for a token once its cached
    # one nears expiry, and the backend accepts that too.
    assert (await _hosted_token(hosted_harness)).status_code == 200


@pytest.mark.asyncio
async def test_hosted_assertion_with_a_raw_thumbprint_kid_is_refused(hosted_harness) -> None:
    """Why hosted prefixes the kid: a bare base64url thumbprint may start with `-` or `_`."""
    raw_key = None
    for _ in range(5000):
        candidate = ec.generate_private_key(ec.SECP256R1())
        if _raw_thumbprint(candidate.public_key())[0] in "-_":
            raw_key = candidate
            break
    assert raw_key is not None, "no thumbprint starting with - or _ in 5000 keys"

    async def register(kid: str) -> httpx.Response:
        return await hosted_harness.client.post(
            "/v1/admin/platform/workload-clients",
            headers={"X-Admin-Key": _ADMIN_KEY, "Idempotency-Key": str(uuid.uuid4())},
            json={
                "client_id": f"kid-probe-{uuid.uuid4().hex}",
                "assertion_kid": kid,
                "assertion_algorithm": "ES256",
                "public_jwk": {
                    **_hosted_public_jwk(raw_key.public_key()),
                    "kid": kid,
                    "alg": "ES256",
                    "use": "sig",
                },
                "reason": "hosted kid contract probe",
            },
        )

    raw_kid = _raw_thumbprint(raw_key.public_key())
    refused = await register(raw_kid)
    assert refused.status_code == 422, refused.text
    assert refused.json() == {"detail": "Invalid public workload key registration"}

    # Same key, same body, prefixed kid: accepted, so the refusal above was the kid alone.
    accepted = await register(_KID_PREFIX + raw_kid)
    assert accepted.status_code == 201, accepted.text


@pytest.mark.asyncio
async def test_tenant_key_lists_connector_tools_only(
    hosted_harness, seed_user, db_session, tool_router
) -> None:
    token = await _bearer(hosted_harness)
    owner = _owner(seed_user)
    agent_id = await _register(hosted_harness, token, owner)

    minted = await _mint_tenant_key(
        hosted_harness, token, owner, agent_id, scopes=_TENANT_KEY_SCOPES
    )
    assert minted.status_code == 200, minted.text
    assert minted.json()["scopes"] == _TENANT_KEY_SCOPES
    raw_key = minted.json()["raw_key"]
    await db_session.commit()

    client = hosted_harness.client
    listed = await _mcp(client, raw_key, 1, "tools/list", {})
    assert listed.status_code == 200, listed.text
    names = [tool["name"] for tool in listed.json()["result"]["tools"]]
    assert names == [tool["name"] for tool in _FakeToolRouter.tools]
    assert not [
        name for name in names if name.startswith(("memory_", "project_", "vault_", "session_"))
    ]

    memory = await _mcp(
        client, raw_key, 2, "tools/call", {"name": "memory_search", "arguments": {"query": "x"}}
    )
    assert memory.status_code == 200, memory.text
    assert memory.json()["result"]["isError"] is True
    assert "missing scope: memories:read" in memory.json()["result"]["content"][0]["text"]
    assert tool_router.calls == []

    reached = await _mcp(
        client,
        raw_key,
        3,
        "tools/call",
        {"name": "GITHUB_LIST_REPOS", "arguments": {"owner": "iforge"}},
    )
    assert reached.status_code == 200, reached.text
    assert reached.json()["result"]["isError"] is False
    assert tool_router.calls == [("GITHUB_LIST_REPOS", {"owner": "iforge"})]
    assert tool_router.sessions_for == [seed_user.clerk_id]


@pytest.mark.asyncio
async def test_default_key_scopes_include_vault_read(hosted_harness, seed_user, db_session) -> None:
    """Why hosted ALWAYS passes the explicit list: the default is the whole runtime ceiling."""
    token = await _bearer(hosted_harness)
    owner = _owner(seed_user)
    agent_id = await _register(hosted_harness, token, owner)

    minted = await _mint_tenant_key(hosted_harness, token, owner, agent_id)
    assert minted.status_code == 200, minted.text
    scopes = minted.json()["scopes"]
    assert "vault:read" in scopes
    assert "memories:read" in scopes
    assert set(_TENANT_KEY_SCOPES) < set(scopes)


@pytest.mark.asyncio
async def test_deleting_the_agent_revokes_the_tenant_key(
    hosted_harness, seed_user, db_session, tool_router
) -> None:
    token = await _bearer(hosted_harness)
    owner = _owner(seed_user)
    agent_id = await _register(hosted_harness, token, owner)
    minted = await _mint_tenant_key(
        hosted_harness, token, owner, agent_id, scopes=_TENANT_KEY_SCOPES
    )
    assert minted.status_code == 200, minted.text
    raw_key = minted.json()["raw_key"]
    await db_session.commit()

    client = hosted_harness.client
    alive = await _mcp(client, raw_key, 1, "tools/list", {})
    assert alive.status_code == 200, alive.text

    deleted = await client.request(
        "DELETE",
        f"{_PLATFORM_AGENTS_PATH}/{agent_id}",
        json={"owner": owner},
        headers={
            "Authorization": f"Bearer {token}",
            "Idempotency-Key": f"iforge-hosted:agent:delete:{_DEPLOYMENT_ID}",
        },
    )
    assert deleted.status_code == 204, deleted.text
    await db_session.commit()

    revoked = await _mcp(client, raw_key, 2, "tools/list", {})
    assert revoked.status_code == 401, revoked.text


@pytest.mark.asyncio
async def test_no_iforge_alias_mcp_route(
    hosted_harness, seed_user, db_session, tool_router
) -> None:
    """D-25: the agent-facing wire path is `/v1/mcp/clawdi` and has no `iforge` twin."""
    token = await _bearer(hosted_harness)
    owner = _owner(seed_user)
    agent_id = await _register(hosted_harness, token, owner)
    minted = await _mint_tenant_key(
        hosted_harness, token, owner, agent_id, scopes=_TENANT_KEY_SCOPES
    )
    assert minted.status_code == 200, minted.text
    raw_key = minted.json()["raw_key"]
    await db_session.commit()

    client = hosted_harness.client
    served = await _mcp(client, raw_key, 1, "tools/list", {})
    assert served.status_code == 200, served.text
    alias = await client.post(
        "/v1/mcp/iforge",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        headers={"Authorization": f"Bearer {raw_key}"},
    )
    assert alias.status_code == 404, alias.text
