# iforge CLI

This package publishes the `iforge` command-line interface. The CLI registers
local AI agents, syncs sessions and skills, manages memory and vault workflows,
installs the MCP server, and controls the background sync daemon.

For product usage, start with the
[Connected Agent quickstart](https://github.com/ironforge-ai/iforge#quickstart).
For Cloud context and remote Skill commands, testing, and contributor workflows,
read [`docs/cli-development.md`](../../docs/cli-development.md). For a full local
backend + dashboard + CLI stack, use the canonical runbook in
[`AGENTS.md`](../../AGENTS.md#local-end-to-end).

## Quickstart

Install from npm (Node.js 24+) or with the native installer:

```bash
npm install -g @iforge/cli
# or
curl -fsSL https://raw.githubusercontent.com/ironforge-ai/iforge/main/install.sh | sh
```

To build from source instead, from a checkout of the repository with Bun installed:

```bash
bun install
bun run packages/cli/src/index.ts --help
```

Once the CLI is on your PATH:

```bash
iforge auth login
iforge setup
iforge doctor
```

Native installs update from checksum-verified exact GitHub Release assets
(the route recorded in
[`config/distribution-state.txt`](../../config/distribution-state.txt)) and
npm/Bun installs from exact npm versions. Hosted version transactions are
separate and never invoke native self-update.

To update from a non-interactive shell:

```bash
iforge update --yes
```

Without `--yes`, non-interactive runs only check for updates and return JSON
with `installed: false` plus an installation hint on stderr when an upgrade is
available. `--check` always checks without installing, even with `--yes`.
Use `--yes --json` for a JSON installation result. Registry or native manifest
download failures exit 1; an unreachable registry returns a
`registry_unreachable` error instead of reporting that the CLI is up to date.

## Development

From the repository root:

```bash
bun install
bun run packages/cli/src/index.ts --help
bun run --cwd packages/cli typecheck
bun run --cwd packages/cli test
bun run --cwd packages/cli build
```

The package manager is Bun; do not use `pdm` for CLI dependencies or tests.

## Uninstall

Run `iforge uninstall` to remove local services, agent integrations, sign-in, and
state. Add `--remove-cli` to remove a native CLI; npm and Homebrew packages stay.
Desktop offers **Uninstall iforge…** in its app/Help menu and tray. Account data stays.
See [Uninstall](../../docs/uninstall.md) for details and scripted cleanup.
