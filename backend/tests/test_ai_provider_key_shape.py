"""A cut-off or mangled API key is refused by every route that would save it."""

from __future__ import annotations

import logging

import pytest
from sqlalchemy import func, select

from app.models.ai_provider import AiProvider, AiProviderAuthPayload
from app.models.platform_idempotency import PlatformMutationIdempotency
from app.schemas.ai_provider import AiProviderUpsert
from app.services.vault_crypto import decrypt

GOOD = "sk-or-v1-fake-openrouter-key-000000"
OPENROUTER_URL = "https://openrouter.ai/api/v1"
REFUSAL = {
    "code": "provider_key_invalid",
    "message": "OpenRouter keys start with sk-or-v1-. Copy the whole key and try again.",
}
BAD_KEYS = {
    "no-prefix": "abc123",
    "cut-without-prefix": "or-v1-abcdefghijklmnop",
    "inner-space": "sk-or-v1-abcd efgh1234",
    "newline": "sk-or-v1-abcd\nefgh1234",
    "tab": "sk-or-v1-abcd\tefgh1234",
    "not-printable": "sk-or-v1-abcd\u200befgh1234",
    "prefix-alone": "sk-or-v1-",
    "seven-more": "sk-or-v1-1234567",
}


def _native(provider_id: str, native: str = "openrouter") -> dict:
    return {
        "provider_id": provider_id,
        "configuration_mode": "native",
        "native_provider": native,
        "auth": {"type": "api_key", "source": "managed"},
    }


def _catalog(provider_id: str, base_url: str, provider_type: str) -> dict:
    return {
        "provider_id": provider_id,
        "type": provider_type,
        "base_url": base_url,
        "api_mode": "openai_chat",
        "auth": {"type": "api_key", "source": "managed"},
    }


def _custom(provider_id: str, base_url: str) -> dict:
    return {
        "provider_id": provider_id,
        "configuration_mode": "custom",
        "type": "custom_openai_compatible",
        "base_url": base_url,
        "api_mode": "openai_chat",
        "runtime_env_name": "MY_ENDPOINT_API_KEY",
        "auth": {"type": "api_key", "source": "managed"},
    }


async def _accept(client, provider: dict, value: str, *, key: str | None = None, replace=False):
    return await client.post(
        "/v1/ai-providers/accept",
        headers={"Idempotency-Key": key or f"accept-{provider['provider_id']}-{len(value)}"},
        json={
            "provider": provider,
            "credential": {"type": "api_key", "value": value},
            "replace": replace,
        },
    )


async def _stored(db_session, user_id, provider_id: str) -> tuple[str, str]:
    payload = (
        await db_session.execute(
            select(AiProviderAuthPayload)
            .where(
                AiProviderAuthPayload.owner_user_id == user_id,
                AiProviderAuthPayload.provider_id == provider_id,
            )
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    return decrypt(payload.encrypted_payload, payload.nonce), payload.credential_revision


async def _count(db_session, model) -> int:
    return await db_session.scalar(select(func.count()).select_from(model))


@pytest.mark.parametrize("value", BAD_KEYS.values(), ids=BAD_KEYS.keys())
@pytest.mark.parametrize(
    "provider",
    [_native("router"), _catalog("router", OPENROUTER_URL, "openrouter")],
    ids=["native", "catalog-on-openrouter"],
)
async def test_accept_refuses_a_wrong_openrouter_key_and_writes_nothing(
    client, db_session, provider, value, caplog
):
    caplog.set_level(logging.DEBUG)
    providers = await _count(db_session, AiProvider)
    payloads = await _count(db_session, AiProviderAuthPayload)
    replays = await _count(db_session, PlatformMutationIdempotency)

    response = await _accept(client, provider, value)

    assert response.status_code == 422, response.text
    assert response.json() == {"detail": REFUSAL}
    assert await _count(db_session, AiProvider) == providers
    assert await _count(db_session, AiProviderAuthPayload) == payloads
    assert await _count(db_session, PlatformMutationIdempotency) == replays
    # The fixed message names the prefix; anything the person typed beyond it must not appear.
    typed = value.removeprefix("sk-or-v1-")
    if typed:
        assert typed not in response.text
        assert all(typed not in record.getMessage() for record in caplog.records)


async def test_a_well_shaped_key_is_saved_without_the_space_around_it(
    client, db_session, seed_user
):
    response = await _accept(client, _native("router"), f"  {GOOD}\n")

    assert response.status_code == 201, response.text
    assert (await _stored(db_session, seed_user.id, "router"))[0] == GOOD


async def test_auth_api_key_refuses_and_keeps_the_old_key(client, db_session, seed_user):
    assert (await _accept(client, _native("router"), GOOD)).status_code == 201
    before = await _stored(db_session, seed_user.id, "router")

    for value in BAD_KEYS.values():
        response = await client.post("/v1/ai-providers/router/auth/api-key", json={"value": value})
        assert response.status_code == 422, response.text
        assert response.json() == {"detail": REFUSAL}
    assert await _stored(db_session, seed_user.id, "router") == before

    replaced = f"  {GOOD}-new  "
    response = await client.post("/v1/ai-providers/router/auth/api-key", json={"value": replaced})
    assert response.status_code == 200, response.text
    assert (await _stored(db_session, seed_user.id, "router"))[0] == f"{GOOD}-new"


async def test_replacing_through_accept_keeps_the_old_key(client, db_session, seed_user):
    user_id = seed_user.id
    assert (await _accept(client, _native("router"), GOOD)).status_code == 201
    before = await _stored(db_session, user_id, "router")

    response = await _accept(client, _native("router"), "abc123", replace=True)

    assert response.status_code == 422, response.text
    assert response.json() == {"detail": REFUSAL}
    assert await _stored(db_session, user_id, "router") == before


async def test_patch_with_a_credential_refuses_and_keeps_the_old_key(client, db_session, seed_user):
    created = await _accept(client, _custom("router", OPENROUTER_URL), GOOD)
    assert created.status_code == 201, created.text
    before = await _stored(db_session, seed_user.id, "router")

    response = await client.patch(
        "/v1/ai-providers/router",
        json={"label": "renamed", "credential": {"type": "api_key", "value": "abc123"}},
    )

    assert response.status_code == 422, response.text
    assert response.json() == {"detail": REFUSAL}
    assert await _stored(db_session, seed_user.id, "router") == before
    assert (await client.get("/v1/ai-providers/router")).json().get("label") != "renamed"

    accepted = await client.patch(
        "/v1/ai-providers/router",
        json={"credential": {"type": "api_key", "value": f" {GOOD}-new "}},
    )
    assert accepted.status_code == 200, accepted.text
    assert (await _stored(db_session, seed_user.id, "router"))[0] == f"{GOOD}-new"


async def test_create_takes_no_typed_key_at_all(client, db_session):
    """POST /v1/ai-providers saves a provider, never a key value."""
    provider = _native("router")
    provider["auth"]["value"] = "abc123-typed-here"
    providers = await _count(db_session, AiProvider)

    response = await client.post("/v1/ai-providers", json=provider)

    assert response.status_code == 422, response.text
    assert "abc123-typed-here" not in response.text
    assert await _count(db_session, AiProvider) == providers
    assert await _count(db_session, AiProviderAuthPayload) == 0


@pytest.mark.parametrize(
    "provider",
    [
        _custom("endpoint", "https://llm.example.test/v1"),
        _catalog("endpoint", "https://llm.example.test/v1", "custom_openai_compatible"),
        _catalog("endpoint", "https://proxy.example.test/openrouter.ai/v1", "openrouter"),
    ],
    ids=["custom", "catalog", "openrouter-behind-a-proxy"],
)
async def test_a_custom_base_url_has_no_rule(client, db_session, seed_user, provider):
    response = await _accept(client, provider, "abc 123")

    assert response.status_code == 201, response.text
    assert (await _stored(db_session, seed_user.id, "endpoint"))[0] == "abc 123"


@pytest.mark.parametrize("native", ["anthropic", "openai"])
async def test_other_first_party_keys_need_no_prefix_but_no_whitespace(
    client, db_session, seed_user, native
):
    refused = await _accept(client, _native("direct", native), "abc 123")
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"]["code"] == "provider_key_invalid"
    assert "OpenRouter" not in refused.json()["detail"]["message"]

    # The refused accept rolled back the session this test shares with the app.
    await db_session.refresh(seed_user)
    assert (await _accept(client, _native("direct", native), "abc123")).status_code == 201


def test_the_rule_follows_the_host_not_the_spelling_of_the_url():
    from fastapi import HTTPException

    from app.services.ai_provider_key_shape import require_key_shape

    for url in ("https://OpenRouter.ai/api/v1/", "https://openrouter.ai./api/v1"):
        provider = AiProviderUpsert.model_validate(_catalog("router", url, "openrouter"))
        with pytest.raises(HTTPException):
            require_key_shape(provider, "abc123")
        assert require_key_shape(provider, GOOD) == GOOD


@pytest.mark.parametrize(
    ("route", "body"),
    [
        ("accept", {"credential": {"type": "api_key", "value": GOOD}}),
        ("accept", {"provider": _native("router"), "credential": {"value": GOOD}}),
        ("test", {"credential": GOOD}),
        ("router/auth/api-key", {"vlaue": GOOD}),
        ("router", {"credential": {"value": GOOD}}),
    ],
    ids=["no-provider", "no-credential-type", "test-route", "misspelled-field", "patch"],
)
async def test_no_schema_error_echoes_a_typed_key(client, route, body, caplog):
    """A body the schema refuses never reaches the routes, and must not come back either."""
    caplog.set_level(logging.DEBUG)
    method = client.patch if route == "router" else client.post

    response = await method(
        f"/v1/ai-providers/{route}", json=body, headers={"Idempotency-Key": "schema-error"}
    )

    assert response.status_code == 422, response.text
    assert GOOD not in response.text
    assert all(GOOD not in record.getMessage() for record in caplog.records)
    assert response.json()["detail"][0]["msg"]
