# iforge Setup

You're connecting this machine to iforge, the home for the user's AI agents. When you're done,
their agents are registered, iforge's skill and MCP tools are installed, and their session
history appears in their iforge dashboard.

## How to run this

Do every step yourself in your shell. Don't hand commands to the user to copy. The only thing
the user does is approve the sign-in in their browser. Don't ask any other questions. If a step
fails, say what failed, then continue with the next step.

## Install the CLI

If `iforge --version` already works, run `iforge update --yes` and go to **Sign in**.

On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/ironforge-ai/iforge/main/install.sh | sh
```

It installs to `~/.local/bin` and adds that directory to the user's shell profile. If `iforge`
still isn't found in your current shell, run `export PATH="$HOME/.local/bin:$PATH"`.

On Windows, in CI, or if Node.js 24 or newer is already the user's toolchain, install with npm:

```bash
npm install -g @iforge/cli@latest
```

Don't use `sudo`. Then check:

```bash
iforge --version
```

## Sign in

```bash
iforge auth status --json
```

If `authenticated` is `true`, go to the next step. Otherwise run:

```bash
iforge auth login
```

It prints a sign-in link and a short code, then waits. Show the user exactly that link and code,
and ask them to open the link, check that the page shows the same code, and approve. Only relay
the link and code that your own command printed. Never invent a sign-in URL or code. The command
finishes on its own after they approve. Don't ask them to tell you when they're done.

Give the command a timeout of at least 10 minutes, or run it in the background. If your tool
stops it early, run `iforge auth complete` to keep waiting for the same sign-in. If it says the
code expired or was denied, run `iforge auth login` again. When the command finishes, run
`iforge auth status --json` to confirm.

If sign-in says this server doesn't allow device sign-in, stop and tell the user. Their
administrator has to enable it, or they can sign in with `iforge auth login --manual` and an API
key in their own terminal.

## Set up this machine

```bash
iforge setup
```

This registers every AI agent it finds on this machine, including Claude Code, Codex, Hermes,
OpenClaw, Pi, OpenCode, and DeepSeek Harness (`dsh`). It installs the iforge skill and MCP tools
into each agent that supports them, and starts background sync.
Don't install the iforge skill separately.

If the user already asked to exclude projects, pass them before the first upload:
`iforge setup --exclude-project <path>[,<path>]`. The flag is repeatable.

If the output includes a "Run manually" MCP command for the agent you are running in, run that
command yourself. Ignore manual MCP commands for other agents.

If a background service isn't supported (for example, there's no systemd user manager in a
container), setup exits 0 with a reason; registration still worked. If service installation
fails, setup exits 1 with the error. In either case, tell the user that sync runs only when
they run `iforge push`. Don't start `iforge daemon run` in your shell; it never exits.

## Upload existing history

```bash
iforge push --modules sessions --all-agents --all --json
```

Read `totals.sessions` from the JSON result (`clawdi.push.v1`). For the summary,
N = `new + updated + unchanged`; report `failed` and any `errors` too.

## Check

```bash
iforge doctor
```

All checks should pass. Agents that aren't installed on this machine show as skipped.

## Tell the user

Send one short message based on what `iforge setup` printed and the push totals. Report any
failures; only say background sync is on if setup installed it:

> iforge is set up. I registered {agents}, installed iforge's skill and tools, and turned on
> background sync, so your session history and skills upload to your iforge account
> automatically. {N} sessions are already there: {dashboard link from setup}
>
> To skip a project: `iforge config set excludeProjects <path>`.
> To exclude projects before the first upload: `iforge setup --exclude-project <path>[,<path>]`.
> To stop background sync: `iforge daemon uninstall`. You can delete uploaded sessions in the
> dashboard. To remove local iforge services, integrations, sign-in, and state: `iforge uninstall`.
> Your account data stays.

## Optional: back up authored skills

If the user has their own skills under `~/.claude/skills/`, `~/.codex/skills/`, or similar:

```bash
iforge push --modules skills --all-agents
```

## Troubleshooting

**Push reports 0 sessions but the user has history.** Reset the local cache and push again:

```bash
rm -f ~/.iforge/sessions-lock.json
iforge push --modules sessions --all-agents --all --json
```

**An older CLI doesn't know a command in this guide.** Run `iforge update --yes`, then retry.
