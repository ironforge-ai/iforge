"""Spike S4: the fenced backend path a hosted Cloud Agent needs, on the unchanged backend.

Phase 06.5.7 decides (Open Question 7) whether hosted may provision a strict-v2 fence and a
runtime-state row for every Agent it registers. Channel link creation (D-22) and an honest plugin
install (D-23) both need them. This module proves, against the real routes and with no backend
change, every step of that path, and pins the exact wire shapes hosted would have to send:

1. before a fence and runtime state, a link create answers 409 and a plugin install answers 409;
2. ``POST /v2/runtime/auth/keys`` provisions the fence and a deployment-bound key;
3. the smallest ``PUT /v1/platform/agents/{id}/runtime-state`` body the schema accepts, for an
   unmanaged openclaw runtime and for hermes (every remaining field is required: removing any one
   answers 422);
4. after it, a link create for a public Telegram account succeeds and a plugin install answers 202;
5. ``GET /v1/runtime/manifest`` with the deployment key (vault:read) carries the Telegram binding
   and its link token in ``secretValues`` under a strong ETag;
6. teardown: retire, runtime-state cleanup and ``DELETE /v1/platform/agents/{id}``.

Only third-party calls are faked, and none is needed here: a public Telegram account created
through ``POST /v1/admin/channels`` without a provider token never calls Telegram.
"""

from __future__ import annotations

import copy
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.core.config import settings
from app.core.database import RuntimeManifestSessions, get_runtime_manifest_sessions
from app.main import app
from app.models.agent_plugin import (
    AgentPluginInstallation,
    PluginCatalogEntry,
    PluginCatalogSnapshot,
    PluginCatalogSyncState,
)
from app.models.api_key import ApiKey
from app.models.channel import (
    BOT_AGENT_LINK_STATUS_ACTIVE,
    BOT_AGENT_LINK_STATUS_ARCHIVED,
    ChannelBotAgentLink,
)
from app.models.hosted_runtime import HostedRuntimeState
from app.models.runtime_observation import V2RuntimeEnvironmentFence
from app.models.session import AgentEnvironment
from app.models.user import User
from app.services.channels import channel_runtime_account_key
from app.services.runtime_source import (
    RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
    RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
    RUNTIME_BUNDLE_V2_MEDIA_TYPE,
    RUNTIME_CAPABILITIES_HEADER,
)

_ADMIN_KEY = "test-fence-contract-admin-secret"
_CLERK_ISSUER = "https://fence-contract-tests.clerk.example.test"
_STRICT_V2_LINK_DETAIL = "Only Cloud Agents can be linked or paired with channels."
_DEPLOYMENT_ID = "hdep-fence-contract"
_INSTANCE_ID = "hdep-fence-contract-instance"
_PLUGIN_NAME = "acme.tools"
_RETIREMENT_ID = "retire-fence-contract"
_CAPABILITIES = ", ".join(
    (
        "provider-identity-v1",
        RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
        RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
    )
)

# The one value hosted would send as a wire constant. The backend stores it and the stock tenants
# never run that CLI; only the shape matters (`@iforge/cli@<exact-semver>`, no build metadata).
S4_CLI_PACKAGE_SPEC = "@iforge/cli@0.0.0"

# The codex tool is required by the schema even for an unmanaged runtime. The PUT accepts any
# provider id, but the manifest renderer only accepts a deployment-scoped managed provider id
# (`clawdi-v2-deployment-<n>`) whose provider row exists for the owner, so the minimal body uses
# one and the manifest tests provision it first.
S4_MANAGED_PROVIDER_ID = "clawdi-v2-deployment-1"
_MINIMAL_TOOLS: dict[str, Any] = {
    "codex": {
        "enabled": True,
        "provider_id": S4_MANAGED_PROVIDER_ID,
        "primary_model": {"provider_id": S4_MANAGED_PROVIDER_ID, "model": "gpt-5.5"},
    }
}
_HERMES_DASHBOARD_ARGS = ["dashboard", "--host", "0.0.0.0", "--port", "9119", "--no-open"]
_HERMES_DASHBOARD_AUTH: dict[str, Any] = {
    "mode": "oidc",
    "provider": "self-hosted",
    "deploymentId": "hdep_hermesfixture",
    "issuer": "https://api.example.test/v2/hermes/oidc",
    "clientId": "clawdi-hermes-hdep_hermesfixture-r1",
    "accessRevision": 1,
    "publicUrl": "https://agent.example.test/hermes",
    "trustedProxies": ["10.173.0.1"],
    "activation": {"enabled": True, "capability": "hermes-self-hosted-oidc-v1"},
}


@pytest.fixture(autouse=True)
def _platform_admin_settings() -> Any:
    original_admin_key = settings.admin_api_key
    original_issuer = settings.clerk_jwt_issuer
    settings.admin_api_key = _ADMIN_KEY
    settings.clerk_jwt_issuer = _CLERK_ISSUER
    try:
        yield
    finally:
        settings.admin_api_key = original_admin_key
        settings.clerk_jwt_issuer = original_issuer


def _headers(key: str) -> dict[str, str]:
    return {"X-Admin-Key": _ADMIN_KEY, "Idempotency-Key": key}


def _owner(user: User) -> dict[str, str]:
    assert user.clerk_id is not None
    return {"kind": "clerk", "ref": user.clerk_id}


def minimal_runtime_state_body(owner: dict[str, str], runtime: str) -> dict[str, Any]:
    """The smallest body PUT /v1/platform/agents/{id}/runtime-state accepts, per runtime."""

    return {
        "owner": owner,
        "deployment_id": _DEPLOYMENT_ID,
        "instance_id": _INSTANCE_ID,
        "generation": 1,
        "cli_package_spec": S4_CLI_PACKAGE_SPEC,
        "locale": {"language": "en", "timezone": "UTC"},
        "system": {},
        "runtimes": {
            runtime: {
                "enabled": True,
                "providerMode": "unmanaged",
                "provider_ids": [],
                "install": {"source": "official"},
            }
        },
        "live_sync": {"enabled": False, "agents": []},
        "recovery": {"cacheManifest": False, "allowOfflineBoot": False},
        "tools": copy.deepcopy(_MINIMAL_TOOLS),
        "secretValues": {},
    }


def hermes_manifest_state_body(owner: dict[str, str], agent_id: uuid.UUID) -> dict[str, Any]:
    """Hermes needs its dashboard service and OIDC auth before the manifest will render."""

    body = minimal_runtime_state_body(owner, "hermes")
    body["runtimes"]["hermes"]["services"] = {"dashboard": {"args": list(_HERMES_DASHBOARD_ARGS)}}
    body["system"] = {"hermesDashboardAuth": copy.deepcopy(_HERMES_DASHBOARD_AUTH)}
    body["live_sync"] = {
        "enabled": True,
        "agents": [{"agentType": "hermes", "environmentId": str(agent_id)}],
    }
    return body


async def _managed_provider(client: httpx.AsyncClient, user: User) -> None:
    """The deployment-scoped managed AI provider the manifest's codex tool binds to."""

    response = await client.put(
        f"/v1/admin/ai-providers/{S4_MANAGED_PROVIDER_ID}",
        headers={"X-Admin-Key": _ADMIN_KEY},
        json={
            "owner": _owner(user),
            "base_url": "https://sub2api.test/v1",
            "api_key": "sk-managed-contract-test",
            "models": [{"id": "gpt-5.5"}],
        },
    )
    assert response.status_code == 200, response.text


async def _register_agent(
    client: httpx.AsyncClient, user: User, *, agent_type: str = "openclaw"
) -> uuid.UUID:
    agent_id = uuid.uuid4()
    response = await client.post(
        "/v1/platform/agents",
        headers=_headers(f"register-{agent_id}"),
        json={
            "owner": _owner(user),
            "agent_id": str(agent_id),
            "machine_id": f"fence-{agent_id.hex[:8]}",
            "machine_name": "fence-contract-agent",
            "agent_type": agent_type,
            "agent_version": "1.0.0",
            "os_name": "linux",
        },
    )
    assert response.status_code == 200, response.text
    return agent_id


async def _mint_deployment_key(
    client: httpx.AsyncClient, user: User, agent_id: uuid.UUID
) -> dict[str, Any]:
    response = await client.post(
        "/v2/runtime/auth/keys",
        headers=_headers(f"mint-{uuid.uuid4()}"),
        json={
            "owner": _owner(user),
            "label": "control-plane",
            "environmentId": str(agent_id),
            "deploymentId": _DEPLOYMENT_ID,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


async def _put_runtime_state(
    client: httpx.AsyncClient, agent_id: uuid.UUID, body: dict[str, Any]
) -> httpx.Response:
    return await client.put(
        f"/v1/platform/agents/{agent_id}/runtime-state",
        headers=_headers(f"state-{uuid.uuid4()}"),
        json=body,
    )


async def _fenced_agent(
    client: httpx.AsyncClient, user: User, *, agent_type: str = "openclaw"
) -> tuple[uuid.UUID, dict[str, Any]]:
    """Register an Agent, provision its fence and key, then write its runtime state."""

    agent_id = await _register_agent(client, user, agent_type=agent_type)
    key = await _mint_deployment_key(client, user, agent_id)
    body = (
        hermes_manifest_state_body(_owner(user), agent_id)
        if agent_type == "hermes"
        else minimal_runtime_state_body(_owner(user), agent_type)
    )
    state = await _put_runtime_state(client, agent_id, body)
    assert state.status_code == 200, state.text
    return agent_id, key


async def _public_telegram_account(client: httpx.AsyncClient) -> uuid.UUID:
    response = await client.post(
        "/v1/admin/channels",
        headers={"X-Admin-Key": _ADMIN_KEY},
        json={
            "provider": "telegram",
            "name": f"fence-contract-{uuid.uuid4().hex[:8]}",
            "visibility": "public",
        },
    )
    assert response.status_code == 201, response.text
    return uuid.UUID(response.json()["id"])


async def _link(client: httpx.AsyncClient, account_id: uuid.UUID, agent_id: uuid.UUID):
    return await client.post(
        f"/v1/channels/{account_id}/agent-links",
        json={"agent_id": str(agent_id)},
    )


async def _activate_catalog(db_session) -> None:
    revision = f"{uuid.uuid4().hex}{uuid.uuid4().hex[:8]}"
    db_session.add(
        PluginCatalogSnapshot(
            revision=revision,
            schema_version=2,
            entry_count=1,
            fetched_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    db_session.add(
        PluginCatalogEntry(
            snapshot_revision=revision,
            name=_PLUGIN_NAME,
            version="1.0.0",
            agent_plugins_schema="https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            source={
                "type": "github",
                "url": "https://github.com/Clawdi-AI/store",
                "path": f"v2/plugins/{_PLUGIN_NAME}",
                "commit": revision,
            },
            content_digest=f"sha256-tree-v1:{'a' * 64}",
            public_metadata={
                "display_name": "Acme Tools",
                "description": "Acme tools.",
                "publisher": "Acme",
                "category": "productivity",
                "keywords": ["acme"],
                "languages": ["en"],
                "icon": None,
                "components": {"skills": ["review"], "mcpServers": {"review": "streamable-http"}},
            },
            compatible_runtimes=["openclaw", "hermes"],
        )
    )
    await db_session.flush()
    sync_state = await db_session.get(PluginCatalogSyncState, 1)
    assert sync_state is not None
    sync_state.current_revision = revision
    sync_state.last_success_at = datetime.now(UTC)
    await db_session.commit()


@pytest_asyncio.fixture
async def manifest_client(client, db_session, engine) -> AsyncIterator[httpx.AsyncClient]:
    """The shared client, with the manifest route reading the committed database.

    The route authenticates the bearer itself (not through the overridden ``get_auth``), so a
    real deployment key is exercised end to end.
    """

    async def _manifest_sessions() -> AsyncIterator[RuntimeManifestSessions]:
        yield RuntimeManifestSessions(
            auth=db_session,
            snapshots=async_sessionmaker(engine, expire_on_commit=False),
        )

    app.dependency_overrides[get_runtime_manifest_sessions] = _manifest_sessions
    try:
        yield client
    finally:
        app.dependency_overrides.pop(get_runtime_manifest_sessions, None)


async def _manifest(
    client: httpx.AsyncClient, raw_key: str, *, etag: str | None = None
) -> httpx.Response:
    headers = {
        "Authorization": f"Bearer {raw_key}",
        "Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE,
        RUNTIME_CAPABILITIES_HEADER: _CAPABILITIES,
    }
    if etag is not None:
        headers["If-None-Match"] = etag
    return await client.get("/v1/runtime/manifest", headers=headers)


@pytest.mark.asyncio
async def test_without_runtime_state_link_and_plugin_are_refused(client, db_session, seed_user):
    agent_id = await _register_agent(client, seed_user)
    account_id = await _public_telegram_account(client)
    await _activate_catalog(db_session)

    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 409, linked.text
    assert linked.json()["detail"] == _STRICT_V2_LINK_DETAIL

    installed = await client.put(f"/v1/agents/{agent_id}/agent-plugins/{_PLUGIN_NAME}", json={})
    assert installed.status_code == 409, installed.text
    assert installed.json()["detail"] == {"code": "hosted_v2_runtime_required"}
    assert await db_session.scalar(select(AgentPluginInstallation.id).limit(1)) is None


@pytest.mark.asyncio
async def test_runtime_state_without_a_fence_still_refuses_the_link(client, db_session, seed_user):
    """The fence is what strict-v2 checks; runtime state alone is not enough for a link."""

    agent_id = await _register_agent(client, seed_user)
    account_id = await _public_telegram_account(client)

    state = await _put_runtime_state(
        client, agent_id, minimal_runtime_state_body(_owner(seed_user), "openclaw")
    )
    assert state.status_code == 200, state.text
    assert await db_session.get(V2RuntimeEnvironmentFence, agent_id) is None

    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 409, linked.text
    assert linked.json()["detail"] == _STRICT_V2_LINK_DETAIL


async def _assert_body_is_minimal(
    client: httpx.AsyncClient, agent_id: uuid.UUID, body: dict[str, Any]
) -> None:
    for field in body:
        reduced = {key: value for key, value in body.items() if key != field}
        response = await _put_runtime_state(client, agent_id, reduced)
        assert response.status_code == 422, (field, response.text)


@pytest.mark.asyncio
async def test_fence_and_minimal_runtime_state_for_openclaw(client, db_session, seed_user):
    agent_id = await _register_agent(client, seed_user)

    key = await _mint_deployment_key(client, seed_user, agent_id)
    assert key["raw_key"]
    assert "vault:read" in key["scopes"]
    assert "runtime-observations:write" in key["scopes"]
    fence = await db_session.get(V2RuntimeEnvironmentFence, agent_id)
    assert fence is not None
    assert fence.owner_id == seed_user.id
    assert fence.deployment_id == _DEPLOYMENT_ID
    api_key = await db_session.get(ApiKey, uuid.UUID(key["id"]))
    assert api_key is not None
    assert api_key.environment_id == agent_id
    assert api_key.runtime_deployment_id == _DEPLOYMENT_ID

    body = minimal_runtime_state_body(_owner(seed_user), "openclaw")
    await _assert_body_is_minimal(client, agent_id, body)
    assert await db_session.get(HostedRuntimeState, agent_id) is None

    response = await _put_runtime_state(client, agent_id, body)
    assert response.status_code == 200, response.text
    assert response.json()["deployment_id"] == _DEPLOYMENT_ID
    state = await db_session.get(HostedRuntimeState, agent_id)
    assert state is not None
    assert state.cli_package_spec == S4_CLI_PACKAGE_SPEC
    assert list(state.runtimes) == ["openclaw"]
    assert state.runtimes["openclaw"]["providerMode"] == "unmanaged"


@pytest.mark.asyncio
async def test_minimal_runtime_state_for_hermes(client, db_session, seed_user):
    agent_id = await _register_agent(client, seed_user, agent_type="hermes")
    await _mint_deployment_key(client, seed_user, agent_id)

    body = minimal_runtime_state_body(_owner(seed_user), "hermes")
    await _assert_body_is_minimal(client, agent_id, body)
    assert await db_session.get(HostedRuntimeState, agent_id) is None

    response = await _put_runtime_state(client, agent_id, body)
    assert response.status_code == 200, response.text
    state = await db_session.get(HostedRuntimeState, agent_id)
    assert state is not None
    assert list(state.runtimes) == ["hermes"]
    assert state.runtimes["hermes"]["providerMode"] == "unmanaged"


@pytest.mark.asyncio
async def test_after_runtime_state_link_and_plugin_proceed(client, db_session, seed_user):
    agent_id, _key = await _fenced_agent(client, seed_user)
    account_id = await _public_telegram_account(client)
    await _activate_catalog(db_session)

    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 201, linked.text
    link = await db_session.get(ChannelBotAgentLink, uuid.UUID(linked.json()["id"]))
    assert link is not None
    assert link.agent_id == agent_id
    assert link.status == BOT_AGENT_LINK_STATUS_ACTIVE

    installed = await client.put(f"/v1/agents/{agent_id}/agent-plugins/{_PLUGIN_NAME}", json={})
    assert installed.status_code == 202, installed.text
    assert installed.json()["desired_state"] == "present"
    assert installed.json()["convergence"] == "not_observed"


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_manifest_carries_the_telegram_binding(manifest_client, db_session, seed_user):
    client = manifest_client
    await _managed_provider(client, seed_user)
    agent_id, key = await _fenced_agent(client, seed_user)
    account_id = await _public_telegram_account(client)
    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 201, linked.text

    response = await _manifest(client, key["raw_key"])
    assert response.status_code == 200, response.text
    etag = response.headers["etag"]
    assert etag.startswith('"') and not etag.startswith("W/")
    body = response.json()
    assert body["schemaVersion"] == "iforge.hosted-runtime.bundle.v2"
    assert len(body["channelBindings"]) == 1
    binding = body["channelBindings"][0]
    account_key = channel_runtime_account_key(account_id)
    token_ref = f"secret://channels/telegram/{account_key}/agent-token"
    assert binding["provider"] == "telegram"
    assert binding["accountKey"] == account_key
    assert binding["agentTokenSecretRef"] == token_ref
    assert set(binding) == {
        "provider",
        "accountKey",
        "agentTokenSecretRef",
        "placeholderTokenSecretRef",
    }
    # The link token is delivered through secretValues, never inline in the binding.
    link_token = body["secretValues"][token_ref]
    assert ":" in link_token
    assert response.text.count(link_token) == 1

    unchanged = await _manifest(client, key["raw_key"], etag=etag)
    assert unchanged.status_code == 304
    assert unchanged.headers["etag"] == etag


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_tenant_key_without_vault_read_cannot_read_the_manifest(
    manifest_client, db_session, seed_user
):
    """D-24: only the control-plane deployment key reads link tokens; a tenant key cannot."""

    client = manifest_client
    await _managed_provider(client, seed_user)
    agent_id, key = await _fenced_agent(client, seed_user)
    minted = await client.post(
        "/v1/platform/auth/keys",
        headers=_headers(f"tenant-key-{uuid.uuid4()}"),
        json={
            "owner": _owner(seed_user),
            "label": "tenant-mcp",
            "environment_id": str(agent_id),
            "scopes": ["connectors:read", "connectors:invoke"],
        },
    )
    assert minted.status_code == 200, minted.text
    assert "vault:read" not in minted.json()["scopes"]

    refused = await _manifest(client, minted.json()["raw_key"])
    assert refused.status_code == 403, refused.text
    allowed = await _manifest(client, key["raw_key"])
    assert allowed.status_code == 200, allowed.text


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_retire_cleanup_delete_archives_and_revokes(manifest_client, db_session, seed_user):
    client = manifest_client
    owner = _owner(seed_user)
    await _managed_provider(client, seed_user)
    agent_id, key = await _fenced_agent(client, seed_user)
    account_id = await _public_telegram_account(client)
    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 201, linked.text
    link_id = uuid.UUID(linked.json()["id"])
    assert (await _manifest(client, key["raw_key"])).status_code == 200

    retired = await client.post(
        f"/v2/runtime/environments/{agent_id}/retire",
        headers=_headers(f"retire-{uuid.uuid4()}"),
        json={"expectedDeploymentBinding": _DEPLOYMENT_ID, "retirementId": _RETIREMENT_ID},
    )
    assert retired.status_code == 200, retired.text
    assert retired.json()["retirementId"] == _RETIREMENT_ID
    # Retirement closes the deployment key.
    assert (await _manifest(client, key["raw_key"])).status_code == 401

    cleanup_id = f"cleanup-{uuid.uuid4()}"
    cleaned = await client.post(
        f"/v2/runtime/environments/{agent_id}/runtime-state/cleanup",
        headers=_headers(cleanup_id),
        json={
            "environmentReference": str(agent_id),
            "expectedDeploymentBinding": _DEPLOYMENT_ID,
            "retirementId": _RETIREMENT_ID,
            "cleanupId": cleanup_id,
        },
    )
    assert cleaned.status_code == 200, cleaned.text
    assert cleaned.json()["runtimeStateStatus"] == "absent"
    db_session.expire_all()
    assert await db_session.get(HostedRuntimeState, agent_id) is None
    link = await db_session.get(ChannelBotAgentLink, link_id)
    assert link is not None
    assert link.status == BOT_AGENT_LINK_STATUS_ARCHIVED

    deleted = await client.request(
        "DELETE",
        f"/v1/platform/agents/{agent_id}",
        headers=_headers(f"delete-{uuid.uuid4()}"),
        json={"owner": owner},
    )
    assert deleted.status_code == 204, deleted.text
    agent = await db_session.get(AgentEnvironment, agent_id)
    assert agent is not None
    await db_session.refresh(agent)
    assert agent.archived_at is not None


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_delete_revokes_both_keys(manifest_client, db_session, seed_user):
    """DELETE alone (no retire) revokes the deployment key and any other key bound to the Agent."""

    client = manifest_client
    await _managed_provider(client, seed_user)
    agent_id, deployment_key = await _fenced_agent(client, seed_user)
    tenant = await client.post(
        "/v1/platform/auth/keys",
        headers=_headers(f"tenant-key-{uuid.uuid4()}"),
        json={
            "owner": _owner(seed_user),
            "label": "tenant-mcp",
            "environment_id": str(agent_id),
            "scopes": ["connectors:read", "connectors:invoke", "vault:read"],
        },
    )
    assert tenant.status_code == 200, tenant.text
    for raw_key in (deployment_key["raw_key"], tenant.json()["raw_key"]):
        assert (await _manifest(client, raw_key)).status_code == 200

    deleted = await client.request(
        "DELETE",
        f"/v1/platform/agents/{agent_id}",
        headers=_headers(f"delete-{uuid.uuid4()}"),
        json={"owner": _owner(seed_user)},
    )
    assert deleted.status_code == 204, deleted.text

    for raw_key in (deployment_key["raw_key"], tenant.json()["raw_key"]):
        assert (await _manifest(client, raw_key)).status_code == 401


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_manifest_needs_the_managed_provider_the_codex_tool_names(
    manifest_client, db_session, seed_user
):
    """Finding: the schema accepts the minimal body, but the manifest refuses it without the
    deployment-scoped managed provider (`PUT /v1/admin/ai-providers/clawdi-v2-deployment-<n>`)."""

    client = manifest_client
    agent_id, key = await _fenced_agent(client, seed_user)

    refused = await _manifest(client, key["raw_key"])
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == "Hosted Codex tool provider is missing or archived"

    await _managed_provider(client, seed_user)
    allowed = await _manifest(client, key["raw_key"])
    assert allowed.status_code == 200, allowed.text


@pytest.mark.asyncio
@pytest.mark.committed_db
async def test_hermes_manifest_needs_the_dashboard_state_the_minimal_body_omits(
    manifest_client, db_session, seed_user
):
    """Finding: Hermes renders a manifest only with its dashboard service and OIDC auth."""

    client = manifest_client
    await _managed_provider(client, seed_user)

    bare = await _register_agent(client, seed_user, agent_type="hermes")
    bare_key = await _mint_deployment_key(client, seed_user, bare)
    stored = await _put_runtime_state(
        client, bare, minimal_runtime_state_body(_owner(seed_user), "hermes")
    )
    assert stored.status_code == 200, stored.text
    refused = await _manifest(client, bare_key["raw_key"])
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == "Hermes direct dashboard requires official authentication"

    agent_id, key = await _fenced_agent(client, seed_user, agent_type="hermes")
    account_id = await _public_telegram_account(client)
    linked = await _link(client, account_id, agent_id)
    assert linked.status_code == 201, linked.text
    rendered = await _manifest(client, key["raw_key"])
    assert rendered.status_code == 200, rendered.text
    binding = rendered.json()["channelBindings"][0]
    assert binding["provider"] == "telegram"
    assert binding["agentTokenSecretRef"] in rendered.json()["secretValues"]
