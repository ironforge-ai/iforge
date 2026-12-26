"""A first-party control plane reads one owner's saved native key, and nobody else can.

This is the one route where a stored key enters a response. The tests plant obviously fake
keys and then look for them everywhere else they could have gone.
"""

from __future__ import annotations

import logging
import uuid
from pathlib import Path

import jwt
import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, func, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from app.core.config import settings
from app.main import app
from app.models.ai_provider import AiProvider, AiProviderAuthPayload
from app.models.audit import ControlPlaneAuditEvent
from app.models.user import User
from app.schemas.admin import AdminWorkloadClientScopesUpdate
from app.schemas.native_provider import native_provider
from app.services.api_key import mint_api_key
from app.services.platform_workload_auth import PLATFORM_WORKLOAD_SCOPES
from app.services.vault_crypto import encrypt
from tests.conftest import create_env_with_project
from tests.migration_harness import load_migration
from tests.test_platform_workload_oauth import WorkloadHarness, _access_token, _token_response
from tests.test_platform_workload_oauth import workload_harness as workload_harness

SCOPE = "platform:ai-providers:resolve"
ACTION = "ai_provider.saved_key.resolve"
URL = "/v1/platform/ai-providers/resolve-key"
KEYS = {
    "openrouter": "sk-or-v1-planted-fake-openrouter-000000",
    "anthropic": "sk-ant-planted-fake-anthropic-000000",
    "openai": "sk-proj-planted-fake-openai-000000",
}


def _owner(user: User) -> dict[str, str]:
    return {"kind": "clerk", "ref": user.clerk_id}


async def _save(client, native: str, *, provider_id: str | None = None) -> str:
    provider_id = provider_id or f"saved-{native}"
    response = await client.post(
        "/v1/ai-providers/accept",
        headers={"Idempotency-Key": f"save-{provider_id}"},
        json={
            "provider": {
                "provider_id": provider_id,
                "configuration_mode": "native",
                "native_provider": native,
                "auth": {"type": "api_key", "source": "managed"},
            },
            "credential": {"type": "api_key", "value": KEYS[native]},
        },
    )
    assert response.status_code == 201, response.text
    return provider_id


async def _insert(
    db: AsyncSession,
    user_id: uuid.UUID,
    provider_id: str,
    *,
    native: str = "openai",
    secret: str | None = KEYS["openai"],
    payload_archived: bool = False,
    **overrides,
) -> AiProvider:
    """A stored provider in a state the public routes may not produce."""
    routing = native_provider("openai" if native == "openai-codex" else native)
    values = {
        "owner_user_id": user_id,
        "provider_id": provider_id,
        "type": routing.type,
        "configuration_mode": "native",
        "native_provider": native,
        "native_variant": None,
        "base_url": routing.base_url,
        "api_mode": routing.api_mode,
        "runtime_env_name": routing.runtime_env_name,
        "auth_type": "api_key",
        "auth_metadata": {"source": "managed", "profile": "default"},
        **overrides,
    }
    provider = AiProvider(**values)
    db.add(provider)
    if secret is not None:
        ciphertext, nonce = encrypt(secret)
        metadata = values["auth_metadata"] or {}
        db.add(
            AiProviderAuthPayload(
                owner_user_id=user_id,
                provider_id=provider_id,
                auth_profile=str(metadata.get("profile") or "default"),
                kind=values["auth_type"],
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
                credential_revision=uuid.uuid4().hex,
                archived_at=func.now() if payload_archived else None,
            )
        )
    await db.commit()
    return provider


async def _resolve(harness: WorkloadHarness, token: str, owner: dict[str, str], provider_id: str):
    return await harness.client.post(
        URL,
        headers={"Authorization": f"Bearer {token}"},
        json={"owner": owner, "provider_id": provider_id},
    )


async def _audit_rows(db: AsyncSession) -> list[ControlPlaneAuditEvent]:
    return list(
        (
            await db.execute(
                select(ControlPlaneAuditEvent).where(ControlPlaneAuditEvent.action == ACTION)
            )
        )
        .scalars()
        .all()
    )


async def _tables_holding(db: AsyncSession, needle: str) -> set[str]:
    """Every table with a row whose text form holds the needle, as text or as bytes."""
    tables = (
        await db.execute(
            sa.text(
                "SELECT table_name FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
            )
        )
    ).scalars()
    found: set[str] = set()
    for table in tables.all():
        count = await db.scalar(
            sa.text(
                f'SELECT count(*) FROM "{table}" AS t '
                "WHERE strpos(t::text, :needle) > 0 OR strpos(t::text, :as_bytes) > 0"
            ),
            {"needle": needle, "as_bytes": needle.encode().hex()},
        )
        if count:
            found.add(table)
    return found


@pytest.mark.asyncio
@pytest.mark.parametrize("native", sorted(KEYS))
async def test_granted_token_reads_a_saved_native_key(client, seed_user, workload_harness, native):
    provider_id = await _save(client, native)
    token = await _access_token(workload_harness, SCOPE)

    response = await _resolve(workload_harness, token, _owner(seed_user), provider_id)

    assert response.status_code == 200, response.text
    assert response.json() == {"native_provider": native, "api_key": KEYS[native]}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_no_other_credential_reaches_the_route(
    client, db_session, seed_user, workload_harness
):
    provider_id = await _save(client, "openrouter")
    body = {"owner": _owner(seed_user), "provider_id": provider_id}
    cli_key = await mint_api_key(db_session, user_id=seed_user.id, label="cli")
    environment = await create_env_with_project(
        db_session, user_id=seed_user.id, machine_id="resolve-agent", machine_name="agent"
    )
    agent_key = await mint_api_key(
        db_session, user_id=seed_user.id, label="agent", environment_id=environment.id
    )
    user_jwt = jwt.encode(
        {"sub": seed_user.clerk_id, "iss": settings.clerk_jwt_issuer, "exp": 4_000_000_000},
        workload_harness.client_private_key,
        algorithm="RS256",
    )
    every_other_scope = await _access_token(
        workload_harness, " ".join(s for s in PLATFORM_WORKLOAD_SCOPES if s != SCOPE)
    )
    cases: list[tuple[str, dict[str, str], int]] = [
        ("no credential", {}, 401),
        ("user session token", {"Authorization": f"Bearer {user_jwt}"}, 401),
        ("user CLI key", {"Authorization": f"Bearer {cli_key.raw_key}"}, 401),
        ("agent key", {"Authorization": f"Bearer {agent_key.raw_key}"}, 401),
        ("admin key", {"X-Admin-Key": settings.admin_api_key}, 401),
        ("token without the scope", {"Authorization": f"Bearer {every_other_scope}"}, 403),
    ]

    for name, headers, expected in cases:
        response = await workload_harness.client.post(URL, headers=headers, json=body)
        assert response.status_code == expected, f"{name}: {response.text}"
        assert KEYS["openrouter"] not in response.text, name
    # The dashboard's own signed-in client is not a workload credential either.
    assert (await client.post(URL, json=body)).status_code == 401
    assert await _audit_rows(db_session) == []


@pytest.mark.asyncio
async def test_a_client_without_the_grant_gets_no_token(db_session, workload_harness):
    credential = await db_session.merge(workload_harness.credential)
    credential.allowed_scopes = [s for s in PLATFORM_WORKLOAD_SCOPES if s != SCOPE]
    await db_session.commit()

    refused = await _token_response(workload_harness, scope=SCOPE)

    assert refused.status_code == 400
    assert refused.json()["error"] == "invalid_scope"


@pytest.mark.asyncio
async def test_the_grant_is_a_full_set_put_and_withdrawing_it_stops_issued_tokens(
    client, db_session, seed_user, workload_harness
):
    provider_id = await _save(client, "openrouter")
    client_id = workload_harness.client_id
    admin = {"X-Admin-Key": settings.admin_api_key}
    url = f"/v1/admin/platform/workload-clients/{client_id}"
    without = [s for s in PLATFORM_WORKLOAD_SCOPES if s != SCOPE]
    credential = await db_session.merge(workload_harness.credential)
    credential.allowed_scopes = without
    await db_session.commit()

    async def _put(scopes: list[str]) -> None:
        current = await workload_harness.client.get(
            f"{url}/provider-environment-verifier", headers=admin
        )
        response = await workload_harness.client.put(
            f"{url}/scopes",
            headers=admin,
            json={
                "expected_revision": current.json()["revision"],
                "scopes": scopes,
                "reason": "saved key test",
            },
        )
        assert response.status_code == 200, response.text

    await _put(list(PLATFORM_WORKLOAD_SCOPES))
    token = await _access_token(workload_harness, SCOPE)
    granted = await _resolve(workload_harness, token, _owner(seed_user), provider_id)
    assert granted.status_code == 200, granted.text

    await _put(without)
    withdrawn = await _resolve(workload_harness, token, _owner(seed_user), provider_id)
    assert withdrawn.status_code == 403, withdrawn.text
    assert KEYS["openrouter"] not in withdrawn.text


@pytest.mark.asyncio
async def test_not_yours_and_not_there_are_one_answer(
    client, db_session, seed_user, workload_harness
):
    other = User(clerk_id=f"other_{uuid.uuid4().hex}", email="other@example.test")
    db_session.add(other)
    await db_session.commit()
    await _insert(db_session, other.id, "someone-elses")
    await _insert(db_session, seed_user.id, "archived", archived_at=func.now())
    await _insert(db_session, seed_user.id, "no-payload", secret=None)
    await _insert(db_session, seed_user.id, "archived-payload", payload_archived=True)
    token = await _access_token(workload_harness, SCOPE)
    cases = [
        (_owner(seed_user), "someone-elses", "saved_key_missing"),
        (_owner(seed_user), "never-existed", "saved_key_missing"),
        (_owner(seed_user), "archived", "saved_key_missing"),
        (_owner(seed_user), "no-payload", "saved_key_missing"),
        (_owner(seed_user), "archived-payload", "saved_key_missing"),
        ({"kind": "clerk", "ref": "user_unknown"}, "someone-elses", "owner_not_found"),
    ]

    bodies = []
    seen: set[uuid.UUID] = set()
    for owner, provider_id, result in cases:
        response = await _resolve(workload_harness, token, owner, provider_id)
        assert response.status_code == 404, f"{provider_id}: {response.text}"
        bodies.append(response.json())
        # One row for this call, and it names why.
        [row] = [row for row in await _audit_rows(db_session) if row.id not in seen]
        seen.add(row.id)
        assert row.details["result"] == result, provider_id
        assert row.details["resource"]["id"] == provider_id

    assert all(body == bodies[0] for body in bodies)
    assert bodies[0]["detail"]["code"] == "saved_key_missing"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "overrides",
    [
        {"auth_type": "oauth_profile", "auth_metadata": {"profile": "default"}},
        {
            "native": "openai-codex",
            "auth_type": "agent_profile",
            "auth_metadata": {"tool": "codex", "profile": "default"},
        },
        {"configuration_mode": "custom", "native_provider": None},
        {"configuration_mode": "connection", "native_provider": None},
        {"configuration_mode": "catalog", "native_provider": None},
        {"native": "gemini"},
        {"native_variant": "regional"},
        {"auth_metadata": {"source": "vault"}, "auth_ref": "vault://v/s/k"},
        {"auth_metadata": {"source": "env"}, "auth_ref": "env:OPENAI_API_KEY"},
        {"auth_type": "secret_ref", "auth_metadata": None, "auth_ref": "env:OPENAI_API_KEY"},
        {"auth_metadata": {"source": "managed", "profile": "work"}},
    ],
    ids=[
        "oauth",
        "codex",
        "custom",
        "connection",
        "catalog",
        "other-native",
        "variant",
        "vault-source",
        "env-source",
        "secret-ref",
        "other-profile",
    ],
)
async def test_other_providers_are_unsupported(db_session, seed_user, workload_harness, overrides):
    await _insert(db_session, seed_user.id, "unsupported", **overrides)
    token = await _access_token(workload_harness, SCOPE)

    response = await _resolve(workload_harness, token, _owner(seed_user), "unsupported")

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "saved_key_unsupported"
    assert KEYS["openai"] not in response.text
    [row] = await _audit_rows(db_session)
    assert row.details["result"] == "saved_key_unsupported"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("native", "secret"),
    [
        ("openrouter", "planted-cut-off-openrouter-000000"),
        ("openrouter", "sk-or-v1-planted broken 000000"),
        ("anthropic", "sk-ant-planted broken 000000"),
    ],
    ids=["no-prefix", "inner-space", "anthropic-inner-space"],
)
async def test_a_stored_key_of_the_wrong_shape_is_not_handed_out(
    db_session, seed_user, workload_harness, native, secret, caplog
):
    """Keys saved before the rule existed are still in the store."""
    await _insert(db_session, seed_user.id, "old-key", native=native, secret=secret)
    token = await _access_token(workload_harness, SCOPE)
    caplog.set_level(logging.DEBUG)

    response = await _resolve(workload_harness, token, _owner(seed_user), "old-key")

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "saved_key_invalid"
    assert secret not in response.text
    assert all(secret not in record.getMessage() for record in caplog.records)
    assert await _tables_holding(db_session, secret) == set()
    [row] = await _audit_rows(db_session)
    assert row.details["result"] == "saved_key_invalid"


@pytest.mark.asyncio
async def test_the_key_is_in_the_answer_and_nowhere_else(
    client, db_session, seed_user, workload_harness, caplog, capfd
):
    for native in KEYS:
        await _save(client, native)
    token = await _access_token(workload_harness, SCOPE)
    caplog.set_level(logging.DEBUG)
    logging.getLogger("app").debug("log capture is on")

    for native in KEYS:
        response = await workload_harness.client.post(
            URL,
            # A replay key the route must ignore: nothing may be stored for it.
            headers={"Authorization": f"Bearer {token}", "Idempotency-Key": f"replay-{native}"},
            json={"owner": _owner(seed_user), "provider_id": f"saved-{native}"},
        )
        assert response.status_code == 200, response.text
    refused = await _resolve(workload_harness, token, _owner(seed_user), "never-existed")
    assert refused.status_code == 404

    rows = await _audit_rows(db_session)
    assert sorted(row.details["result"] for row in rows) == [
        "saved_key_missing",
        "success",
        "success",
        "success",
    ]
    success = next(row for row in rows if row.resource_id == "saved-openai")
    assert success.target_user_id == seed_user.id
    assert success.details["owner"] == _owner(seed_user)
    assert success.details["resource"] == {"type": "ai_provider", "id": "saved-openai"}
    assert success.details["workload_sub"] == workload_harness.client_id

    # The search does find what is there, so finding no key means something.
    assert "control_plane_audit_events" in await _tables_holding(db_session, "saved-openai")
    captured = capfd.readouterr()
    logged = "\n".join(
        f"{record.getMessage()} {record.args!r} {record.exc_text}" for record in caplog.records
    )
    assert "log capture is on" in logged
    for native, key in KEYS.items():
        assert await _tables_holding(db_session, key) == set(), native
        assert key not in logged, native
        assert key not in captured.out + captured.err, native
        assert key not in refused.text, native


@pytest.mark.asyncio
async def test_no_key_leaves_when_the_audit_row_cannot_be_written(
    client, seed_user, workload_harness, monkeypatch
):
    provider_id = await _save(client, "openrouter")
    token = await _access_token(workload_harness, SCOPE)

    def _broken_audit(*args, **kwargs):
        raise RuntimeError("audit store unavailable")

    monkeypatch.setattr("app.routes.platform.record_control_plane_audit", _broken_audit)

    with pytest.raises(RuntimeError, match="audit store unavailable") as raised:
        await _resolve(workload_harness, token, _owner(seed_user), provider_id)

    assert KEYS["openrouter"] not in str(raised.getrepr(style="long", showlocals=False))


def test_the_key_is_in_no_repr_error_or_generated_example():
    from app.schemas.platform import PlatformSavedProviderKeyResponse

    key = KEYS["openrouter"]
    answer = PlatformSavedProviderKeyResponse(native_provider="openrouter", api_key=key)
    assert key not in repr(answer)
    assert key not in str(answer)
    with pytest.raises(ValueError) as invalid:
        PlatformSavedProviderKeyResponse.model_validate({"native_provider": "no", "api_key": key})
    assert key not in str(invalid.value)

    schema = app.openapi()["components"]["schemas"]["PlatformSavedProviderKeyResponse"]
    assert not {"example", "examples", "default"} & set(schema["properties"]["api_key"])
    assert not {"example", "examples"} & set(schema)


@pytest.mark.asyncio
async def test_older_code_refuses_every_token_of_a_client_with_the_new_grant(
    workload_harness, monkeypatch
):
    """Why the way back withdraws the grant before an older release runs."""
    assert SCOPE in workload_harness.credential.allowed_scopes
    monkeypatch.setattr(
        "app.services.platform_workload_auth.PLATFORM_WORKLOAD_SCOPES",
        tuple(s for s in PLATFORM_WORKLOAD_SCOPES if s != SCOPE),
    )

    response = await _token_response(workload_harness, scope="platform:agents:create")

    assert response.status_code == 503, response.text
    assert response.json()["error"] == "temporarily_unavailable"


def test_the_admin_schema_accepts_a_grant_of_every_scope():
    update = AdminWorkloadClientScopesUpdate(
        expected_revision="0" * 64, scopes=list(PLATFORM_WORKLOAD_SCOPES), reason="grant"
    )
    assert len(update.scopes) == 9
    assert SCOPE in update.scopes


REVISION = "a7c41e9d2b58"
PREVIOUS_HEAD_REVISION = "f6b3d1e8a4c2"


def test_scope_migration_is_the_single_head_on_top_of_the_previous_head() -> None:
    backend_dir = Path(__file__).parents[1]
    config = Config(str(backend_dir / "alembic.ini"))
    config.set_main_option("script_location", str(backend_dir / "alembic"))
    scripts = ScriptDirectory.from_config(config)

    assert scripts.get_heads() == [REVISION]
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS_HEAD_REVISION


def test_migration_widens_the_constraint_and_grants_nothing(engine: AsyncEngine) -> None:
    migration = load_migration(f"{REVISION}_saved_provider_key_scope.py", "saved_key_scope")
    schema = f"saved_key_scope_{uuid.uuid4().hex}"
    before = [s for s in PLATFORM_WORKLOAD_SCOPES if s != SCOPE]
    six = before[:6]

    def _grant(conn: sa.Connection, scopes: list[str]) -> None:
        with conn.begin_nested():
            conn.execute(
                sa.text("UPDATE platform_workload_clients SET allowed_scopes = :scopes"),
                {"scopes": scopes},
            )

    def _scopes(conn: sa.Connection) -> list[str]:
        return conn.scalar(sa.text("SELECT allowed_scopes FROM platform_workload_clients"))

    def run(conn: sa.Connection) -> None:
        old_op = migration.op
        conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(sa.text(f'SET search_path TO "{schema}"'))
        try:
            allowed = ",".join(f"'{scope}'" for scope in before)
            conn.execute(
                sa.text(
                    "CREATE TABLE platform_workload_clients (allowed_scopes varchar(64)[] "
                    "CONSTRAINT ck_platform_workload_clients_allowed_scopes CHECK "
                    "(cardinality(allowed_scopes) > 0 AND "
                    f"allowed_scopes <@ ARRAY[{allowed}]::varchar[]))"
                )
            )
            conn.execute(
                sa.text("INSERT INTO platform_workload_clients VALUES (:scopes)"), {"scopes": six}
            )
            migration.op = Operations(MigrationContext.configure(conn))

            migration.upgrade()
            assert _scopes(conn) == six
            _grant(conn, list(PLATFORM_WORKLOAD_SCOPES))
            with pytest.raises(sa.exc.IntegrityError):
                _grant(conn, [*before, "platform:unknown:scope"])
            with pytest.raises(RuntimeError, match="Revoke"):
                migration.downgrade()

            _grant(conn, six)
            migration.downgrade()
            assert _scopes(conn) == six
            with pytest.raises(sa.exc.IntegrityError):
                _grant(conn, [SCOPE])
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
