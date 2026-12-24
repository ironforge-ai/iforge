# CLI development

Guide for contributors hacking on `packages/cli/`. Commands below are run from the repo root unless noted.

## Running the CLI locally

Four ways to exercise the CLI, ordered from fastest inner loop to
closest-to-end-user:

| When you want to… | Use |
| --- | --- |
| Iterate on a command with instant reload | `bun run packages/cli/src/index.ts <args>` |
| Verify the bundled output + bin wrapper | `bun --cwd packages/cli run build` then `node packages/cli/bin/iforge.mjs <args>` |
| Exercise a globally-installed CLI from source | `bun link` (see below) |
| Simulate an `npm publish` | `bun pm pack` (see below) |

Native release builds use one catalog-backed layout:
`dist-native/<target>/{iforge,skills/,egress-addon/}`. The supported targets are
Linux x64/arm64 for glibc and musl, plus macOS x64/arm64. Build and exercise the
host target with the same internal lifecycle command used by ephemeral CI:

```bash
bun run --cwd packages/cli build:native
bun run --cwd packages/cli test:native-linux-lifecycle:internal
```

The lifecycle command exercises the Linux x64 release layout. `build:native`
itself builds the current host target. By default, release builds sign the macOS binaries
with the Desktop Developer ID identity and Bun's JIT entitlements, then submit
a zip containing each executable to `notarytool`. The published asset remains a
tar archive containing the signed executable; bare executables cannot carry a
stapled notarization ticket, so release verification uses `codesign`,
the `notarytool` Accepted status and submission log. `spctl` is informational for
bare executables. Developer ID signing requires all Apple credentials and fails
before final artifact upload if any are missing. See [the manual release
instructions](#to-ship-a-new-version-after-bootstrap) for the temporary ad-hoc mode.

Done: `scripts/test.sh cli tests/cli-publish-workflow.test.ts` exits 0.

Read-only local commands (`skill init`, `config *`, `status --json` while
unauthenticated) work without a backend. Anything that hits the API
(`auth login`, `setup`, `push`, `pull`, `doctor`, `skill install/list/rm`,
`memory *`, `vault *`, `run`) targets `$IFORGE_API_URL`, which defaults to
the baked-in production URL for release builds and `http://localhost:8000`
for dev builds (`bun run dev` / `build:dev`).

## Automatic updates

Interactive CLI invocations discover updates in a background worker. The daemon
also checks hourly. Both automatic paths install the newest observed version
that has been recorded as npm `latest` for at least 24 hours, skipping intermediate
versions and never downgrading. This is local observation time, not npm publication
time: a new machine starts its own 24-hour wait. `~/.iforge/update.json` retains up
to eight version observations, including the newest eligible version and the
oldest pending candidate during a burst of releases. `iforge update` and `iforge update --yes` install the current
`latest` immediately; `--check` only reports availability. Installer exact pins
use `IFORGE_VERSION`; installers resolve `latest` when no pin is supplied.

Native installers and updaters use only `iforge-cli-manifest-v2.txt` and tolerate
future targets and metadata. Releases generate, attest, and publish only v2;
release checks enforce the full current target matrix. Installed native CLIs
≤0.15.8 can no longer self-update and must reinstall with
`curl -fsSL https://raw.githubusercontent.com/ironforge-ai/iforge/main/install.sh | sh`. npm installations are unaffected.

Desktop can bootstrap the shared native layout without taking over an npm or
Homebrew launcher:

```bash
iforge update --native-bootstrap --min-version 0.16.6 --json
```

The `iforge.nativeBootstrap.v1` envelope reports `installed`,
`already-current`, `upgraded`, `foreign-owner`, or `failed`, together with the
selected version and stable launcher path. A foreign launcher is never replaced;
network or activation failures leave the active version untouched.

Done: `bun run --cwd packages/cli test -- tests/commands/update.test.ts` passes
in the isolated runner.

## Uninstall

`iforge uninstall` composes daemon uninstall, teardown, OAuth sign-out, and local
state removal. See [Uninstall](uninstall.md) for ownership and Desktop behavior.
Native install metadata adds optional `installedBy\tdesktop`; normal updates preserve it.
Desktop passes `CLAWDI_UNINSTALL_KEEP_CLI=1` when the user unchecks CLI removal.

Done: `scripts/test.sh cli tests/commands/uninstall.test.ts` exits 0 in the isolated runner.

## Self-managed background sync

On macOS and Linux, `iforge daemon install` saves a service PATH with the
first eligible directories for `openclaw` and `node` from the install-time
shell PATH, the CLI executable directory, and standard platform bin
directories. It excludes the working directory, its descendants, and their
symlink aliases. Running the installer from `$HOME` exempts those paths from
that check. Linux also includes existing user bin directories, such as
`~/.local/bin`.

If OpenClaw workspace resolution fails after a CLI update or a change to your
OpenClaw or Node installation, confirm that `openclaw agents list --json`
works in the terminal and run `iforge daemon install` again. Updating iforge or
restarting the existing daemon keeps its current service definition.

## Machine output

All commands and every `--json` surface follow this contract:

- Emit exactly one JSON object with a string `schemaVersion` such as
  `"iforge.<name>.v1"`. Lists belong in a named array inside that object.
- Format each JSON object on one line, including Desktop sign-in progress on
  stderr, so consumers can read streaming events one line at a time.
- Write results to stdout. Write errors, progress, and prompts to stderr so
  stdout remains parseable JSON.
- Exit non-zero on failure; describe the failure on stderr without exposing
  internal errors.
- Exit codes: `0` means success, `1` means a command or API error, `2` means
  `session extract` is not configured, and `4` means authorization is required.
- Consumers must check the supported `schemaVersion` before parsing the payload.
  Change that version when field names, types, or meanings change.
- Human tables print full IDs accepted by the corresponding read/remove
  commands.
- Destructive commands use `confirmOrRequireYes`: prompt in a TTY and require
  `-y, --yes` in a non-interactive shell.

This applies to credential imports/materialization, vault imports/deletion/detachment,
channel deletion, project member removal/leave/unsharing, teardown, skill and memory
removal, AI provider removal, agent project unlinking, invitation decline/cancellation,
share-link revocation, and local share removal. `--json` never implies `--yes`.

Use `vault detach`, `agent projects link`/`unlink`, and `daemon`. AI provider live
tests use `--live`; project lists include agent workspaces with `--include-workspaces`.
`inbox accept`/`join --agent <agent-id>` always links the project as additional context.
The former aliases and compatibility flags are rejected.

`iforge setup` keeps background-service installation enabled by default in
non-interactive shells; its TTY installation prompt is unchanged.

The new Cloud resource commands emit these envelopes:

| Command | JSON result |
| --- | --- |
| `agent list --json` | `{schemaVersion: "iforge.agentList.v1", agents: [{id, name, display_name, agent_type, machine_name, last_seen_at, kind, deployment_status}]}` |
| `agent rm <agent-id> --yes --json` | `{schemaVersion: "iforge.agentRm.v1", id, status: "disconnected"}` |
| `agent start/stop/restart <agent-id> --json` | `{schemaVersion: "iforge.agentStart.v1" / "iforge.agentStop.v1" / "iforge.agentRestart.v1", id, deployment_id, operation_name, status: "accepted" / "succeeded"}` |
| `agent plugins list <agent-id> --json` | `{schemaVersion: "iforge.agentPluginsList.v1", agent_id, plugins: [...]}` |
| `agent plugins install <agent-id> <plugin-name> --json` | `{schemaVersion: "iforge.agentPluginsInstall.v1", status: "accepted", ...desiredState}` |
| `agent plugins rm <agent-id> <plugin-name> --yes --json` | `{schemaVersion: "iforge.agentPluginsRm.v1", status: "accepted", ...desiredAbsence}` |
| `session rm <session-id> --yes --json` | `{schemaVersion: "iforge.sessionRm.v1", id, status: "deleted"}` |
| `session list --uploaded --json` | `{schemaVersion: "iforge.sessionList.v2", sessions: [...], total}` |
| `project rm <project> --yes --json` | `{schemaVersion: "iforge.projectRm.v1", id, status: "archived"}` |

Cloud Agent commands accept the stable Agent UUID from `agent list`, rather than
a deployment ID or local adapter type. `agent list` joins deployments by that UUID:
`kind` is `"local"` or `"cloud"`, and `deployment_status` is the observed deployment
summary state (null for local agents or an unobserved deployment). If the deployment
API is unavailable, both new fields are null and a diagnostic is written to stderr;
the Agent list still succeeds.

Lifecycle commands wait for their operation by default; `--no-wait` reports
acceptance without polling. They require no confirmation. Cloud Agent removal
permanently deletes the deployment and its saved data. Its `agentRm.v1` result
includes `deployment_id`, `operation_name` (null for converged absence), and
`subscription_choice`; `status` is `"accepted"` while deletion is pending or
`"deleted"` when the server confirms completion. Local removal retains the
`"disconnected"` result. A renewing paid subscription requires
`--cancel-subscription` or `--keep-subscription`; interactive selection defaults
to cancel, and non-interactive removal requires `--yes` plus a subscription choice.
Included Basic defaults to cancel; other non-renewing subscriptions default to
keep, matching the dashboard.

Plugin install reads the catalog; omitting `<plugin-name>` prompts for a choice
in a TTY or prints available names to stderr in a non-interactive shell. Optional
`--plugin-version` must match the catalog version. Plugin mutations report desired-state
acceptance; use `agent plugins list` to inspect observed runtime convergence.
Failed convergence returns a non-zero exit code. Plugin removal requires
`confirmOrRequireYes`.

Write commands also support explicit `--json`. Successful mutations emit one
object; human messages and prompts move to stderr. `--json` preserves the
command's existing confirmation policy and never implies `--yes`. Declining a
prompt emits `status: "declined"` and exits 1 without performing the mutation;
successful mutations emit their command-specific success status.

| Command | Schema version and result fields |
| --- | --- |
| `memory add`, `memory rm` | `iforge.memoryAdd.v1` (`id`, `category`, `status`); `iforge.memoryRm.v1` (`id`, `status`) |
| `skill add`, `skill install`, `skill rm` | `iforge.skillAdd.v1`, `iforge.skillInstall.v1` (`project_id` and upload/install metadata); `iforge.skillRm.v1` (`project_id`, `skill_key`, `status`) |
| `vault set`, `vault import`, `vault rm` | `iforge.vaultSet.v1`, `iforge.vaultImport.v1`, `iforge.vaultRm.v1` (`project_id`, `vault_id`, `vault`, `section`, `keys`, `status`) |
| `vault attach`, `vault detach` | `iforge.vaultAttach.v1`, `iforge.vaultDetach.v1` (`project_id`, `vault_id`, `vault`, `status`, `attached_project_count` when changed) |
| `project share`, `project invite` | `iforge.projectShare.v1` (`project_id` and link metadata, including the one-time `url`); `iforge.projectInvite.v1` (invitation metadata) |
| `project share-links` | `iforge.projectShareLinks.v1` (`project_id`, `links` for listing; `project_id`, `id`, `status: "revoked"` for revocation) |
| `project invites` | `iforge.projectInvites.v1` (`project_id`, `invitations` for listing; `project_id`, `id`, `status: "canceled"` for cancellation or `status: "declined"` on a declined prompt) |
| `agent projects link`, `agent projects unlink`, `agent projects move` | `iforge.agentProjectsLink.v1` (binding metadata); `iforge.agentProjectsUnlink.v1` (`agent_id`, `project_id`, `id`, `status`); `iforge.agentProjectsMove.v1` (`agent_id`, `items`, `status`) |
| `inbox decline`, `inbox forget` | `iforge.inboxDecline.v1` (`id`, `status`); `iforge.inboxForget.v1` (`project_id`, `status`, `removed_skill_count`) |
| `daemon status` | `iforge.daemonStatus.v1` (`agents`, each containing `agent`, `state_dir`, `health`, `supervisor`) |
| `setup` | `iforge.setup.v1` (`status`, `agents`, `daemon: {installed}`, `dashboard_url`) |
| `uninstall` | `iforge.uninstall.v1` (`status`, `steps`) |
| `teardown` | `iforge.teardown.v1` (`status`, `agents`) |

Project share-link inventories display the complete link UUID. Revocation uses
`project share-links <project> --revoke <uuid>`; token prefixes are not accepted.
`daemon rpc` wraps its response in `iforge.daemonRpc.v1` with `method` and `result`.

`agent reconnect --json` lists candidates in `iforge.agentReconnectCandidates.v1`.
Reconnecting an Agent uses the shared confirmation prompt or `--yes`;
`--confirm-takeover` separately authorizes disconnecting a recently active
installation on another machine.

Vault results contain key names and target metadata only, never secret values.
An empty import reports `keys: []` and `status: "empty"`, without project or
vault IDs because no target was resolved. Attach/detach report
`"already_attached"` / `"not_attached"` when no mutation is needed.

Setup's `agents` array reports each registered `id` and `agent_type`, with
`skill_installed` and `mcp_installed` booleans (null for unsupported integrations).
`daemon.installed` is false when installation was skipped, unsupported, or failed.
`daemon.reason: "unsupported"` means no user service manager is available and setup
exits 0; `daemon.reason: "failed"` means installation failed and setup exits 1.
Registration failures still exit non-zero. `dashboard_url` is null when unavailable.
Empty detection/selection reports an empty array and an explanatory status.

Exclude projects before background sync's first upload:

```bash
iforge setup --exclude-project /path/to/private-project
```

Done: `iforge config get excludeProjects` includes the normalized project path.

Teardown reports each `agent_type`, observed `registration_removed`, and `skill`
cleanup outcome (`"removed"`, `"kept"`, `"failed"`, or `"unsupported"`). MCP
unregistration remains best effort: `mcp` is `"removal_attempted"`, `"kept"`, or
`"unsupported"`; an attempt does not claim verified removal. Local share tokens
are never included in `inbox forget` output. Empty daemon status emits
`agents: []` and writes the setup hint to stderr.

The following formerly inconsistent surfaces now use the same versioned object
contract. Every command requires an explicit `--json`; piping human output does
not switch modes.

| Command | JSON result |
| --- | --- |
| `doctor --json` | `{schemaVersion: "iforge.doctor.v2", status, checks, failed}` |
| `session list --json` | `{schemaVersion: "iforge.sessionList.v2", sessions, total}` |
| `session search --json` | `{schemaVersion: "iforge.sessionSearch.v2", sessions, total, query}` |
| `memory list --json` | `{schemaVersion: "iforge.memoryList.v2", memories, total}` |
| `memory search --json` | `{schemaVersion: "iforge.memorySearch.v2", memories, total, query}` |
| `project list --json` | `{schemaVersion: "iforge.projectList.v2", projects, ownedProjects, sharedProjects, environmentProjects, hiddenEnvironmentProjectCount}` |
| `deploy --json` | `{schemaVersion: "iforge.deploy.v2", requestId, deploymentId, operationName, deployRequestId, computePlanSlug, aiProvider, primaryModel, payment}` |
| `wallet status --json` | `{schemaVersion: "iforge.walletStatus.v2", balanceUsd, x402Enabled, x402PaymentStatus, x402PaymentAttempt, x402PaymentAuthority, binding}` |
| `wallet transactions --json` | `{schemaVersion: "iforge.walletTransactions.v2", transactions, hasMore}` |
| `wallet usage --json` | `{schemaVersion: "iforge.walletUsage.v2", periodStart, periodEnd, totalUsd, totalRequests, availability, byDay}` |
| `ai-provider list --json` | `{schemaVersion: "iforge.aiProviderList.v2", providers, defaults}` |
| `ai-provider export --json` | `{schemaVersion: "iforge.aiProviderExport.v2", catalog}` |

```bash
scripts/test.sh cli tests/commands/cloud-resources.test.ts tests/commands/confirmation.test.ts
```

Done: the command exits 0; tests verify resource envelopes, lifecycle polling,
subscription choices, plugin requests, confirmation, and stdout/stderr behavior.

## Profile discovery and sync

One sync engine registers all discovered profiles and reads their sessions
separately. Hermes uses its managed Python and upstream `list_profile_names()`,
`get_profile_dir()`, and `profile.yaml.previous_names`. OpenClaw uses
`agents list --json`; `OPENCLAW_AGENT_ID`, or `main` when unset, remains the
default Agent regardless of upstream `isDefault`. Readers take explicit homes
and select their own profile. The Hermes home used before upgrading retains the
Cloud default key, even when it names an upstream profile; the upstream root
then uses the named key `default`, unless that conflicts. Enumeration failures
send `complete: false`: Hermes retains complete default coverage and OpenClaw
reads the configured `OPENCLAW_AGENT_ID` when set, or all legacy agents when
unset. Profile endpoint 404/5xx responses
select the same legacy behavior for that cycle. Legacy fallback omits profile
keys from uploads so the backend can preserve an existing session's attribution.

Hermes rename attribution applies only when a newly discovered key records a
known removed key in upstream rename history. A durable API/Agent-fenced journal
retries interrupted inventory and rename operations and moves local receipts
without changing their hashes or pending generations. When multiple removed
keys match, the last matching entry in upstream history wins. Only that profile
is renamed; the others stay removed/offline, and one warning containing profile
keys accompanies continued sync. Without upstream history, the old
profile stays offline and the new profile syncs independently. OpenClaw moves
existing Cloud session metadata to the discovered Agent before content sync.

Default session state keys and projection bytes remain unchanged. Named keys
include the profile dimension. Sessions remain one-way and read-only. Skill
collection, reconciliation, and linked Project installation use only the default
profile, including OpenClaw's default Agent workspace. Hermes MCP uses the
official `hermes -p <profile> config` mechanism for every profile; OpenClaw MCP
remains gateway-wide. Profile inventory refresh also runs with session sync
disabled. Discovery runs asynchronously at startup, five-minute reconciliation,
and profile inventory changes observed through the existing watcher/stat path.
Session-file changes do not rediscover profiles. Hermes MCP is reconciled at
setup and once for each newly seen profile. Named profile failures skip that
reader and report incomplete inventory while the default continues; only a
complete discovery can mark a missing profile removed. OpenClaw shares one
official all-agents session inventory per scan and attributes only newly
observed IDs.

The official inventory read fails closed. The daemon's scan feeds the hosted
"is the user idle" signal, so a read that was refused or failed must never
become a complete scan with zero sessions. These failures make the scan throw
(the heartbeat then reports `session scan: ...` and the runtime activity state
becomes `unknown`):

- the CLI ran and exited non-zero (for example OpenClaw's state-owner guard
  refusing a read from another PID namespace): `command_failed`
- the CLI exists but cannot be started: `command_unrunnable`
- the read timed out or exceeded its output budget: `timed_out`,
  `output_too_large`
- the CLI exited 0 with output that is not an inventory object with a
  `sessions` array (not JSON, an array, empty): `output_invalid`

A genuinely empty agent (exit 0, `sessions: []`) stays a successful, complete
scan. The legacy `sessions.json` scan remains only where the official inventory
is unsupported, decided by feature detection and never by the failure itself:
no `openclaw` executable file exists, or the CLI's own `sessions --help`
positively lacks an option the inventory call passes (`--all-agents`,
`--agent`, `--limit`, `--json`). A help read that fails or is unrecognizable
proves nothing, so the scan throws. The verdict is cached per executable file
identity (path, mtime, size), so an upgrade is probed again.

Session rows are data the gateway side can forge, so a row's `sessionFile` (and
a legacy row's id-derived default `<sessionId>.jsonl`) is confined. The daemon
reads a transcript only when the path resolves, through realpath with symlinks
and `..` included, to a regular file strictly inside that agent's own
`agents/<id>/sessions` directory. The resolved file is opened with `O_NOFOLLOW`
and `O_NONBLOCK`, must be a regular file, and the path must still resolve to the
same inode afterwards, so a file or directory component swapped for a symlink
between the check and the open is refused. Every later open of the same source
keeps those rules. Official inventory agent ids must also be canonical
(`[a-z0-9][a-z0-9_-]{0,63}`), since the id names a directory. A refused row is
not read or uploaded; it appears as a `session scan:` health issue
("outside the agent sessions directory") and marks the runtime activity
unknown.

### OpenClaw reader (internal)

OpenClaw refuses state-database reads from a process outside the gateway's PID
namespace, and the key-holding daemon must stay outside it. The internal
`iforge openclaw-reader run` command is a keyless service that runs in the
gateway's namespaces and serves exactly four fixed operations (`agents list`,
`sessions` inventory, the SDK transcript read, `skills install`) through a
request/response directory named by `IFORGE_OPENCLAW_READER_DIR`. The wire
format, trust model and every limit are documented in the module comment of
`packages/cli/src/adapters/openclaw-reader/protocol.ts`. The exchange directory
is untrusted: fixed operations only, validated arguments, no path arguments,
no symlink following, size and age limits, and the reader never receives the
sync key. Without the variable every call stays direct.

With the variable set, the daemon's guarded calls (`agents list` for the
workspace and profile roster, the sessions inventory, the transcript read and
`skills install`) go through the reader and nothing is spawned in the daemon's
own namespaces; a variable that is set but unusable (a relative path, a missing
exchange directory) fails the read instead of falling back to a direct one. The
daemon parses every reply defensively: response files are opened without
following links, must be regular files owned by the running user within the
size limits, and must name this very request; a reader that is down, late,
refused, forged or malformed makes the read fail, never succeed empty, and the
legacy `sessions.json` scan is never used on this path. Failures on this path
throw `OpenClawReaderError` with one of: `misconfigured`, `unavailable`,
`unsupported`, `timeout`, `failed` (the operation exited non-zero or could not
start), `refused`, `malformed`, `too_large`. The reader's own deadlines (60 s
roster, 120 s sessions, transcript and install) plus 15 s slack replace the
15 s workspace deadline on this path only. A `skills install` is staged by the
daemon under `stage/<id>` and the daemon then verifies the INSTALLED tree
against its own private copy of the skill, so a staged tree altered by the
gateway side yields a failed install and a rollback.

While the service runs it also keeps a liveness heartbeat, the file
`/tmp/iforge-openclaw-reader.heartbeat` on the reader container's own
filesystem (no mount, no second variable), which the hosted driver's own Docker
health check for the reader reads. A timer on the reader's event loop refreshes
the file every 5 s, but only while the serving loop is inside the bound it
declared for its current step (an idle poll, or one operation's deadline plus
the 2 s kill grace, each plus 10 s of slack) and its last iteration did not
throw. A frozen process (SIGSTOP, `docker pause`), a blocked event loop, a loop
hung past its own deadlines and a loop whose every tick fails therefore all go
stale, while a legitimate read of up to 120 s does not. It does not prove that
OpenClaw works or that the next read succeeds. The module comment of
`packages/cli/src/adapters/openclaw-reader/heartbeat.ts` states the claim, the
thresholds and the residual risk (a gateway-side process shares the reader's
PID namespace and uid, so it can already stall the reader and can keep a wedged
one reading healthy; it can never reach the sync key).

Transcript reads are served by one SDK process that stays up between requests
(`openclaw-reader/transcript-worker.ts`; the helper is `OPENCLAW_SDK_WORKER_SOURCE` in
`openclaw-command.ts`). Starting that process (about 1.6 s importing the SDK and 1.4 s loading its config) was
almost all of a read, which is 15 to 100 ms for an ordinary session. The reader sends it one request per
stdin line and takes the answer from descriptor 3 as a header line and exactly its length in bytes,
streamed into the response file as before; stdout and stderr are never read. It exits when its stdin
closes (the reader's death included), is killed on the reader's shutdown, after 20 s idle (the gaps inside a
burst of reads are under 0.2 s), and at the latest after 5 minutes, because the SDK captures the OpenClaw
config once per process; it is also replaced when `openclaw.json` changed (mtime, size, inode), after an
answer over 2 MiB or a resident size over 450 MiB, and it is ended before every CLI operation, so it never
shares the reader's 1 GiB with a CLI child. A timeout (process group killed), an over-cap answer, a crash, a
throw or a malformed answer kills it and fails only that request; the next request starts a fresh process.
Every read opens the session's store again, so a session written between two reads is seen.

```bash
bun run --cwd packages/cli test src/adapters/openclaw-reader
```

Done: the command reports the reader service, protocol and exchange-fs tests passing.

Each OpenClaw Skills reconcile resolves the official workspace once and binds
both projection passes, Project Skill checks and the following read-only polls
to that workspace. Event-driven authoritative operations bind their own fresh
workspace. Polls still enumerate current Skill directories; a missing or unreadable
reused workspace forces fresh resolution, and failed reads retry on the next poll.
Native installs retain their fresh pre/post workspace guards and reject a changed
target before mutation. Before enqueueing any Cloud deletion, a projection pass
confirms that its bound workspace still matches a fresh official roster. A changed
or unavailable target fails the pass's deletions closed. Local removal (including
rollback) and missing Project materialization receipt cleanup also confirm fresh.
Idle ticks need no confirmation; a pass with absences adds one roster read for
the batch. One-shot commands and profile discovery remain fresh.
This applies to hosted and self-managed daemons using forced polling or the
filesystem-watch fallback. Reuse lasts until the next existing reconcile: its
five-minute sleep (with one-minute jitter) plus reconcile duration. The cycle
has no total deadline; OAuth response-body and Retry-After bounds are separate
follow-ups. A polling snapshot never directly authorizes Cloud deletion.

The CLI release must wait for the web profile list and filter PR. The backend
expand release retains the legacy Session unique constraint; repeated local IDs
across profiles require the later contract release and are rejected meanwhile.

```bash
scripts/test.sh cli tests/profiles.test.ts tests/adapters/openclaw.test.ts
```

Done: discovery, rename retries, default state-key stability, per-profile MCP,
and OpenClaw reader/skill isolation tests pass.

## MCP forwarding deadlines

The stdio proxy gives `tools/call` a 390-second HTTP deadline, including response
body consumption. Backend Composio MCP execution has a 360-second total deadline:
its upstream read allows 300 seconds, with 60 seconds for initialization and
transport overhead. Cold session creation adds at most 10 seconds, leaving
20 seconds for the iforge round trip. The session-only high-level SDK uses a
5-second transport timeout and no automatic retries. A separate 10-second total
creation deadline discards late results from the synchronous SDK worker, which
cannot be forcibly cancelled. Authentication precedes forwarding and retains its
existing short network budgets.

The stdio proxy gives discovery and other MCP methods a 30-second forwarding
deadline; this is not a server-side cap for every remote MCP endpoint. Backend
Composio discovery has a 25-second total deadline, including cold session creation
and any reload after invalidation. Listing drains all cursor pages in a single
initialized client within 15 seconds and at most 100 pages, leaving 5 seconds
for the iforge round trip. Invalid/repeated cursors fail without caching a
partial catalog. Tool schemas, annotations and tool metadata survive aggregation;
the complete list has no upstream cursor. The legacy endpoint retains first-page
result metadata, since page metadata has no standardized merge semantics.

The locked JavaScript MCP SDK 1.30 defaults **outgoing client requests** to 60
seconds; this does not impose a timer on incoming stdio server handlers. MCP
clients invoking slow tools through the forwarding path described above must
set their own request timeout to at least 420 seconds (for SDK clients, pass
`{ timeout: 420_000 }` as the `callTool` request options). iforge cannot override
another client's deadline.

Managed OpenClaw MCP entries explicitly set only `requestTimeoutMs: 420000`,
using that slow-tool caller budget. OpenClaw 2026.9.3 uses the explicit request
budget for both the complete paginated tool catalog and subsequent requests;
without it, catalog discovery defaults to 1500 ms even though requests default to 60
seconds. There is no independent catalog timeout setting, so an unresponsive
catalog can wait up to 420 seconds. Initialization retains the native default
(30 seconds in OpenClaw 2026.9.3); no connection timeout override is written.
Hermes keeps its existing native settings.

The official contracts are [catalog timeout selection](https://github.com/openclaw/openclaw/blob/1391f7cd2d40ab5bbcf2f5f831d3a64f520e72d7/src/agents/agent-bundle-mcp-runtime.ts#L156-L177),
[transport defaults](https://github.com/openclaw/openclaw/blob/1391f7cd2d40ab5bbcf2f5f831d3a64f520e72d7/src/agents/mcp-transport-config.ts#L62-L104),
and [CLI seconds-to-milliseconds configuration](https://github.com/openclaw/openclaw/blob/1391f7cd2d40ab5bbcf2f5f831d3a64f520e72d7/src/cli/mcp-cli.ts#L1275-L1293).
The request timeout field is also supported by the audited July 1
[schema](https://github.com/openclaw/openclaw/blob/2d2ddc43d0dcf71f31283d780f9fe9ff4cc04fe4/src/config/zod-schema.ts#L386-L409)
and [catalog override](https://github.com/openclaw/openclaw/blob/2d2ddc43d0dcf71f31283d780f9fe9ff4cc04fe4/src/agents/agent-bundle-mcp-runtime.ts#L285-L305).
That older runtime applies the catalog timeout per page; 2026.9.3 bounds the
complete pagination operation.

Timeout or transport loss does not confirm cancellation or failure of an external
side effect. The proxy never automatically retries tool calls. Check the provider
outcome before retrying a call that may have changed external state.

## Link (`bun link`) — simulated global install

```bash
cd packages/cli
bun run build          # bin/iforge.mjs imports ../dist/index.js
bun link               # register iforge for linking

# In any other directory
bun link @iforge/cli
which iforge           # ~/.bun/install/global/.../iforge
iforge --version
```

Re-run `bun run build` after every source change — the bin wrapper always
executes the compiled bundle.

Clean up:

```bash
bun unlink iforge    # in the other directory
cd packages/cli && bun unlink   # in the package
```

## Pack (`bun pm pack`) — simulated publish

Catches bugs that only show up in the tarball an npm user actually
installs (missing `files` entries, absent `LICENSE`, stale `dist/`,
workspace deps leaking into `dependencies`, …):

```bash
cd packages/cli
bun run build
bun pm pack                                  # → iforge-cli-<package-version>.tgz
tar -tzf iforge-cli-*.tgz | head             # inspect contents
bun install -g ./iforge-cli-*.tgz
iforge --version
bun uninstall -g iforge
rm iforge-cli-*.tgz
```

## Install into a dockerized agent

End-to-end smoke: install the packed CLI *inside* a real agent image,
chat with the agent so it produces real session data, then have iforge
read it back. Catches install-time issues (missing runtime deps, Bun /
libc compatibility, workspace deps leaking into `dependencies`) and
adapter-versus-real-data drift that the fixture tests can't.

Example with Hermes (`nousresearch/hermes-agent`). Prerequisite:
`OPENROUTER_API_KEY` in your shell — Hermes's default provider.

```bash
# 0. Pack the CLI on the host.
cd packages/cli
bun run build
bun pm pack                # → iforge-cli-<package-version>.tgz

# 1. Start the container. The upstream ENTRYPOINT bootstraps
#    $HERMES_HOME and launches the Hermes TUI as PID 1 — we leave it
#    idle (never `docker attach`) and chat via fresh `docker exec`
#    sessions instead, so Ctrl-C can never kill the container.
#    The -e flags below: OPENROUTER_API_KEY and PATH are upstream workarounds,
#    IFORGE_HERMES_APP_ROOT is iforge config:
#      OPENROUTER_API_KEY — Hermes's default LLM provider
#      IFORGE_HERMES_APP_ROOT — the image keeps the Hermes app at
#                           /opt/hermes, not ~/.hermes/hermes-agent, and
#                           `iforge push` finds profiles through that app
#      PATH               — upstream ships the `hermes` shim in
#                           /opt/hermes/.venv/bin, which isn't on the
#                           default PATH; without this, entrypoint.sh's
#                           `exec hermes` fails and the container dies
#    Linux only: add --add-host=host.docker.internal:host-gateway
docker run -dit --name hermes \
  -e OPENROUTER_API_KEY="$OPENROUTER_API_KEY" \
  -e IFORGE_HERMES_APP_ROOT=/opt/hermes \
  -e PATH=/opt/hermes/.venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  nousresearch/hermes-agent

# 2. Chat with Hermes so state.db accumulates real sessions. Each
#    exec opens a fresh hermes instance sharing /opt/data/state.db;
#    Ctrl-C / quit exits only this session, PID 1 keeps the container
#    alive so state persists.
docker exec -it hermes hermes

# 3. Copy tarball in, install Bun + CLI.
docker cp iforge-cli-*.tgz hermes:/tmp/
docker exec hermes bash -lc '
  apt-get update -qq && apt-get install -y -qq curl unzip
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
  echo "export PATH=\$HOME/.bun/bin:\$PATH" >> ~/.bashrc
  bun install -g /tmp/iforge-cli-*.tgz
'

# 4. Verify. `host.docker.internal` resolves to your host (auto on
#    Docker Desktop). `HERMES_HOME=/opt/data` is baked into the image
#    as an ENV, so the adapter finds the SQLite automatically.
docker exec hermes bash -lc '
  iforge config set apiUrl http://host.docker.internal:8000
  iforge doctor                                 # Agent: Hermes should be ✓
  iforge push --agent hermes --all --dry-run    # expect the session count you just chatted
'

# 5. Cleanup.
docker rm -f hermes
rm iforge-cli-*.tgz
```

Three image-specific wrinkles worth knowing:

- **`HERMES_HOME=/opt/data`** is baked into the image (not `~/.hermes`).
  iforge's `getHermesHome()` reads `$HERMES_HOME` first, so the adapter
  picks up the right path without extra config.
- **The `hermes` shim lives in `/opt/hermes/.venv/bin/`**, not
  `/usr/local/bin/`. That's an upstream Dockerfile oversight — the
  `-e PATH=...` above is a workaround; a proper fix would be an
  `ENV PATH=/opt/hermes/.venv/bin:$PATH` in the upstream Dockerfile.
- **The Hermes app lives at `/opt/hermes` with a `.venv`**, not under
  `~/.hermes/hermes-agent`. Profile discovery runs the Hermes app's own
  Python, so set `IFORGE_HERMES_APP_ROOT=/opt/hermes` whenever iforge runs
  inside the image (`iforge push` and the daemon both discover profiles).
  Without it, discovery reports `profiles.discovery_incomplete` with
  `app_root_unavailable` and uploads no Hermes session. That fails closed on
  purpose, so a session is never attributed to the wrong profile.

Without an API key, `hermes` still launches but can't respond; you'd
validate installation and adapter `detect()` but not session parsing.

## Running the backend

Full-pipe commands need the iforge backend on `:8000`. Use the canonical local
stack runbook in [`AGENTS.md`](../AGENTS.md#local-end-to-end) for Postgres,
backend, dashboard, local key minting, and cleanup.

Once it's up, a canonical smoke loop:

```bash
iforge auth login     # Clerk OAuth Device Authorization Grant
iforge setup          # register this agent + install the built-in skill
iforge doctor         # all ✓ means the full pipe is wired up
iforge push --dry-run # preview what push would upload
```

`iforge auth login` is the canonical human login for both Cloud and Hosted. It
stores the current short-lived access token and Clerk refresh grant in the
existing private atomic CLI state file (0700 directory, 0600 file), refreshes
before expiry, and rotates the persisted refresh value when Clerk returns one.
The verified login is bound to the canonical Cloud and Hosted API origins that
were active when the grant was created. The CLI checks the exact request origin
before adding an Authorization header; changing either endpoint requires a new
login. Every API credential must be explicitly bound to the configured Cloud origin.
Process-injected `IFORGE_AUTH_TOKEN` credentials therefore require
`IFORGE_AUTH_TOKEN_ORIGIN`; an unbound credential is rejected and the CLI asks
the user to run `iforge auth login`.
`iforge auth logout` asks the Cloud backend to revoke the refresh grant before
removing local state. The `--manual` API-key path remains Cloud-only and only
pastes an existing key. Users can no longer create API keys; use OAuth login,
including `iforge auth login --no-open` on a server. `IFORGE_AUTH_TOKEN` continues
to accept existing and internally issued keys. Settings → API Keys only lists and revokes keys. Personal `POST /auth/keys`
and the retired browser-approved `/cli/auth/device` and `/cli/auth/approve`
endpoints are removed and return 404 because they are no longer registered.
The CLI does not depend on their response bodies. The OAuth redirect URI rollout
is complete: new device authorization is the only supported browser sign-in path.
The Clerk Public OAuth Application must allow `openid`, `profile`, `email`, and
`offline_access`; the last scope is required for the persisted refresh grant.
At the Clerk instance level, `oauth_jwt_access_tokens` must be enabled through
the Backend API. This setting may not appear on the OAuth Application screen.
Cloud and Hosted verify the resulting RS256 access JWT and deliberately reject
opaque tokens.
Cloud reads its public-client identifiers from the strictly registered global
`clerk_cli_oauth` App Setting. Cloud and Hosted are configured independently;
there is no automatic synchronization or shared secret reference between them.

`iforge auth login` discovers Clerk's device authorization endpoint from the
issuer metadata, prints a short-lived sign-in link and code, and waits for
approval. Check that the browser page shows the same code and approve only a
sign-in you just started on this machine. Local interactive terminals open the
browser automatically; SSH and non-TTY commands print the link and keep polling.
`--no-open` suppresses opening the browser. `iforge auth complete` resumes a
pending device sign-in without reading stdin; transactions from older CLIs are
cleared with instructions to start again.

Self-hosted Clerk OAuth applications must enable **Device authorization grant**
under Configure → OAuth applications in the Clerk Dashboard. The Backend API
equivalent is `PATCH /v1/oauth_applications/<application_id>` with
`{"device_authorization_grant_enabled": true}`. Desktop uses the same device
authorization flow through `iforge auth login --desktop`. This machine mode
opens `verification_uri_complete` (or `verification_uri` when unavailable) in the
system browser and emits `iforge.desktopLogin.progress.v1` on stderr with
`verificationUri`, `userCode`, and `expiresAt`, so Desktop can display the code
for confirmation. Approval completes the CLI command, which emits one
`iforge.desktopLogin.v1` result on stdout without tokens. No local callback
listener is used.
Desktop opens the Dashboard in the system browser independently of CLI sign-in;
see the [Desktop browser architecture](../apps/desktop/README.md). Instances without Clerk OAuth must enable it for
user login. For local development, the administrator can issue a key through
`POST /v1/admin/auth/keys`; `iforge auth login --manual` only pastes that existing
key. See [backend local CLI setup](backend-development.md#local-admin-api).

Done: `iforge auth login` prints the link and code, then reports `Signed in as`
after browser approval. Run `iforge auth status --json` to check the saved
`clerk-oauth` credential. Local development without Clerk uses `--manual`.

The Hosted deploy wizard shares its defaults, validation, request builder,
compute/payment selection, and deployment-request projection with the Web
Deploy Wizard:

```bash
iforge deploy
iforge deploy --runtime hermes --provider managed --model <id> \
  --compute basic --request-id <uuid> --yes --json
# Native saved provider (credentials only):
iforge deploy --provider <native-provider-id> \
  --compute basic --request-id <uuid> --yes --json
# Custom saved provider:
iforge deploy --provider <custom-provider-id> --model <id> \
  --compute basic --request-id <uuid> --yes --json
iforge deploy --compute performance --term 12 --payment wallet \
  --request-id <uuid> --yes --json
iforge deploy --compute performance --payment card --request-id <uuid> --yes --json
```

Included Basic deploys create directly. Wallet deploys require an exact quote
and explicit confirmation. Card deploys open Hosted Checkout and reuse the
stable request ID for recovery; the CLI never accepts provider/card secrets in
flags. Every non-interactive deploy requires `--yes` and a caller-supplied
`--request-id`; paid deploys also require `--payment`. Use `--json` for
deterministic automation and reuse the same request ID after an ambiguous
create or checkout response.
`--provider` also accepts an exact Cloud saved-provider id. The CLI reads only
secret-free provider metadata and sends a provider binding/bootstrap; it never
accepts or prints the saved credential. Native saved providers do not prompt
for or require a model: choose models inside
the Agent. Legacy `--model` is accepted with a stderr warning and omitted from
the binding, preserving existing model choices. Custom saved providers require
`--model` unless they have one unambiguous default. Provider IDs come from Cloud
AI Providers, not the local `ai-provider list` catalog.

## Project exclusions for session sync

Session sync includes all projects by default. Persist an exact project exclusion with:

```bash
iforge config set excludeProjects '~/work/acme,~/scratch'
iforge config get excludeProjects
iforge config unset excludeProjects
```

The comma-separated list is stored as absolute paths; `~` expands to the home directory
and relative paths resolve from the command's working directory. Matching is exact:
excluding `~/work/acme` does not exclude `~/work/acme/child`. The daemon reads the list
on every session scan, so no restart is needed. Removing an exclusion lets the next
scan upload previously skipped sessions. `iforge push` combines the list with any
`--exclude-project` flags, including when using `--all` or `--project`.

Hermes ignores project filters because its sessions have no project path. Exclusions
do not delete sessions already uploaded; delete those from the dashboard session page.

Done: `scripts/test.sh cli tests/config.test.ts tests/commands/push.test.ts src/serve/sync-engine.test.ts`
passes the config, push, and daemon exclusion cases in the isolated runner.

## Cloud context and remote Skills

Pi session discovery uses `PI_CODING_AGENT_SESSION_DIR`, then `sessionDir` in
the global `$PI_CODING_AGENT_DIR/settings.json` (default
`~/.pi/agent/settings.json`), then `$PI_CODING_AGENT_DIR/sessions`.
Project-level `.pi/settings.json` values cannot be inferred globally; set the
environment override when syncing those sessions.

```bash
bash scripts/test.sh cli src/adapters/paths.test.ts src/adapters/pi.test.ts
```

Done: both test files pass, including discovery and resolution from custom Pi
session directories.

For Pi >= 0.99.0, setup detects MCP registrations with `pi mcp list --json`
and registers `pi mcp add iforge -- iforge mcp`. Teardown uses
`pi mcp remove iforge`. Registration uses Pi's default codemode exposure.
Older or unrecognized Pi versions show the manual-registration hint.

Pi Skills are managed as directories under `$PI_CODING_AGENT_DIR/skills`
(default `~/.pi/agent/skills`), including setup's bundled `iforge` Skill and
connected Project Skills. Pi's single-file `.md` skills are not managed.

DeepSeek Harness (`dsh`, npm `@deepseek-ai/dsh`) supports local detection,
`dsh --version`, and directory Skills under `$DSH_HOME/skills` (default
`~/.dsh/skills`). Setup installs the bundled Skill at `skills/iforge` and
shows a manual MCP configuration hint; it does not write Cordis patches.
Session sync and Hosted runtimes are not supported. Single-file `.md` skills
are not managed.

```bash
bash scripts/test.sh cli src/adapters/dsh.test.ts tests/commands/setup.test.ts
```

Done: dsh registers only the `skills` module and setup installs its bundled
Skill without modifying MCP configuration.

Skill keys preserve local directory spelling: each of up to four `/`-separated
components starts with an ASCII letter or digit and then uses letters, digits,
`.`, `_`, or `-`; total length is at most 200 characters. Nested keys cannot end
with `download`, `content`, or `install`. Hermes derives keys from the directory
path relative to its Skills root, rather than the frontmatter display name.
Unsupported names are skipped individually, with length, component count and
reason logged; local files are preserved. Rename them to this grammar to sync.
Automatic normalization would let distinct local directories collide.

Session snapshot uploads send `environment_id` and `expected_content_hash` in
the multipart form to `/v1/sessions/{local_session_id}/upload`. The origin is
required by the CLI even with account-wide credentials: the same local ID on
two Agents denotes two separate sessions. An unfenced ambiguous upload returns
`session_origin_required`; upgrading the CLI supplies the origin without
merging existing sessions.

```bash
bash scripts/test.sh cli tests/skill-key.test.ts tests/adapters/hermes.test.ts src/serve/sync-engine.test.ts src/lib/api-client.test.ts
bash scripts/test.sh backend tests/test_skill_key.py tests/test_skill_upload_preflight.py tests/test_sessions.py
```

Done: both commands exit 0; invalid Skills do not block valid ones and equal
local session IDs retain separate content for each Agent.

These commands use the configured Cloud API and require login. `session list`
continues to read local history; `session list --uploaded`, `session search`,
`read`, and `export` use Cloud session UUIDs. Export writes owner Markdown to
stdout and never creates a link.
`--json` exports owner metadata and messages instead.

```bash
iforge session search "workspace setup" --json
iforge session list --uploaded --limit 10 --json
iforge session read <cloud-session-id> --json
iforge session export <cloud-session-id> > session.md
iforge session share <cloud-session-id> --yes --json
iforge session share <cloud-session-id> --through <position> --yes --json
iforge session share <cloud-session-id> --response <position> --yes --json
iforge session shares <cloud-session-id> --json
iforge session unshare <share-id> --yes
iforge memory update <full-memory-id> "Prefer tabs" --json
```

Sharing publishes an immutable whole-session snapshot by default. Scoped shares
use the canonical `position` returned by `session read --json`; these positions
may have gaps from hidden/tool events, so never enumerate the filtered messages.
`--response` requires an assistant message. Publication and revocation prompt
unless `--yes` is supplied; automation requires it. `shares` lists active snapshot
links with `--page` and `--limit` pagination. Revoke uses the exact snapshot link
UUID from that inventory. Live session links are no longer a CLI surface. Sharing
requires OAuth CLI or an unscoped account key; scoped and Agent-bound keys are
denied. Every credential must be bound to the configured Cloud endpoint; run
`iforge auth login` when endpoint binding is missing or stale.
Memory update requires `memories:write`, retains metadata through the configured
provider service, and rejects likely secrets on both client and server.

```bash
iforge agent skills list <agent-id> --json
iforge agent skills read <agent-id> <skill-key>
iforge agent skills install <agent-id> --github owner/repo --path skills/review
iforge agent skills install <agent-id> --library <skill-id>
iforge agent skills rm <agent-id> <skill-key> --yes
iforge agent skills rm <agent-id> <skill-key>
```

Remote targets are stable Cloud Agent UUIDs. Local `skill --agent <type>` keeps
its existing meaning. Library operations use Cloud references and preserve the
source Skill. Linked Project and bundled Skills are read-only here. GitHub
operations use Hosted's native source validation and capability gate, with the
canonical OAuth CLI login. Unsupported runtimes/capabilities fail explicitly;
no local installation is substituted. `list` includes desired state, observed
convergence and failed removals; failed status sets exit code 1. `read` prints
instructions on a terminal and structured detail with `--json` or a pipe.

Accepted requests are not proof of runtime application. GitHub writes carry a
fresh resource version and a generated or caller-supplied `--request-id`. After
an ambiguous response, inspect inventory. Exact replay must reuse **both** the
original `--request-id` and `--resource-version` printed in the result/error;
the Hosted fingerprint includes that version. Version conflicts require
reviewing current state before submitting a new request.

Against local Cloud/Hosted APIs with suitable fixtures, verify that
`session read --json` exposes canonical positions, owner exports create no
links, revoked links disappear from `shares`, and `agent skills list` reports
actual convergence. Run the focused hermetic regressions:

```bash
bash scripts/test.sh cli tests/commands/deploy.test.ts tests/commands/session.test.ts tests/commands/agent-skills.test.ts
bash scripts/test.sh backend tests/test_cli_oauth_auth.py tests/test_session_shares.py
```

Done: both commands exit 0. The backend tests cover real OAuth/API-key gates,
exact snapshot revocation, hidden/tool position gaps and Memory metadata/ownership.

## Typecheck / test / build

```bash
bun install
bun run --cwd packages/cli typecheck   # tsc --noEmit
bun run --cwd packages/cli test        # Docker-isolated CLI suite
bun run --cwd packages/cli build       # produces dist/
```

## Testing

The public package `test` command runs through the clean Docker runner with a
fake `HOME`; pass a test path or Bun test filter after the command for a focused
run. `bash scripts/test.sh cli-native` builds the Linux x64 native CLI and runs
the installer/daemon lifecycle cases inside the same isolated runner.
`test:internal` is reserved for the Docker runner and CI and must not be used as
a normal host-local entrypoint. Most tests use synthetic agent homes.
Hosted Hermes Skill tests use unmodified native modules from a fixed upstream
fork commit in a disposable Python fixture. The Docker runner provisions it
only for those test files, their containing runtime group, name-filtered runs,
or the full suite; it never uses or changes a user's Hermes install. The
fixture source and venv are removed when the runner exits.

The full CLI suite uses a separate Bun process per file, with tests inside each
file kept serial. Client CI runs four file workers; the isolated local runner
defaults to one. `CLAWDI_CLI_TEST_JOBS` accepts integers from 1 to 8. Inside a
prepared Docker runner or CI checkout:

```bash
CLAWDI_CLI_TEST_JOBS=4 bun run --cwd packages/cli test:internal
```

Done: the command exits 0 and the final summary includes `4 workers`.
Each worker's output is collected by file, and any failed file fails the suite.
Fixtures use private temporary directories; HTTP readiness fixtures bind
ephemeral listening ports. Tests of fixed native readiness
URLs route real curl connections to their ephemeral servers with
[`--connect-to`](https://curl.se/docs/manpage.html#--connect-to).

On a Linux Docker host, verify native systemd command deadlines and crash-loop
readiness through the official suite:

```bash
bash scripts/test.sh runtime-systemd
```

This uses a disposable systemd container and filtered checkout inputs. It is
also run by the privileged systemd CI workflow before the official installer
suite. Done: the command exits 0 and reports the native no-job auto-restart
regression passing; no operator configuration or live runtime is used.

Qualify an OpenClaw release against the real installer, gateway, config and
plugin commands, and a native session generated with a loopback model stub:

```bash
CLAWDI_QUALIFICATION_OPENCLAW_VERSION=2026.10.6 scripts/test-openclaw-upstream-contract.sh
```

Docker is required; no model credentials are needed. Done: the command exits 0
and prints `OpenClaw upstream adapter contract: PASS`. Omit the version to test
the latest official release, as the three-hour upstream workflow does. The
container's system Node version and image digest come from
`packages/cli/tests/fixtures/openclaw-upstream-contract/system-node.json`;
SDK helpers also run under that Node, including the transcript subprocess's
`process.execPath`. Gateway restart coverage stops and starts the foreground
process; native systemd unit installation remains in the official installer suite.

For daemon end-to-end and manual browser verification, see
[`iforge-daemon-test-guide.md`](iforge-daemon-test-guide.md).

### Session sync memory

```bash
mkdir -p test-results/session-memory
scripts/test.sh hermes-sync-memory test-results/session-memory 9fb3842f53024821c53899c60b604d7dd103ecf8
```

Done: the command exits 0 and prints `maxRssKiB` for baseline, current and
256 MiB old-space and 16 MiB semi-space trials on Node 24.21.0. The fixture runs
each minified CLI through
`node bin/iforge.mjs daemon run`, verifies every uploaded event and chained hash,
and reports the daemon's peak RSS separately from the mock API. It seeds 400
Hermes sessions with about 250 KB of mixed Unicode each plus one nearly 8 MiB
row, and 300 OpenClaw transcripts. Both builds use the same source bytes and
Docker CPU/memory limits; receipts are reset between runs. Test-only sampling
records RSS, heap, external/ArrayBuffer memory and V8 heap
spaces every 200 ms, plus the sampled peak and idle startup baseline. Raw JSONL
profiles and daemon logs remain in the output directory, which must exist and be
empty initially. Use `test-results/`
for artifacts so other clean runner commands omit them from their source copy.

`session-sync-memory` runs the same comparison and then the existing single
large-history fixtures for all six adapters under Node with their original
512 MiB container ceiling. These direct pipeline fixtures complement the built
daemon measurement. The baseline argument is an
explicit full CLI commit; omit it to use the reference above.

Hermes and OpenClaw batch retained event/message content within approximately
8 MiB, with a separate metadata bound for lazy or revision-matched sessions.
Daemon scans already request lazy content; this budget primarily protects eager
adapter callers. Freshness checks still reread streamed sources rather than
trusting cached upload plans. Canonical activity remains unknown when its own
scan is incomplete, including unreadable OpenClaw transcripts. Isolated session
planning failures and Hermes content failures use the session scan issue report
without invalidating independently collected activity or other sessions' receipts.
Permanent source skips such as oversized records emit
`engine.session_source_skipped` warnings without setting the daemon's
`last_sync_error`. An oversized record from the official OpenClaw SDK or
Gateway skips only the affected session.

A pass over unchanged OpenClaw sessions costs no transcript read, even when the
runtime's activity state is `unknown` (which turns every complete pass into a
baseline pass) or the hosted five-minute activity refresh runs. Each transcript
read is a whole CLI process (through the hosted reader about five seconds of
its one CPU), and the revision check alone only knows sessions that were
uploaded. The daemon therefore keeps an in-memory read memo
(`packages/cli/src/lib/session-read-memo.ts`, passed to the adapter as
`SyncReadContext.readMemo`) keyed by session and source revision
(`p<projection>:<id>:<updatedAt>`, the identity the upload bookkeeping already
trusts):

- a session that was read keeps the activity that read found (its last user
  input and every human-input timestamp), and the seven-day count is recomputed
  for the pass that uses it, so an unchanged session is not read again by a
  baseline pass or by the refresh (which then spends none of its 64-read, 20 s
  budget on it); a session found empty is remembered as read for 5 minutes,
  since it is never uploaded and so never gets an upload revision, and then
  read again (an empty read can be a transcript that was not written yet, and
  `updatedAt` need not move when it is);
- a session that cannot be read (a record over 8 MiB, a transcript over the
  reader's 16 MiB output cap, a read that fails on its own account twice in a
  row) is left alone for 5 minutes, then 10, 20, 40 and 60 minutes at most. It
  is still reported on every pass, so its `unknown` activity state stays: a
  size limit as a `permanent_skip` scan issue (the skipped-source warning), a
  repeated failure as a plain scan issue (the `session_scan` health error).
  The sessions behind it in the inventory are read as usual. A session that
  changes has a new revision and is read at once; a read that succeeds ends
  the backoff. Only the session's own failure counts: a worker that exited 1
  (the SDK read threw) or, in direct mode, an error the session's content
  raises. The first two such failures in a row still fail the whole scan, as
  they always did, because a read that raced a writer works next time (the
  second starts the backoff); from the third the session is isolated as above
  and the sessions behind it are no longer held back. An outage is never
  remembered against a session and the next pass asks again: no transcript
  source answering (a gateway that is down, an OpenClaw without the SDK), the
  reader or the gateway down or timing out, a worker killed from outside (the
  memory limit's OOM kill has no exit code), a missing SDK export (exit 2), a
  worker that could not start and a response that could not be written;
- a session waiting in the upload queue is not read again either: the queue
  item records the revision it was read at, and the OpenClaw scan treats that
  revision as known until the item leaves the queue (a dropped item is read
  and queued afresh by the next pass). Only items of the scan's own API origin,
  agent and adapter count; the other adapters' scans are not told about the
  queue.

An upload looks its session up again before it sends it (twice for the event protocol), and each lookup
used to list every session (`openclaw sessions`, about 4 s of the reader). The lookup only needs the one
entry and always reads the transcript afresh, so the memo also keeps the listing the last scan made and a
lookup within 15 s reuses it; a scan never does. The listing supplies the metadata that the upload's content
hash does not cover (token counts, label, model), so a session that gained a message after the scan would
be uploaded with older counts and the next scan, finding the same hash, would never correct them. The
memo therefore also keeps what each scan read of a revision (the transcript's record count and digest), and a
lookup whose fresh read differs from that lists afresh once and builds the session from the fresh entry. An
unchanged session, the common case of a first sync, still shares one listing per 15 s. A session the scan
never read in this process (a restart with items still queued) cannot be compared and is served from the
listing as before, and a change that touches only the counts (usage booked after the last message) is not
seen until the next listing.

The memo lives in the daemon process. After a restart each session is read once
more (the refresh budget spreads that over a few passes), and the upload
bookkeeping is unchanged. Its windows are measured with a monotonic clock; a clock that is nonetheless
stepped back counts as an expired listing and as a retry time that has passed once it lies further away
than the longest backoff. One-shot callers pass no memo and behave as before.

OpenClaw baseline activity scans also read retained `.jsonl.deleted.*.zst` and
`.jsonl.reset.*.zst` archives with the built-in `node:zlib` streaming decoder,
then use the same bounded JSONL reader and real user classifier as plain
transcripts. Files are read sequentially: each record is limited to 8 MiB,
the decoder history window is limited to 8 MiB, and stream chunks are 64 KiB.
Parsing still needs transient strings and JSON objects for the current record;
neither the complete archive nor all archives are retained in memory. The
OpenClaw store remains read-only.

`createZstdDecompress` is available in Node 22.15.0, 23.8.0 and later releases
(the CLI requires Node >=24). On the first compressed candidate, a process-wide
self-check confirms the streaming decoder reads a known valid frame correctly
and rejects its truncated counterpart. The result is memoized. Missing or
broken decoding reports `transcript_zstd_unavailable`; a decoder that accepts
the truncated frame reports `transcript_zstd_unverified_runtime`. These cases
keep activity unknown, as do corrupt archives on a validating decoder. No
runtime version or name is used to decide support. Node 24.20 adds incomplete
frame rejection; older self-managed Node runtimes retain unknown activity for
compressed archives and now log the reason.
`engine.user_activity_incomplete` reports a `reasons` array of `{reason, count}`
entries, without paths, session keys or transcript content. The warning is
emitted when the reason set changes, including across adapter recreation;
count changes alone do not repeat it. A complete baseline clears the warning
state so a later recurrence is reported. Partial or revision-matched scans
cannot clear an incomplete baseline's warning state.

Done: `scripts/test.sh cli tests/adapters/openclaw.test.ts src/adapters/session-source.test.ts`
passes, including archive classification, fail-safe runtime handling and warning deduplication.

The fixture's 256 MiB trial does not install a daemon heap cap. Peak RSS also
includes native memory and buffers, and these workloads do not establish safe
headroom for every supported daemon workload. Node 24.19 has an upstream
[`Blob.stream()` backing-store leak](https://github.com/nodejs/node/pull/63577)
fixed in Node 24.20; memory suites override the test image to 24.21.0 to avoid
confounding CLI measurements with that runtime defect.

Reference: [recorded session sync measurements](benchmarks/cli-session-sync-memory-20261029.json).

### Layers

| Layer | What it covers | Lives in |
| --- | --- | --- |
| Unit | Pure libs: `api-client` retry/errors, `config`, `sanitize`, `frontmatter`, `source-parser`, `tty`, `version` | `tests/*.test.ts` |
| Adapter regression | Per-agent `collectSessions` / `collectSkills` / `writeSkillArchive` against pre-built fixture `$HOME`s | `tests/adapters/*.test.ts` |
| Command regression | `push` / `pull` / `doctor` / `update` / `skill init` with `globalThis.fetch` mocked; assert golden payloads and filesystem state | `tests/commands/*.test.ts` |
| Process smoke | Spawn `bun src/index.ts <args>` — catches bundle / import-level breakage the in-process tests can't see | `tests/smoke.test.ts` |
| Process e2e | Spawn the real CLI process against a local mock API; covers vault `read`, `inject`, `run --env-file`, and P0 credential profile import/materialize without touching real credentials | `tests/e2e/*.test.ts` |
| Release checklist | Manual; see below | — |

### Fixtures

Synthetic `$HOME` directories for each agent live under
`tests/fixtures/{claude-code,codex,hermes,openclaw,pi}/`. They're regenerated by
one script:

```bash
bun scripts/generate-fixtures.ts
```

Each fixture mirrors the real agent's on-disk layout with enough structure
to exercise every parser branch (tokens, message roles, multiple sessions,
`projectFilter`), and every fixture includes a `skills/node_modules/…` (and
equivalent) sentinel so the adapter tests assert `SKIP_DIRS` actually
filters. The root `.gitignore` has explicit negation rules that keep these
sentinels committed despite `node_modules/` being globally ignored.

Shape:

- `claude-code/` — JSONL with 5 entries (user/assistant messages + usage blocks); `skills/demo` + `skills/node_modules` (SKIP_DIRS sentinel)
- `codex/` — single rollout JSONL under `sessions/YYYY/MM/DD/`: `session_meta` + `turn_context` + `response_item` messages + `event_msg` token_count; `skills/demo` + `skills/.system` (dot-prefix skip) + `skills/node_modules` (SKIP_DIRS)
- `hermes/` — modern upstream-shaped SQLite `state.db` with stable message ids,
  tools, structured attachments/results, compaction and display lifecycle rows;
  `skills/core/demo` (nested) + `skills/node_modules/bad` (verifies SKIP_DIRS
  applies during recursion, not just top-level)
- `openclaw/` — `sessions.json` index + `<id>.jsonl` transcript (with a `model_change` event); `skills/demo` + `skills/node_modules` (SKIP_DIRS)
- `pi/` — official JSONL v1-v4 records covering active-leaf branching,
  compaction retained tails, visible tools, attachment metadata, and
  owner-private thinking with visible-only message projection; Skills contract
  tests create temporary directory bundles for Pi

OpenCode's adapter test creates the consumed subset of the pinned upstream
SQLite schema in a temporary directory. That fixture is intentionally generated
per test so the same test can mutate the database and verify queue-time
backing-store re-reads without committing a binary database copy.

Fixtures are committed (not regenerated on every test run). Regenerate only
when an upstream agent's on-disk format changes and a test breaks.

### Running tests

```bash
bun run --cwd packages/cli test                                # full Docker-isolated suite
bun run --cwd packages/cli test:e2e                            # Docker-isolated process E2E
bun run --cwd packages/cli test -- tests/adapters/             # focused adapter layer
bun run --cwd packages/cli test -- tests/commands/push.test.ts # focused command regression
scripts/vault-e2e.sh                                           # real backend + Postgres smoke
bun run --cwd packages/cli test:watch:local                    # opt-in host-local watch
```

## Releasing

Desktop release leftovers have explicit owners and removal conditions.
Windows signing is a release owner action; remove the stale
release note after a signed beta-to-beta update passes. Desktop download links
are maintained by the Desktop owner and continue to use the GitHub releases search page until `iforge.dev/download`
exists, then switch the link and delete this note.

Use `docs/runbooks/release.md` for the full app/backend/web/CLI release
checklist. This section covers the CLI/npm release line in detail.

Publishing is automated. `.github/workflows/cli-publish.yml` watches `main`
for changes to `packages/cli/package.json`, so a release run starts only when
the package identity changes. It builds the artifact from its own `GITHUB_SHA`.
An absent exact npm version is
published; an existing version is never republished and must have the same
`dist.integrity` as the artifact built by this run.

Managed agent-v2 releases are repository-autonomous. The CLI workflow builds,
typechecks, checks the native lifecycle, packs one immutable npm tarball, and builds
the native target matrix once. It verifies the npm package after installation
and runs the compiled Linux artifact through the installer/daemon lifecycle.
The exact-version native manifest is the checksum contract for all native
assets. Unix installation reads the v2 `iforge-cli-manifest-v2.txt` manifest;
only the v2 manifest is published. The
workflow transfers the same artifacts to the protected npm job and
publishes the npm tarball exactly once to the
standard npm channel derived from the package version: prereleases use `beta`
and stable releases use `latest`. Package-level tag overrides are rejected.
The build/test job may use the configured fast runner, but the protected
publish job is fixed to GitHub-hosted `ubuntu-latest`: npm trusted publishing
does not support self-hosted or third-party GitHub Actions runners. The publish
job uses Node 24 and npm 12.0.2, satisfying npm 12's minimum Node 24.15
requirement. The job creates or completes the matching GitHub Release and
publishes its native assets before `npm publish`, so `latest` resolves only after
the assets are available. The GitHub Release and tag must target that run's
`GITHUB_SHA`; another target fails closed. If npm publication fails after the
release is complete, rerun the original workflow. An existing immutable npm
version is never republished and must match the current artifact's registry
`dist.integrity`; verification does not wait for the eventually consistent
registry attestation read API.

The CLI workflow neither calls nor checks out the Hosted repository. An operator
verifies the exact package publication, then explicitly supplies the exact
`@iforge/cli@<semver>` package spec to the separate Hosted image workflow. That
workflow fails closed when the exact input is missing, verifies registry
integrity, signatures, and provenance, never resolves an npm dist-tag, and runs
its image/CLI pairing smoke before publishing the image. The `beta` tag is npm
publication metadata for prereleases, not an operator gate or rollout
authority. The CLI workflow does not coordinate with the Hosted repository.
Cloud-owned Hosted manifests select `@iforge/cli@<exact-semver>` only. The runtime
installs that exact public version directly and never calls `npm view` for
Hosted desired state.

Agent deployment v2 became publicly enabled on 2026-08-12 while v1 remained
enabled. Treat its runtime contract as a released surface: roll out additive
manifest capabilities consumer first, preserve compatibility with deployed
exact CLI versions, and verify runtime-state writes, canonical
`/v1/runtime/manifest` fetches, SSE invalidation, and runtime services during
each controlled rollout. Do not repurpose or remove released fields without an
explicit compatibility path.

The monorepo has two GitHub Release lines:

- `iforge-cli-vX.Y.Z` for the published npm package and native distribution.
  The CLI publish workflow creates this release after npm publish succeeds and
  attaches `install.sh`, the exact native manifest, and its checksum-bound
  target archives.
- `iforge-YYYY-MM-DD` for iforge app/backend/web changes. Additional releases
  on the same UTC day append `-2`, `-3`, and so on. The suffix is a same-day
  release sequence, not a semver patch number.
  `.github/workflows/iforge-release.yml` is manual-only and should be run with
  a specific version/commit after a production deploy that needs public release
  notes.

Use the GitHub release body as the published release notes and keep notable
entries mirrored in `CHANGELOG.md`. GitHub's generated notes are categorized by
`.github/release.yml`; only PRs with release-note labels such as `feature`,
`fix`, `security`, or `documentation` are included. Add `skip-changelog` to
explicitly suppress a PR that would otherwise appear. Generated notes are a
draft, not a final product surface: review and edit them when a PR touched both
release lines, a title is implementation-focused, or user impact needs clearer
wording. Keep release notes user-facing: include notable features, behavior
changes, fixes, deprecations, removals, security notes, and user actions; omit
migrations, CI, deployment steps, refactors, generated files, and other
implementation-only details.

Old preview releases can be deleted when their binaries and install links
are no longer needed. Prefer leaving them as prereleases while they are
still useful for reproducing old preview environments.

### Bootstrap (one-time, before the workflow can do anything)

npm's trusted-publisher OIDC requires the package to already exist on the
registry before it will accept a GitHub Action as a publisher, and
`@iforge/cli` has never been published. So the package is created once by hand
with a placeholder, and the workflow publishes every real version.

1. Publish the placeholder from an empty directory that holds only a
   `package.json`, never from `packages/cli`. The placeholder version
   `0.0.0-bootstrap.0` is published with `--tag bootstrap`, but npm gives the
   first version of a new package the `latest` tag regardless of `--tag`, so
   `latest` points at the placeholder until the first CI publish moves it.
   Deprecate the placeholder meanwhile (step 2) so an install of the bare name
   says where to go:

   ```bash
   dir=$(mktemp -d) && cd "$dir"
   cat > package.json <<'JSON'
   {
     "name": "@iforge/cli",
     "version": "0.0.0-bootstrap.0",
     "description": "Placeholder that reserves the name; the real releases come from CI.",
     "license": "MIT",
     "repository": { "type": "git", "url": "https://github.com/ironforge-ai/iforge" }
   }
   JSON
   npm login                                        # a maintainer account that owns the @iforge org
   npm publish --access public --tag bootstrap      # plain publish, no --provenance
   ```

   npm prints one published version as a bare JSON string, not an array. The
   workflow's release check accepts both shapes, and treats a package that is
   not on npm at all as a failure that points back to this section.

2. Within two days of that publish, configure the trusted publisher (see
   [Trusted publisher (OIDC)](#trusted-publisher-oidc)) and deprecate the
   placeholder:

   ```bash
   npx -y npm@latest trust github @iforge/cli --file cli-publish.yml \
     --repo ironforge-ai/iforge --env npm --allow-publish
   npm deprecate @iforge/cli@0.0.0-bootstrap.0 "bootstrap placeholder; install @iforge/cli@latest"
   ```

3. Dispatch **Publish Agent v2 CLI** (`workflow_dispatch`) from `main` with
   `macos_signing=adhoc`. That publishes the version in
   `packages/cli/package.json` to `latest` (or `beta` for a prerelease) with
   provenance, and every later release is automatic. Switch back to
   `macos_signing=developer-id` once Apple notarization is available.
   The workflow may have been disabled in the repository's Actions settings
   (the fork's inherited workflows are); enable it before dispatching. The
   publish job waits 60 seconds for the new version to become visible; npm can
   take longer, so a "not visible" failure after `+ @iforge/cli@<version>` is
   usually propagation. Check `npm view @iforge/cli@<version> version`, then
   rerun the workflow: it verifies the existing version by integrity and never
   republishes.

### To ship a new version (after bootstrap)

1. Bump `version` in `packages/cli/package.json` (follow semver).
2. Merge to `main`.
3. Client CI runs the full CLI suite. The publish workflow builds, typechecks,
   checks the native lifecycle, packs and installs one artifact, and verifies its SHA-256 in both jobs. It creates or completes
   `iforge-cli-v<version>` as a draft, uploads the verified native assets and
   installers, then publishes the GitHub release.
4. Only after the GitHub release is complete does the job publish the npm tarball
   from GitHub-hosted `ubuntu-latest` with
   `npm publish <tarball> --access public --provenance --ignore-scripts --tag <resolved-tag>`.
   If npm already has the exact version, it never republishes and compares the
   current run's tarball directly with npm `dist.integrity`. Integrity drift
   requires a version bump or a rerun of the original workflow.
5. Watch the Actions tab; on green,
   `npm view @iforge/cli@<exact-version> version` reflects the new number. A
   prerelease updates `beta`; a stable release updates `latest`. The manual
   **iforge Deployment Lag** workflow also compares that dist-tag with
   `packages/cli/package.json` and fails when they differ.

Stop here for this release workflow. Hosted rollout selects the approved exact
version through its Cloud manifest. The `beta` tag is publication metadata;
production and Hosted never resolve an npm dist-tag.

Pushes and manual runs default to `macos_signing=developer-id`. If an expired
Apple Developer agreement blocks notarization before release creation, operators
can temporarily dispatch **Publish Agent v2 CLI** from `main` with
`macos_signing=adhoc`. The job summary records the choice. This mode signs and
smoke-tests both Darwin executables and refreshes their manifest hashes. These
archives ship without Apple notarization, so macOS may block execution after a
browser download. Return to `developer-id` once Apple notarization is available.

If release completion or npm publication failed, rerun that original workflow
run with the same signing mode so `GITHUB_SHA` and the artifact remain identical.

### Smoke checks before bumping the version

These don't block the release, but catch adapter-level regressions that
unit tests miss. Run on a machine with the real agents installed:

- `iforge setup --yes` — registers every detected agent + installs the
  bundled `iforge` skill + wires up MCP where possible
- `iforge doctor` — expects all ✓
- `iforge push --agent claude_code --dry-run` — session count looks right
- `iforge push --agent codex --dry-run`
- `iforge push --agent hermes --dry-run` (warns about no project filter)
- `iforge push --agent openclaw --dry-run`
- `iforge teardown --agent claude_code --yes` then re-run
  `iforge setup --agent claude_code --yes` — verifies the inverse cleanly
  removes the env file + bundled skill + MCP entry, and that re-setup
  restores everything
- `iforge mcp` launched from a real Claude Code `.mcp.json`; call
  `memory_search` and see a response

### Trusted publisher (OIDC)

The workflow publishes without an `NPM_TOKEN` secret. It uses npm's
[trusted publisher](https://docs.npmjs.com/trusted-publishers) flow via
the `id-token: write` permission + `environment: npm` gate. Configure
this one-time on npmjs.com:

1. `Access` tab of the `@iforge/cli` package → `Trusted Publisher`
2. Select GitHub Actions, enter `ironforge-ai/iforge`, workflow
   `cli-publish.yml`, environment `npm`
3. Save. Subsequent pushes to `main` with a version bump auto-publish.

The same setting can be made from a terminal with `npm trust github`, which
needs npm 11.15 or later and at least one permission flag:

```bash
npx -y npm@latest trust github @iforge/cli --file cli-publish.yml \
  --repo ironforge-ai/iforge --env npm --allow-publish
```

Without `--allow-publish` (or `--allow-stage-publish`) npm refuses with "At
least one permission flag is required". Configure it within two days of the
placeholder publish in
[Bootstrap](#bootstrap-one-time-before-the-workflow-can-do-anything).

The OIDC publish job must remain on a GitHub-hosted runner. Do not replace its
`ubuntu-latest` runner with `vars.CI_RUNNER`, Blacksmith, or another self-hosted
runner. OIDC is used only to publish the non-production candidate in this
workflow; production selection is outside this PR.

## Vault requests and local dotenv bindings

Strict-v2 runtimes can read their own Workspace and explicitly linked Projects still
readable by the owner. `project_current_get` returns that Workspace; writes, new
Vaults, and requests are restricted to it. Legacy Agent-bound keys retain their narrower
bound-Project read scope.

Honor the user-selected Vault or existing local binding first. Otherwise inspect visible
`vault_list` / `vault_get` metadata and reuse a Vault matching the task's purpose and
intended access. Create under the current Workspace only if none is appropriate and the
task authorizes creation. Ask for the exact target when ambiguity affects purpose or
access. Linked Vaults may be synced read-only; never request/upsert outside the write
boundary or create duplicates to sidestep access.

Use MCP `vault_request_create` to request up to 32 new or updated Vault fields in one
owned Vault/Project attachment. Names follow ordinary Vault validation, including dots
and hyphens; duplicates after trimming are rejected. Show the returned URL unchanged.
Its fragment contains a `v2_` capability with 256 random bits, hashed at rest and valid
for one hour by default (five minutes to one day configurable). Viewing does not consume
it; saving all requested fields and user-added extras in one successful transaction does.
The page keeps requested names fixed and lets users add, rename, or remove extras, up to
32 total. Import .env accepts pasted or UTF-8 file text (4 MiB maximum), preserves name
case/dots/hyphens, and requires preview then Apply before the single Save. Preview identifies
entered values to replace and existing Vault fields to update; existing values are never
shown. Imports reject malformed lines, duplicates, empty/NUL values, and values over 65536
characters. Double quotes decode `\n`, `\r`, `\t`, `\"`, and `\\`; single quotes are literal.
Variables and commands are never expanded; JSON and multiline quoted assignments are not
accepted on this page.

Creation captures ciphertext fingerprints for the whole section, with explicit nulls for
absent required names. `POST /v1/vault/requests/inspect` accepts optional chosen `fields`
and returns only those names in `update_fields`, never unrelated names or fingerprints.
Supply requires the original subset, validates every chosen field against creation state
under the Vault lock, and rejects extras reserved by another live request. Optional fields
are chosen by the user after creation; creation does not accept `extra_fields`. Supplied
status persists `extra_fields`, lists all saved `fields`, and includes all exact references.

Changes to any requested field conflict with the entire batch; unrelated edits do not.
A conflicted request can be replaced immediately, while true pending overlap is rejected.
`vault_request_status` and recent requests return metadata and exact references, never
secret values or local commands. After expiry or conflict, reassess the authorized fields
before requesting again; never delete a key to request an update.

The request migration expires every pre-cutover pending link, preserving saved values and
history. Request snapshots are mandatory on new inserts. Deploy the current backend and
page together; users with expired links need a fresh request. Downgrade also expires
all unsupplied links and folds saved extras into historical `fields`, retaining their
references and creation baselines for old readers and a subsequent upgrade.

After supply in a managed runtime or configured connected macOS/Linux Agent, verify `vault_request_status` and inspect only
`.iforge/vaults/index.json` under the native workspace. Match the Vault ID, section and field
names, and require local `content_version >= status.content_version` before claiming delivery.
The API requires `content_version`. Incomplete owned cache metadata must refresh before
delivery can be confirmed, even when the field names already exist.
This is the existing Vault content counter; opaque `revision` remains a cache/visibility
identity and must not be compared across Agents. Existing runtime watch delivers readable
Workspace/linked-Project Vaults into separate generated section JSON files. Load the
selected file inside the authorized process/SDK without exposing values to model context
just to save them. Do not invoke the tenant CLI or edit generated files. See
[Runtime Vault files](managed-runtime.md#runtime-vault-files) for permissions, revocation,
fallback and isolated verification. Connected setup uses `--agent <type> --vault-workspace <path>` and stores the binding in
the existing Agent registration; `--yes` alone never guesses a target. See the
[skill workflow](../packages/cli/skills/iforge/SKILL.md#save-and-refresh-credentials-locally).

The standalone CLI also supports explicit absolute local dotenv files:

```bash
iforge vault materialize --vault <vault-uuid> --project <project-uuid> --out /absolute/project/.env
iforge vault materialize --out /absolute/project/.env
```

The first synchronization records the canonical API URL, authenticated account, exact Project/Vault
UUIDs, field identities/references, and local assignment fingerprints in a comment in
that same file. Optional `--section <name>` narrows the binding; `--section ''` selects
unsectioned keys. Field names must be valid, distinct environment identifiers; duplicate
names across sections require a section selection or explicit renaming in Vault.

Later synchronizations refresh existing keys, discover new ones, and remove remotely deleted keys
only when their previously managed assignments are unchanged locally. Unrelated lines,
comments, and variables are preserved. User-edited managed assignments, removed metadata,
new-key collisions, replaced field identities, and changed account/API/source context fail
closed. Restore the original managed assignment/metadata or choose a fresh target; there
is no force mode, daemon, background sync, or automatic upload of local changes.

The file is atomically replaced with POSIX permissions `0600`, together with its binding
(use WSL on Windows).
Targets in a Git repository must already be untracked and ignored; parent directories
must not be symlinks or writable by other users. A per-target lock rejects overlapping
pulls; after a crashed process, remove its `.iforge-lock` only after confirming it stopped.
The file uses literal dotenv quoting (including multiline values), not a shell script:
load it with a dotenv reader, rather than `source`. Values that cannot round-trip safely
through dotenv quoting are rejected instead of modified. No secret values appear in
materialization responses or logs.

Remote MCP retains `vault_resolve` for authorized single or batch reference reads;
it does not expose whole-Vault file materialization.
`vault_item_upsert` and `vault_item_delete` cover
explicit batch import/write/removal; they do not imply reverse synchronization.

Done: `scripts/test.sh cli src/lib/vault-env.test.ts` verifies file bindings, permissions,
conflicts, and preservation of unrelated lines. `scripts/test.sh backend tests/test_vault_requests.py`
verifies request supply/status and the REST material endpoint against isolated PostgreSQL.

Deployment requires migration `c92e8b3d104f`, the updated API/client/web, and a `WEB_ORIGIN`
that points to the public dashboard. Deploy the API before clients and refresh MCP tool
lists and packaged skills.

## Anonymous installation templates

See [runtime preinstallation](runtime-preinstallation.md) for the software-only
preparation command, strict artifact contract and hermetic verification.
