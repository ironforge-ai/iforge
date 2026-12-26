"""A workload client's grant can be changed by the backend's own code without the web server.

An operator needs this when the server does not answer: a migration can refuse to go back while a
client holds a scope. PROGRAM is what runs then, in a new container of the backend's image with the
database and nothing else. It calls the same function as the admin route, so the checks and the
audit row are the route's. Here it runs as a process of its own against the test database.
"""

import asyncio
import base64
import json
import os
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, select

from app.models.audit import ControlPlaneAuditEvent
from app.models.platform_workload_auth import PlatformWorkloadClient
from tests.conftest import TEST_DATABASE_URL

pytestmark = pytest.mark.asyncio

PROGRAM = """\
# program: workload-client-scopes
import asyncio
import base64
import json
import sys
from uuid import uuid4

from fastapi import HTTPException

from app.core.database import control_engine, control_session_factory
from app.schemas.admin import AdminWorkloadClientScopesUpdate
from app.services.provider_environment_verifier_access import (
    inspect_verifier_access,
    update_workload_client_scopes,
)


async def main():
    asked = json.loads(base64.b64decode(sys.argv[1]))
    try:
        async with control_session_factory() as db:
            seen = await inspect_verifier_access(db, asked["client_id"])
        body = AdminWorkloadClientScopesUpdate(
            expected_revision=seen.revision, scopes=asked["scopes"], reason=asked["reason"]
        )
        async with control_session_factory() as db:
            done = await update_workload_client_scopes(
                db,
                client_id=asked["client_id"],
                body=body,
                request_id="offline-" + uuid4().hex,
            )
    except HTTPException as error:
        print("client-scopes: refused (" + str(error.status_code) + ")")
        return 1
    finally:
        await control_engine.dispose()
    if sorted(done.scopes) != sorted(asked["scopes"]):
        print("client-scopes: other scopes")
        return 1
    print("client-scopes: ok scopes=" + str(len(done.scopes)))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
"""

# Between the program's reading and its change, somebody else changes the client.
RACE = """\
import app.services.provider_environment_verifier_access as access
from sqlalchemy import text

from app.core.database import async_session_factory, engine

read = access.inspect_verifier_access


async def read_then_lose_the_race(db, client_id):
    seen = await read(db, client_id)
    async with async_session_factory() as other:
        await other.execute(
            text(
                "update platform_workload_clients set token_version = token_version + 1 "
                "where client_id = :id"
            ),
            {"id": client_id},
        )
        await other.commit()
    await engine.dispose()
    return seen


access.inspect_verifier_access = read_then_lose_the_race
"""

KEPT = [
    "platform:agents:create",
    "platform:agents:delete",
    "platform:keys:mint",
    "platform:keys:revoke",
    "platform:runtime-state:write",
    "platform:runtime-environments:retire",
]
WITHDRAWN = "platform:ai-providers:resolve"
REASON = "The scope is withdrawn, without the web server"


@pytest_asyncio.fixture
async def client(committed_db_session):
    kid = f"offline-{uuid4().hex}"
    row = PlatformWorkloadClient(
        client_id=f"offline-{uuid4().hex}",
        assertion_kid=kid,
        assertion_algorithm="RS256",
        public_jwk={"kty": "RSA", "kid": kid, "alg": "RS256", "use": "sig", "n": kid, "e": "AQAB"},
        status="active",
        allowed_scopes=[*KEPT, WITHDRAWN],
        token_version=1,
    )
    committed_db_session.add(row)
    await committed_db_session.commit()
    row_id = row.id
    yield row
    await committed_db_session.rollback()
    await committed_db_session.execute(
        delete(ControlPlaneAuditEvent).where(ControlPlaneAuditEvent.resource_id == str(row_id))
    )
    await committed_db_session.execute(
        delete(PlatformWorkloadClient).where(PlatformWorkloadClient.id == row_id)
    )
    await committed_db_session.commit()


async def run(client_id: str, *, scopes: list[str] = KEPT, before: str = "") -> tuple[int, str]:
    """The program as an operator's command line carries it."""
    payload = base64.b64encode((before + PROGRAM).encode()).decode()
    asked = json.dumps({"client_id": client_id, "scopes": scopes, "reason": REASON})
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        f"import base64; exec(base64.b64decode('{payload}'))",
        base64.b64encode(asked.encode()).decode(),
        cwd=Path(__file__).resolve().parents[1],
        env={**os.environ, "DATABASE_URL": TEST_DATABASE_URL},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(60):
            stdout, stderr = await process.communicate()
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode is not None
    print(stderr.decode())
    return process.returncode, stdout.decode()


async def audit_rows(session, client) -> list[ControlPlaneAuditEvent]:
    await session.rollback()
    await session.refresh(client)
    return list(
        await session.scalars(
            select(ControlPlaneAuditEvent).where(
                ControlPlaneAuditEvent.resource_id == str(client.id)
            )
        )
    )


async def test_it_withdraws_the_scope_and_writes_the_routes_audit_row(committed_db_session, client):
    code, out = await run(client.client_id)

    assert (code, out) == (0, "client-scopes: ok scopes=6\n")
    (row,) = await audit_rows(committed_db_session, client)
    assert client.allowed_scopes == KEPT
    assert (client.status, client.token_version) == ("active", 1)
    assert (row.actor_type, row.actor_user_id, row.source) == ("admin", None, "api.admin")
    assert row.action == "platform.workload_client.scopes"
    assert row.resource_type == "platform_workload_client"
    assert row.details["reason"] == REASON
    assert row.details["request_id"].startswith("offline-")
    assert row.details["before_scopes"] == [*KEPT, WITHDRAWN]
    assert row.details["after_scopes"] == KEPT
    assert row.details["before_revision"] != row.details["after_revision"]

    # Again: nothing left to change, so no second row.
    assert await run(client.client_id) == (0, "client-scopes: ok scopes=6\n")
    assert len(await audit_rows(committed_db_session, client)) == 1


async def test_it_compares_the_revision_with_what_is_there_at_the_change(
    committed_db_session, client
):
    assert await run(client.client_id, before=RACE) == (1, "client-scopes: refused (409)\n")
    assert await audit_rows(committed_db_session, client) == []
    assert client.allowed_scopes == [*KEPT, WITHDRAWN]


async def test_it_refuses_what_the_route_refuses(committed_db_session, client):
    assert await run(f"offline-{uuid4().hex}") == (1, "client-scopes: refused (404)\n")
    code, out = await run(client.client_id, scopes=[*KEPT, "platform:unknown"])
    assert code != 0 and out == ""
    client.status = "disabled"
    await committed_db_session.commit()
    assert await run(client.client_id) == (1, "client-scopes: refused (409)\n")
    assert await audit_rows(committed_db_session, client) == []
    assert client.allowed_scopes == [*KEPT, WITHDRAWN]
