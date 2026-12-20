#!/usr/bin/env python3
"""Fail closed when a rebrand sweep touched a do-not-rename site.

Phase 03.1 renames the product's *public* identity from ``clawdi`` to ``iforge`` while leaving
internal source and test symbols upstream-aligned. The boundary between the two is not obvious
from a diff: 227 markdown lines carry both a rename target and a carve-out token, and several
carve-outs are self-consistent pairs -- renaming both halves keeps every existing check green
while the running system breaks. ``scripts/check_postgres_image_parity.py`` is the sharpest
example: rename its ``PIN_PATTERN`` together with the five image pins and parity still passes,
but every image pull 404s.

This script is the external witness those pairs lack. It asserts that specific literals are
still present at the specific paths that own them, that the two Alembic revision files are
still at their original paths, and that all 55 wire-protocol schema identifiers still resolve
somewhere in the tree. It renames nothing and reads nothing outside the repository.

Structure copied verbatim from ``scripts/check_postgres_image_parity.py``: no arguments, no
argparse, standard library only (so it runs under bare ``python3``, not only under ``uv``),
paths resolved from ``ROOT``, a domain ``RuntimeError`` subclass internally, ``SystemExit`` with
a readable message from ``main()``, and exactly one line of stdout on success.

Red and green behaviour is proven by ``backend/tests/test_rebrand_guards.py``.
"""

from __future__ import annotations

import subprocess
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# The pin names the iforge mirror (billing D-IMG, quick 261203-kae) of the same digest. The
# digest is the only integrity control on the database image, and moving the org segment again
# points every pull at a repository that may not hold that digest.
_PIN_IMAGE = "ghcr.io/ironforge-ai/postgres-pgbackrest"
_PIN_DIGEST = (
    f"{_PIN_IMAGE}:pg18@sha256:db8d1af12ebac7fe10c57730502a31e9b34586ac1ed32852639007dd77eda449"
)
# The enforcing regex, quoted as it appears in the parity checker's source. Split only to stay
# inside the project's 100-column limit; the concatenation is byte-identical to the file line.
_PIN_PATTERN_LINE = (
    r'PIN_PATTERN = re.compile(r"ghcr\.io/ironforge-ai/postgres-pgbackrest'
    r':pg18@sha256:[0-9a-f]{64}")'
)


class CarveOutError(RuntimeError):
    """A do-not-rename site named in phase 03.1 no longer carries its literal."""


# Every literal below was quoted verbatim from the working tree. Do not paraphrase and do not
# reconstruct one from memory -- open the file and copy the line. A carve-out that no longer
# matches its own source is a guard that fails for the wrong reason.
CARVE_OUTS: tuple[tuple[str, str], ...] = (
    # C-1 -- the pinned PostgreSQL image, at all five sites.
    ("config/postgres-image.txt", _PIN_DIGEST),
    ("docker-compose.test.yml", f"image: {_PIN_DIGEST}"),
    ("config/deploy.yml", f"image: &postgres-image {_PIN_DIGEST}"),
    (".github/workflows/backend-ci.yml", f"image: {_PIN_DIGEST}"),
    # C-2 -- the regex that enforces C-1. Renaming it *with* the pins keeps parity green.
    ("scripts/check_postgres_image_parity.py", _PIN_PATTERN_LINE),
    # C-6 -- the API key prefix moved in 06.5.10-17 and is pinned in the opposite direction by
    # RENAMED_LITERALS below.
    # C-5 -- the X-Clawdi-* wire headers and the Sentry scrub entry that moved with them all
    # moved in 06.5.10-08 and are pinned in the opposite direction by RENAMED_LITERALS below.
    # C-7 -- the persisted managed-provider id, present in ai_provider rows.
    ("backend/app/services/managed_ai_provider.py", 'CLAWDI_MANAGED_PROVIDER_ID = "clawdi"'),
    # C-7 -- upstream #973's reserved placeholder env NAME for a managed AI provider, emitted by the
    # backend as the manifest's `runtimeEnvName` and written by the runtime into an agent's own
    # config. Not user-set, so it is not an `IFORGE_*` alias member; 06.1-04 retired the alias pair
    # that pretended otherwise (user directive 2026-09-30) and pins both halves here instead.
    (
        "backend/app/services/managed_ai_provider.py",
        'MANAGED_AI_PROVIDER_RUNTIME_ENV = "CLAWDI_AI_API_KEY"',
    ),
    (
        "packages/shared/src/ai-provider.ts",
        'export const MANAGED_AI_PROVIDER_RUNTIME_ENV = "CLAWDI_AI_API_KEY";',
    ),
    # C-8 and C-9 -- the channel-message payload marker and the Discord gateway sub/aud pair moved in
    # 06.5.10-18 and are pinned in the opposite direction by RENAMED_LITERALS below.
    # C-4 -- the representative Literal[...] discriminator (hostedRuntimeObserved.v2) moved in
    # 06.5.10-15 and is pinned in the opposite direction by RENAMED_LITERALS below. The full 55
    # are checked separately by validate_schema_identifiers.
    # Upstream sync step 3 (06.1-08): a wire literal that arrived with ffffaa02 (#1334). The
    # hosted Baileys credential metadata key (read back from `creds.additionalData`) moved in
    # 06.5.10-16 with the socket key and is pinned in the opposite direction by RENAMED_LITERALS
    # below, as is the account-suspended problem type that arrived beside it (06.5.10-05).
    # The hosted bundled-skill marker pins (`HOSTED_BUNDLED_SKILL_MARKER_SCHEMA` in
    # packages/cli/src/runtime/hosted-bundled-skill.ts) were retired at upstream sync step 3
    # (06.1-08): upstream's #1117 follow-ups deleted the marker writer and its one-time adoption,
    # so no production code reads or writes the marker any more. Its schema id still resolves
    # (an upstream test fixture) and stays in SCHEMA_IDENTIFIERS below.
    # X-5 (D-07) -- the bundled skill ids are written into third-party agent config files on user
    # machines, and install.sh validates the skill member paths inside the release tarball.
    # RESEARCH's Wave-2 row listed the MCP server NAME as a rename target; D-07 deferred it
    # rather than refusing it. See planner deviation 2 in 03.1-01-PLAN.md.
    #
    # THE MCP SERVER NAME MOVED IN PHASE 03.3 (plan 03.3-01) and its entry was removed from here
    # in the same commit that moved it. It is a machine-local id -- upstream `clawdi` registers a
    # server under that same key inside a third-party agent's config, so leaving both products on
    # one name is the collision D-07 deferred rather than the compatibility it protects. Its
    # absence is now asserted, in the opposite direction, by
    # `scripts/check_rebrand_coexistence.py`; it is not unguarded, it is guarded elsewhere.
    #
    # `MCP_ENDPOINT_PATH` did NOT move and stays pinned below. It is the backend route served by
    # `backend/app/routes/mcp_bridge.py` and called by this CLI: a matched client/server wire
    # path, `CLASS: PERMANENT`. Two products never collide over it because each only ever calls
    # its own backend, so renaming it buys no coexistence and breaks every released client.
    ("packages/cli/src/mcp/server.ts", 'const MCP_ENDPOINT_PATH = "/v1/mcp/clawdi";'),
    #
    # THE HOSTED BUNDLED-SKILL ASSET DIRECTORY MOVED IN PHASE 03.3 (plan 03.3-10) and its entry
    # was removed from here in the same commit that moved it, alongside the `git mv` of
    # `packages/cli/skills/hosted-versions/1/clawdi` and both halves of the release-tarball
    # member contract (`packages/cli/src/lib/native-activation.ts` and `install.sh`). It is a
    # machine-local id in the same class as the MCP server name above: both products write a
    # `SKILL.md` into one path under a third-party agent's skill tree, so the last sync wins and
    # the loser's document is gone. Its absence is now asserted, in the opposite direction, by
    # `scripts/check_rebrand_coexistence.py`; it is not unguarded, it is guarded elsewhere.
    # X-2 / X-4 (D-07) -- the pre-rename Files service identity. RETIRED 2026-09-30 by user
    # directive (iforge names only): upstream #939 took Files off a service account, and there is
    # no production host carrying `clawdi-files` to recognise, so the `LEGACY_*` readers these
    # entries pinned were removed. Their absence is asserted, in the opposite direction, by
    # `packages/cli/tests/hosted-identity-move.test.ts` (no `LEGACY_*` export, no retired spelling
    # in non-test CLI source).
)

# D-18 -- the no-alias record. A wire literal that phase 06.5.10 renames leaves CARVE_OUTS (which
# demands the OLD spelling be present) and arrives here, which demands the NEW spelling be present
# at the owning path and the OLD one absent from it. Without this, retiring a carve-out would leave
# nothing in CI stopping the retired literal from coming back. Each entry is
# (path, retired literal, current literal, owning plan); both literals are quoted verbatim from the
# source line, as CARVE_OUTS' are. They live in this script rather than in the coexistence guard
# because backend/tests/test_rebrand_coexistence.py forbids wire literals in its own ledger.
RENAMED_LITERALS: tuple[tuple[str, str, str, str], ...] = (
    # 06.5.10-05 (D-06 re-judged: rename; D-16: mechanical) -- the RFC 9457 `type` the backend
    # emits for a suspended account and the dashboard matches byte for byte. Computed per response,
    # never persisted, so the cutover is code only and backend and web ship in one release.
    (
        "backend/app/schemas/problem.py",
        'ACCOUNT_SUSPENDED_PROBLEM_TYPE = "urn:clawdi:problem:account-suspended"',
        'ACCOUNT_SUSPENDED_PROBLEM_TYPE = "urn:iforge:problem:account-suspended"',
        "06.5.10-05",
    ),
    # 06.5.10-08 (D-06 re-judged: rename; D-16: mechanical) -- the skill-sync protocol header,
    # sent by every CLI and runtime and read by the backend. Headers are not persisted, so the
    # cutover is code plus re-delivery: backend, runtime image and tenants move in one window.
    (
        "backend/app/core/skill_sync_protocol.py",
        'SKILL_SYNC_PROTOCOL_HEADER = "X-Clawdi-Skill-Sync-Protocol"',
        'SKILL_SYNC_PROTOCOL_HEADER = "X-Iforge-Skill-Sync-Protocol"',
        "06.5.10-08",
    ),
    (
        "packages/cli/src/lib/skill-sync-protocol.ts",
        'export const SKILL_SYNC_PROTOCOL_HEADER = "X-Clawdi-Skill-Sync-Protocol";',
        'export const SKILL_SYNC_PROTOCOL_HEADER = "X-Iforge-Skill-Sync-Protocol";',
        "06.5.10-08",
    ),
    # T-03.1-02 -- the scrubber moves with the token header, so the renamed header never reaches
    # Sentry. A scrubber that fell back to the retired spelling would stop covering it.
    ("backend/app/core/sentry.py", '"x_clawdi_token",', '"x_iforge_token",', "06.5.10-08"),
    # 06.5.10-15 (D-06 re-judged: rename; D-16: mechanical; D-19 (b)) -- the observation
    # discriminator the runtime posts and the backend validates by Literal. Persisted in JSONB,
    # so the rows move by migration d4f1b8a2c6e3 and the Literal keeps no alias.
    (
        "backend/app/schemas/runtime_observation.py",
        'Literal["clawdi.hostedRuntimeObserved.v2"]',
        'Literal["iforge.hostedRuntimeObserved.v2"]',
        "06.5.10-15",
    ),
    # 06.5.10-16 (D-06 re-judged: rename; D-16: mechanical; D-19 (b)) -- the runtime-local wire
    # names. Both ends of each run on the same tenant and move by re-delivery (D-07): the managed
    # WhatsApp credential and socket metadata keys (read from and written to `creds.additionalData`
    # inside the tenant's own Baileys auth state) and the transport version string the CLI and the
    # egress sidecar compare. The nftables table is not pinned here: the plan's acceptance
    # criterion requires its retired name to appear nowhere under scripts, so INV-012's done-row
    # absence check and the ruleset test guard it instead.
    (
        "packages/cli/src/runtime/whatsapp-upstream-contract.ts",
        'CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_METADATA_KEY = "clawdi.managedWhatsAppCredential"',
        'CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_METADATA_KEY = "iforge.managedWhatsAppCredential"',
        "06.5.10-16",
    ),
    (
        "packages/cli/src/runtime/whatsapp-upstream-contract.ts",
        'CLAWDI_MANAGED_WHATSAPP_SOCKET_METADATA_KEY = "clawdi.managedWhatsAppSocket"',
        'CLAWDI_MANAGED_WHATSAPP_SOCKET_METADATA_KEY = "iforge.managedWhatsAppSocket"',
        "06.5.10-16",
    ),
    (
        "packages/cli/src/runtime/transparent-egress.ts",
        'TRANSPARENT_EGRESS_TRANSPORT_VERSION = "clawdi-transparent-egress-v1"',
        'TRANSPARENT_EGRESS_TRANSPORT_VERSION = "iforge-transparent-egress-v1"',
        "06.5.10-16",
    ),
    # 06.5.10-17 (D-23, settled by the user: one cutover, revoke and reissue, no dual prefix) --
    # the API key prefix, minted with and validated against on every request. Every key already
    # in `api_keys` is revoked by migration e5a2c9d3f7b1, so a retired-prefix key is refused by
    # the prefix check and by `revoked_at`.
    (
        "backend/app/core/auth.py",
        'API_KEY_PREFIX = "clawdi_"',
        'API_KEY_PREFIX = "iforge_"',
        "06.5.10-17",
    ),
    (
        "backend/app/services/api_key.py",
        'raw = "clawdi_" + secrets.token_urlsafe(32)',
        "raw = API_KEY_PREFIX + secrets.token_urlsafe(32)",
        "06.5.10-17",
    ),
    # 06.5.10-18 (D-07, settled: one-way) -- the JSONB payload marker that drives channel-message
    # dedup. Rows at rest move with Alembic revision f6b3d1e8a4c2.
    (
        "backend/app/routes/channel_routers/telegram.py",
        'ChannelMessage.payload.contains({"clawdi_system": marker})',
        'ChannelMessage.payload.contains({"iforge_system": marker})',
        "06.5.10-18",
    ),
    (
        "backend/app/routes/channel_routers/telegram.py",
        'tutorial_payload["clawdi_system"] = marker',
        'tutorial_payload["iforge_system"] = marker',
        "06.5.10-18",
    ),
    # 06.5.10-18 (D-16) -- the sub/aud pair gateway tokens carry. Tokens are short-lived, so one
    # issued before the window expires within its TTL; no alias accepts the retired value.
    (
        "backend/app/routes/channel_routers/discord.py",
        '_DISCORD_GATEWAY_CAPABILITY_SUBJECT = "clawdi_discord_gateway"',
        '_DISCORD_GATEWAY_CAPABILITY_SUBJECT = "iforge_discord_gateway"',
        "06.5.10-18",
    ),
    (
        "backend/app/routes/channel_routers/discord.py",
        '_DISCORD_GATEWAY_CAPABILITY_AUDIENCE = "clawdi_discord_gateway"',
        '_DISCORD_GATEWAY_CAPABILITY_AUDIENCE = "iforge_discord_gateway"',
        "06.5.10-18",
    ),
    # 06.5.10-23 (D-10 pinned name, D-16) -- the built-in MCP server and plugin are `iforge`. The
    # persisted MCP document is re-rendered on every poll (runtime-source.v8), so no alias reads
    # the retired key or discriminator.
    (
        "backend/app/services/runtime_source.py",
        'clawdi_mcp = mcp_document.servers.get("clawdi")',
        'platform_mcp = mcp_document.servers.get("iforge")',
        "06.5.10-23",
    ),
    (
        "backend/app/schemas/runtime.py",
        'platform: Literal["clawdi"]',
        'platform: Literal["iforge"]',
        "06.5.10-23",
    ),
    (
        "backend/app/schemas/plugin_catalog.py",
        'RESERVED_AGENT_PLUGIN_NAMES = frozenset({"clawdi"})',
        'RESERVED_AGENT_PLUGIN_NAMES = frozenset({"iforge"})',
        "06.5.10-23",
    ),
    # 06.5.10-23 (D-10 pinned name: skill `iforge`) -- the managed skill the product ships. The
    # guard refuses a project skill under that key and the shared client refuses to uninstall it;
    # the retired key is an ordinary key again.
    (
        "backend/app/routes/agent_skills.py",
        'identities[-1].local_skill_key == "clawdi"',
        'identities[-1].local_skill_key == "iforge"',
        "06.5.10-23",
    ),
    (
        "packages/shared/src/api/workspace-skill-client.ts",
        'mutation.skillKey === "clawdi"',
        'mutation.skillKey === "iforge"',
        "06.5.10-23",
    ),
    # 06.5.10-23 (D-07, D-16) -- the backend-to-runtime manifest wire values whose producer and
    # consumer both live here. Hosted tenants read no manifest before 06.5.9, tokens and certs are
    # minted per request, and no alias accepts a retired value. The auth-token ref is the secret
    # the CLI resolves; a manifest naming the retired ref resolves nothing.
    (
        "packages/cli/src/runtime/auth-token.ts",
        'RUNTIME_AUTH_TOKEN_SECRET_REF = "secret://clawdi/auth-token"',
        'RUNTIME_AUTH_TOKEN_SECRET_REF = "secret://iforge/auth-token"',
        "06.5.10-23",
    ),
    (
        "backend/app/services/companion_dispatch.py",
        'COMPANION_DISPATCH_AUDIENCE = "clawdi-runtime-companion-dispatch"',
        'COMPANION_DISPATCH_AUDIENCE = "iforge-runtime-companion-dispatch"',
        "06.5.10-23",
    ),
    (
        "backend/app/services/companion_dispatch.py",
        'COMPANION_APPROVAL_AUDIENCE = "clawdi-agent-companion-approval"',
        'COMPANION_APPROVAL_AUDIENCE = "iforge-agent-companion-approval"',
        "06.5.10-23",
    ),
    (
        "backend/app/services/whatsapp_baileys.py",
        'issuer="clawdi",',
        'issuer="iforge",',
        "06.5.10-23",
    ),
    (
        "backend/app/services/runtime_source.py",
        '"ISSUER": "clawdi",',
        '"ISSUER": "iforge",',
        "06.5.10-23",
    ),
    (
        "backend/app/services/channels.py",
        'return f"clawdi_{account_id.hex}"',
        'return f"iforge_{account_id.hex}"',
        "06.5.10-23",
    ),
    (
        "backend/app/services/channels.py",
        'return f"clawdi_{suffix}"',
        'return f"iforge_{suffix}"',
        "06.5.10-23",
    ),
    (
        "packages/cli/src/runtime/managed-baileys-compat.ts",
        "/^clawdi_[a-f0-9]{32}$/.test(value.capability)",
        "/^iforge_[a-f0-9]{32}$/.test(value.capability)",
        "06.5.10-23",
    ),
    # 06.5.10-24 (D-07, D-16) -- the Prometheus families operators scrape. No scrape config,
    # dashboard or alert rule in clawdi-fork or iforge-hosted names the retired families
    # (measured 2026-12-19), so the rename is a code cutover with no alias.
    (
        "backend/app/services/metrics.py",
        '"clawdi_backend_http_requests_total",',
        '"iforge_backend_http_requests_total",',
        "06.5.10-24",
    ),
    # 06.5.10-24 (D-16) -- the OpenAPI `info.title` and the identity the backend presents to the
    # Codex device-code endpoint. Upstream already sent an `originator` of its own product name
    # rather than OpenAI's Codex value, so the endpoint accepts a non-Codex originator; the change
    # is one constant and reversible.
    (
        "backend/app/core/config.py",
        'app_name: str = "clawdi"',
        'app_name: str = "iforge"',
        "06.5.10-24",
    ),
    (
        "backend/app/services/codex_oauth.py",
        '"originator": "clawdi",',
        '"originator": "iforge",',
        "06.5.10-24",
    ),
    # 06.5.10-24 (D-16) -- the `source:` value an exported session carries in its front matter.
    # The value is computed per export, so no live state holds it.
    (
        "backend/app/services/session_export.py",
        "f\"source: {_yaml_escape('clawdi-shared-session')}\",",
        "f\"source: {_yaml_escape('iforge-shared-session')}\",",
        "06.5.10-24",
    ),
    (
        "backend/app/services/session_export.py",
        "f\"source: {_yaml_escape('clawdi-session')}\",",
        "f\"source: {_yaml_escape('iforge-session')}\",",
        "06.5.10-24",
    ),
    (
        "packages/cli/src/adapters/sqlite.ts",
        'join(tmpdir(), "clawdi-session-index-")',
        'join(tmpdir(), "iforge-session-index-")',
        "06.5.10-24",
    ),
    # 06.5.10-25 (D-16) -- the OpenClaw secret-provider names the CLI writes into tenant OpenClaw
    # config and recognises on read. No alias: a ref under a retired name is not this product's.
    (
        "packages/cli/src/runtime/connection-provider-config.ts",
        '(ref.provider === "clawdi-connection" || ref.provider === "default") &&',
        '(ref.provider === "iforge-connection" || ref.provider === "default") &&',
        "06.5.10-25",
    ),
    (
        "packages/cli/src/runtime/connection-provider-config.ts",
        'ref.provider === "clawdi-runtime" && ref.id === `/${envName}`',
        'ref.provider === "iforge-runtime" && ref.id === `/${envName}`',
        "06.5.10-25",
    ),
    # 06.5.10-25 (D-16, D-07: no legacy reader) -- markers written into tenant systemd drop-ins and
    # context files. No tenant holds a retired block (dev and stage tenants are disposable and
    # hosted tenants run no reconciliation before 06.5.9), so the old frame is neither read nor
    # stripped.
    (
        "packages/cli/src/runtime/oom-protection.ts",
        'const BEGIN = "# ClawdiOOMProtection=v1";',
        'const BEGIN = "# IforgeOOMProtection=v1";',
        "06.5.10-25",
    ),
    (
        "packages/cli/src/runtime/manifest-runtime-config.ts",
        'const MANAGED_LOCALE_BLOCK_START = "<!-- >>> clawdi managed locale >>>";',
        'const MANAGED_LOCALE_BLOCK_START = "<!-- >>> iforge managed locale >>>";',
        "06.5.10-25",
    ),
    # 06.5.10-25 (D-16) -- the dashboard Files handoff redeem path. Only the client validator
    # moves: no producer of a Files handoff exists in clawdi-fork or iforge-hosted.
    (
        "packages/shared/src/api/runtime-navigation.ts",
        'const FILES_HANDOFF_PATH = "/__clawdi/files/handoff";',
        'const FILES_HANDOFF_PATH = "/__iforge/files/handoff";',
        "06.5.10-25",
    ),
    # 06.5.10-25 (D-16) -- the Hub source label for a project Skill, written into the Hermes Hub
    # lock on a tenant and compared back when ownership is checked.
    (
        "packages/cli/src/runtime/hosted-hermes-skill.ts",
        'source: source.type === "github" ? "github" : "clawdi",',
        'source: source.type === "github" ? "github" : "iforge",',
        "06.5.10-25",
    ),
    (
        "packages/cli/src/runtime/hosted-hermes-skill.ts",
        'source: type === "github" ? "github" : "clawdi",',
        'source: type === "github" ? "github" : "iforge",',
        "06.5.10-25",
    ),
    # 06.5.10-25 (D-16) -- the identity the CLI presents to the backend and writes into a user's env
    # file. The User-Agent is computed per request and the backend only logs it; the vault marker
    # is a comment the CLI writes into a binding file on pull, so the cutover is code only.
    (
        "packages/cli/src/lib/api-client.ts",
        "const USER_AGENT = `clawdi-cli/${getCliVersion()}`;",
        "const USER_AGENT = `iforge-cli/${getCliVersion()}`;",
        "06.5.10-25",
    ),
    (
        "packages/cli/src/lib/hosted-deploy-client.ts",
        "const USER_AGENT = `clawdi-cli/${getCliVersion()}`;",
        "const USER_AGENT = `iforge-cli/${getCliVersion()}`;",
        "06.5.10-25",
    ),
    (
        "packages/cli/src/lib/vault-env.ts",
        'const MARKER = "# clawdi-vault-binding ";',
        'const MARKER = "# iforge-vault-binding ";',
        "06.5.10-25",
    ),
    # 06.5.10-26 (D-16) -- the managed CLI root and its activation bin. No tenant holds the old
    # root (hosted tenants run no reconciliation before 06.5.9 and the runtime images name no
    # managed root), so nothing reads the retired path and no state moves.
    (
        "packages/cli/src/runtime/paths.ts",
        'const managedCliRoot = join(maintainedRoot, "clawdi");',
        'const managedCliRoot = join(maintainedRoot, "iforge");',
        "06.5.10-26",
    ),
    (
        "packages/cli/src/runtime/paths.ts",
        'cliManagedBin: join(managedCliRoot, "bin", "clawdi"),',
        'cliManagedBin: join(managedCliRoot, "bin", "iforge"),',
        "06.5.10-26",
    ),
    # 06.5.10-26 (D-16) -- the tenant PATH link the hosted cleanup removes, named after the bin key
    # npm uses for `@iforge/cli`. Only the cleanup reads it, and the guard in
    # removeHostedCliPathExposure keeps the OpenClaw image's own link out of reach.
    (
        "packages/cli/src/runtime/cli-update.ts",
        'const HOSTED_TENANT_PATH_CLI = "/usr/local/bin/clawdi";',
        'const HOSTED_TENANT_PATH_CLI = "/usr/local/bin/iforge";',
        "06.5.10-26",
    ),
    (
        "packages/cli/src/runtime/cli-update.ts",
        "throw new Error(`hosted tenant PATH contains an unmanaged clawdi symlink target: ${target}`);",
        "throw new Error(`hosted tenant PATH contains an unmanaged iforge symlink target: ${target}`);",
        "06.5.10-26",
    ),
)

# C-10 -- Alembic resolves migrations by revision id, never by filename, so renaming these buys
# nothing and guarantees a permanent conflict every time this fork tracks upstream.
ALEMBIC_REVISION_FILES: tuple[str, ...] = (
    "backend/alembic/versions/2d4c8e1b7a90_clawdi_native_channels.py",
    "backend/alembic/versions/c1d99ac4f9e6_clawdi_serve_v1_schema.py",
)

# C-4 -- the 55 distinct wire-protocol schema identifiers, enumerated verbatim. These are
# pydantic ``Literal[...]`` discriminators persisted in Postgres JSONB and in on-disk runtime
# state, so a rename makes already-written rows fail their own validation on read.
SCHEMA_IDENTIFIERS: tuple[str, ...] = (
    "clawdi.authStatus.v1",
    "clawdi.capabilities.v1",
    "clawdi.cliNpmBootstrapStatus.v1",
    "clawdi.cliUpgradeState.v2",
    "clawdi.configPaths.v1",
    "clawdi.daemonAuthTokenRevision.v1",
    "clawdi.deploy.v1",
    "clawdi.egressProfiles.v1",
    "clawdi.hermesManifestSkillReceipt.v2",
    "clawdi.hostedBundledSkillMarker.v1",
    "clawdi.hostedCatalogSkillArchive.v1",
    "clawdi.hostedManagedConfig.v1",
    "clawdi.hostedManagedMcpServers.v1",
    "clawdi.hostedManagedMcpServers.v2",
    "clawdi.hostedManagedMcpServers.v3",
    "clawdi.hostedRuntimeObserved.v2",
    "clawdi.hostedRuntimeProviderHealth.v1",
    "clawdi.hostPolicy.v1",
    "clawdi.liveSyncEnvironments.v1",
    "clawdi.managedBaileysCompat.v3",
    "clawdi.managedBaileysPatchReceipt.v4",
    "clawdi.managedBaileysPatchReceipt.v999",
    "clawdi.managedSkillReservations.v1",
    "clawdi.managedWhatsAppAuth.v1",
    "clawdi.managedWhatsAppSocket.v1",
    "clawdi.nativeInstall.v1",
    "clawdi.nativeOAuthCredentialEvidence.v1",
    "clawdi.nativeRelease.v1",
    "clawdi.oauthCredentialOwnership.v2",
    "clawdi.openclawManifestSkillReceipt.v2",
    "clawdi.privateDirectoryLockOwner.v1",
    "clawdi.runtimeAppliedState.v2",
    "clawdi.runtimeApplyIdentity.v1",
    "clawdi.runtimeBootStatus.v1",
    "clawdi.runtimeContext.v2",
    "clawdi.runtimeConvergeLockOwner.v1",
    "clawdi.runtimeDesiredState.v1",
    "clawdi.runtimeEgressSidecarSecrets.v1",
    "clawdi.runtimeHeartbeatObservation.v1",
    "clawdi.runtimeInstallInventory.v1",
    "clawdi.runtimeInstallReceipts.v1",
    "clawdi.runtimeInstanceData.v1",
    "clawdi.runtimeOAuthCredential.v1",
    "clawdi.runtimeProjection.v1",
    "clawdi.runtimeRunConfig.v1",
    "clawdi.runtimeSensitiveInstanceData.v1",
    "clawdi.runtimeStatus.v1",
    "clawdi.runtimeSyncState.v1",
    "clawdi.runtimeVerify.v1",
    "clawdi.runtimeWatchEvent.v1",
    "clawdi.runtimeWatchStatus.v1",
    "clawdi.share.v1",
    "clawdi.whatsappBaileysAuthState.v1",
    "clawdi.whatsappBaileysProviderEvent.v1",
    "clawdi.whatsappBaileysProviderMessage.v1",
)

# R-4: identifiers that ARE allowed to move, because nothing persists or validates them. The
# native release protocol is read only by the release tooling in this repository (plan 04
# renames it to ``iforge.nativeRelease.v1``). ``authStatus`` and ``configPaths`` are the
# human/scripting output of ``iforge auth status --json`` and ``iforge config paths --json``:
# never stored, never parsed back (BRAND-02, 2026-10-22 user directive).
MOVABLE_SCHEMA_IDENTIFIERS = frozenset(
    {"clawdi.nativeRelease.v1", "clawdi.authStatus.v1", "clawdi.configPaths.v1"}
)

# Identifiers UPSTREAM retired, not ones this fork renamed. Upstream sync step 3 (06.1-08,
# ffffaa02 #1334): the runtime convergence rewrite (#1165-#1203), the retired instance-data
# replica (#1189) and the managed MCP / Baileys receipt moves removed every literal of these
# 18 from upstream's own tree (verified with `git grep -F` at ffffaa02: zero hits each, where
# a26c3fb3 had them). The C-4 check exists to catch a fork-side rename; an identifier upstream
# no longer writes or reads cannot be renamed by anyone, so it is excluded from the
# must-resolve set and kept in SCHEMA_IDENTIFIERS as the historical record of the 55.
# The two Skill receipt ids (``hermesManifestSkillReceipt.v2``, ``openclawManifestSkillReceipt.v2``)
# join them in 06.5.10-27: upstream collapsed Skill ownership onto the reservation ledger, and the
# last fork-side reference was the cleanup of the retired receipts directory, deleted because no
# host carries it.
RETIRED_UPSTREAM_SCHEMA_IDENTIFIERS = frozenset(
    {
        "clawdi.cliUpgradeState.v2",
        "clawdi.daemonAuthTokenRevision.v1",
        "clawdi.hermesManifestSkillReceipt.v2",
        "clawdi.hostedManagedConfig.v1",
        "clawdi.hostedManagedMcpServers.v1",
        "clawdi.hostedManagedMcpServers.v2",
        "clawdi.hostedManagedMcpServers.v3",
        "clawdi.hostedRuntimeProviderHealth.v1",
        "clawdi.liveSyncEnvironments.v1",
        "clawdi.managedBaileysPatchReceipt.v4",
        "clawdi.managedBaileysPatchReceipt.v999",
        "clawdi.managedWhatsAppAuth.v1",
        "clawdi.openclawManifestSkillReceipt.v2",
        "clawdi.runtimeHeartbeatObservation.v1",
        "clawdi.runtimeInstallInventory.v1",
        "clawdi.runtimeInstallReceipts.v1",
        "clawdi.runtimeInstanceData.v1",
        "clawdi.runtimeProjection.v1",
        "clawdi.runtimeSensitiveInstanceData.v1",
        "clawdi.runtimeSyncState.v1",
    }
)

# D-18 -- the schema-identifier half of the no-alias record. A ``clawdi.<name>.vN`` id that phase
# 06.5.10 renames leaves the must-resolve set above and is listed here instead: its current id
# must resolve somewhere in the tree and its retired id must resolve nowhere outside the entry's
# allowed paths (a migration that has to read the old spelling out of rows already written, say).
# Each entry is (retired id, current id, owning plan, allowed paths); the schema-id
# rename plans (09-12, 15, 16) each add their ids in the commit that renames them.
# The one place a retired runtime wire id is still written: the data migration that reads it out
# of rows already stored (06.5.10-15). Its mapping is the only record of the retired spellings.
_WIRE_ID_MIGRATION = "backend/alembic/versions/d4f1b8a2c6e3_iforge_runtime_wire_ids.py"

RENAMED_SCHEMA_IDENTIFIERS: tuple[tuple[str, str, str, tuple[str, ...]], ...] = (
    ("clawdi.deploy.v1", "iforge.deploy.v1", "06.5.10-10", ()),
    (
        "clawdi.capabilities.v1",
        "iforge.capabilities.v1",
        "06.5.10-11",
        ("apps/desktop/src/native-cli.test.ts",),
    ),
    ("clawdi.runtimeStatus.v1", "iforge.runtimeStatus.v1", "06.5.10-12", ()),
    (
        "clawdi.runtimeAppliedState.v2",
        "iforge.runtimeAppliedState.v2",
        "06.5.10-12",
        ("packages/cli/src/runtime/applied-state.test.ts",),
    ),
    ("clawdi.cliNpmBootstrapStatus.v1", "iforge.cliNpmBootstrapStatus.v1", "06.5.10-12", ()),
    ("clawdi.runtimeVerify.v1", "iforge.runtimeVerify.v1", "06.5.10-12", ()),
    ("clawdi.runtimeWatchEvent.v1", "iforge.runtimeWatchEvent.v1", "06.5.10-12", ()),
    (
        "clawdi.hostedRuntimeObserved.v2",
        "iforge.hostedRuntimeObserved.v2",
        "06.5.10-15",
        (
            _WIRE_ID_MIGRATION,
            "backend/tests/test_runtime_observed_v2_schema.py",
            "backend/tests/test_sync_heartbeat.py",
        ),
    ),
    (
        "clawdi.hosted-runtime.manifest.v1",
        "iforge.hosted-runtime.manifest.v1",
        "06.5.10-15",
        (
            _WIRE_ID_MIGRATION,
            "backend/tests/test_rebrand_inventory.py",
            "packages/cli/src/runtime/runtime-bundle-v2.test.ts",
        ),
    ),
    (
        "clawdi.hosted-runtime.manifest.v2",
        "iforge.hosted-runtime.manifest.v2",
        "06.5.10-15",
        (_WIRE_ID_MIGRATION, "backend/tests/test_rebrand_inventory.py"),
    ),
    (
        "clawdi.hosted-runtime.bundle.v2",
        "iforge.hosted-runtime.bundle.v2",
        "06.5.10-15",
        (
            _WIRE_ID_MIGRATION,
            "packages/cli/src/runtime/runtime-bundle-v2.test.ts",
            "scripts/rewrite_brand_strings.py",
        ),
    ),
    (
        "clawdi.runtimeStateCleanupReceipt.v1",
        "iforge.runtimeStateCleanupReceipt.v1",
        "06.5.10-15",
        (_WIRE_ID_MIGRATION, "backend/tests/test_runtime_state_cleanup.py"),
    ),
    (
        "clawdi.whatsappBaileysProviderEvent.v1",
        "iforge.whatsappBaileysProviderEvent.v1",
        "06.5.10-15",
        (_WIRE_ID_MIGRATION, "backend/tests/test_whatsapp_baileys.py"),
    ),
    (
        "clawdi.whatsappBaileysProviderMessage.v1",
        "iforge.whatsappBaileysProviderMessage.v1",
        "06.5.10-15",
        (_WIRE_ID_MIGRATION,),
    ),
    (
        "clawdi.whatsapp.sidecar-health.v1",
        "iforge.whatsapp.sidecar-health.v1",
        "06.5.10-15",
        (
            "backend/tests/test_rebrand_inventory.py",
            "packages/whatsapp-baileys-sidecar/src/healthcheck.test.ts",
        ),
    ),
    (
        "clawdi.whatsapp.sidecar-capabilities.v1",
        "iforge.whatsapp.sidecar-capabilities.v1",
        "06.5.10-15",
        (),
    ),
    # 06.5.10-16 (D-19 (b)) -- the runtime-local wire ids: both ends run on the same tenant and
    # move together by re-delivery (D-07). The two tests below spell the retired profiles id to
    # prove it is refused.
    (
        "clawdi.egressProfiles.v1",
        "iforge.egressProfiles.v1",
        "06.5.10-16",
        (
            "packages/cli/tests/egress_addon/iforge_egress_addon_test.py",
            "packages/cli/tests/runtime-egress-profiles.test.ts",
        ),
    ),
    (
        "clawdi.egressSnapshot.v1",
        "iforge.egressSnapshot.v1",
        "06.5.10-16",
        (
            "packages/cli/tests/egress_addon/iforge_egress_addon_test.py",
            "packages/cli/tests/runtime-warm-egress.test.ts",
        ),
    ),
    (
        "clawdi.egressWarm.v1",
        "iforge.egressWarm.v1",
        "06.5.10-16",
        ("packages/cli/tests/runtime-warm-egress.test.ts",),
    ),
    ("clawdi.hostedAgentPluginArchive.v1", "iforge.hostedAgentPluginArchive.v1", "06.5.10-16", ()),
    (
        "clawdi.hostedAgentPluginReceipts.v2",
        "iforge.hostedAgentPluginReceipts.v2",
        "06.5.10-16",
        ("packages/cli/src/runtime/hosted-agent-plugin-package.test.ts",),
    ),
    (
        "clawdi.hostedCatalogSkillArchive.v1",
        "iforge.hostedCatalogSkillArchive.v1",
        "06.5.10-16",
        ("packages/cli/src/runtime/hosted-sourced-skill-archive.test.ts",),
    ),
    (
        "clawdi.managedWhatsAppCredential.v1",
        "iforge.managedWhatsAppCredential.v1",
        "06.5.10-16",
        ("packages/cli/src/runtime/whatsapp-upstream-contract.test.ts",),
    ),
    (
        "clawdi.managedWhatsAppSocket.v1",
        "iforge.managedWhatsAppSocket.v1",
        "06.5.10-16",
        ("packages/cli/src/runtime/whatsapp-upstream-contract.test.ts",),
    ),
    ("clawdi.whatsappBaileysAuthState.v1", "iforge.whatsappBaileysAuthState.v1", "06.5.10-16", ()),
)

_SCHEMA_IDENTIFIER_SHAPE = r"clawdi\.[A-Za-z][A-Za-z0-9]*\.v[0-9]+"

# Files that enumerate the identifiers rather than using them. Scanning them would make the
# C-4 check vacuous: this script alone would keep every name "resolving" forever.
_SCHEMA_SCAN_EXCLUDES: tuple[str, ...] = (
    ":(exclude).planning",
    ":(exclude)scripts/check_rebrand_carveouts.py",
    ":(exclude)backend/tests/test_rebrand_guards.py",
    ":(exclude)config/rebrand-allowlist.txt",
)


def validate_carve_outs(contents: dict[str, str] | None = None) -> int:
    """Assert every ``CARVE_OUTS`` literal is still present at its own path.

    ``contents`` maps repository-relative paths to file text. When it is ``None`` the mapping is
    read from ``ROOT``; tests inject a mapping instead so a red case never has to write a
    corrupted pin to disk.

    Returns the number of literals verified. Raises ``CarveOutError`` on the first miss, naming
    the path so the failure is actionable without reading this file.
    """
    if contents is None:
        contents = {path: (ROOT / path).read_text(encoding="utf-8") for path, _ in CARVE_OUTS}

    for path, literal in CARVE_OUTS:
        text = contents.get(path)
        if text is None:
            raise CarveOutError(f"{path} is absent from the contents given to the carve-out guard")
        if literal not in text:
            raise CarveOutError(f"{path} no longer contains the carve-out literal {literal!r}")

    return len(CARVE_OUTS)


def validate_renamed_literals(contents: dict[str, str] | None = None) -> int:
    """Assert every ``RENAMED_LITERALS`` entry holds its new literal and no longer its old one.

    ``contents`` maps repository-relative paths to file text, injected by tests exactly as
    ``validate_carve_outs`` takes it. When it is ``None`` the mapping is read from ``ROOT``.

    Returns the number of renames proven. Raises ``CarveOutError`` on the first failure, naming
    the path, the literal and the plan that owns the rename.
    """
    if contents is None:
        contents = {
            path: (ROOT / path).read_text(encoding="utf-8")
            for path, _retired, _current, _plan in RENAMED_LITERALS
        }

    for path, retired, current, plan in RENAMED_LITERALS:
        text = contents.get(path)
        if text is None:
            raise CarveOutError(
                f"{path} is absent from the contents given to the renamed-literal guard ({plan})"
            )
        if retired in text:
            raise CarveOutError(
                f"{path} carries the retired literal {retired!r}; plan {plan} renamed it and "
                "keeps no alias"
            )
        if current not in text:
            raise CarveOutError(
                f"{path} does not carry the renamed literal {current!r} (plan {plan})"
            )

    return len(RENAMED_LITERALS)


def validate_alembic_revisions() -> int:
    """Assert both C-10 migration files are still at their original paths."""
    for path in ALEMBIC_REVISION_FILES:
        if not (ROOT / path).is_file():
            raise CarveOutError(f"{path} was renamed or removed; Alembic resolves by revision id")

    return len(ALEMBIC_REVISION_FILES)


def _scan_schema_identifiers() -> set[str]:
    """Every ``clawdi.<name>.vN`` literal that still resolves somewhere in the tree."""
    completed = subprocess.run(
        ["git", "grep", "-Iho", "-E", _SCHEMA_IDENTIFIER_SHAPE, "--", *_SCHEMA_SCAN_EXCLUDES],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode == 1:
        # git grep exits 1 when nothing matched. Every identifier is then missing, which the
        # caller reports far more usefully than an empty-output exception would.
        return set()
    if completed.returncode != 0:
        raise CarveOutError(
            f"git grep failed while scanning schema identifiers: {completed.stderr.strip()}"
        )

    return {line.strip() for line in completed.stdout.splitlines() if line.strip()}


def validate_schema_identifiers() -> int:
    """Assert all 55 C-4 identifiers still resolve, except the ones R-4 allows to move, the ones
    upstream retired and the ones this fork has renamed (``RENAMED_SCHEMA_IDENTIFIERS``)."""
    found = _scan_schema_identifiers()
    renamed = {retired for retired, _current, _plan, _allowed in RENAMED_SCHEMA_IDENTIFIERS}
    missing = sorted(
        identifier
        for identifier in SCHEMA_IDENTIFIERS
        if identifier not in found
        and identifier not in MOVABLE_SCHEMA_IDENTIFIERS
        and identifier not in RETIRED_UPSTREAM_SCHEMA_IDENTIFIERS
        and identifier not in renamed
    )
    if missing:
        raise CarveOutError(
            f"{len(missing)} wire-protocol schema identifiers no longer resolve: "
            + ", ".join(missing)
        )

    return len(SCHEMA_IDENTIFIERS)


def _grep_schema_identifier(identifier: str, allowed: tuple[str, ...]) -> list[str]:
    """Files carrying ``identifier`` outside the guards and outside ``allowed`` (``git grep``)."""
    completed = subprocess.run(
        [
            "git",
            "grep",
            "-Il",
            "-F",
            "-e",
            identifier,
            "--",
            *_SCHEMA_SCAN_EXCLUDES,
            *(f":(exclude){path}" for path in allowed),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode == 1:
        # git grep exits 1 when nothing matched: the state a retired id is driving towards.
        return []
    if completed.returncode != 0:
        raise CarveOutError(
            f"git grep failed while scanning for {identifier!r}: {completed.stderr.strip()}"
        )

    return [line.strip() for line in completed.stdout.splitlines() if line.strip()]


def validate_renamed_schema_identifiers(
    scan: Callable[[str, tuple[str, ...]], list[str]] | None = None,
) -> int:
    """Assert every renamed schema id resolves under its current name and not its retired one.

    ``scan(identifier, allowed_paths)`` returns the files carrying the identifier outside the
    guard files and ``allowed_paths``; tests inject it, as ``validate_carve_outs`` takes contents.

    Returns the number of renames proven. Raises ``CarveOutError`` on the first failure, naming
    the identifier, the first offending path where there is one, and the owning plan.
    """
    scan = scan or _grep_schema_identifier

    for retired, current, plan, allowed in RENAMED_SCHEMA_IDENTIFIERS:
        if not scan(current, ()):
            raise CarveOutError(
                f"renamed schema identifier {current!r} resolves nowhere in the tree (plan {plan})"
            )
        leftovers = scan(retired, allowed)
        if leftovers:
            raise CarveOutError(
                f"retired schema identifier {retired!r} still resolves at {leftovers[0]} "
                f"(plan {plan} renamed it to {current!r} and keeps no alias)"
            )

    return len(RENAMED_SCHEMA_IDENTIFIERS)


def main() -> None:
    try:
        count = validate_carve_outs()
        count += validate_alembic_revisions()
        count += validate_schema_identifiers()
        renames = validate_renamed_literals()
        renames += validate_renamed_schema_identifiers()
    except CarveOutError as error:
        raise SystemExit(f"rebrand carve-outs failed: {error}") from error
    print(f"rebrand carve-outs passed: {count} literals verified, {renames} renames proven")


if __name__ == "__main__":
    main()
