import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { setup } from "../../src/commands/setup";
import { getStoredConfig, setConfigKey } from "../../src/lib/config";
import { resolveCurrentCliInvocation } from "../../src/lib/current-cli-invocation";
import { stateRootFor } from "../../src/lib/state-root";
import {
	managedSkillReservationState,
	releaseManagedSkill,
} from "../../src/runtime/managed-skill-reservation";
// Unit names and the launchd label are DERIVED from the installer that WRITES them (P33-11),
// so a future identity move edits one place rather than every fixture that names a unit.
import {
	unitFileName as daemonUnitFileName,
	LAUNCHD_DAEMON_LABEL,
	SYSTEMD_DAEMON_UNIT_BASENAME,
} from "../../src/serve/installer";
import {
	type AgentHomeOverrideSnapshot,
	jsonResponse,
	mockFetch,
	restoreAgentHomeOverrides,
	snapshotAndClearAgentHomeOverrides,
} from "./helpers";

const tmpRoot = mkdtempSync(join(tmpdir(), "clawdi-setup-test-"));
const HERMES_CONFIG_CLI_MOCK = resolve(
	import.meta.dir,
	"../../src/test-support/hermes-config-cli-mock.ts",
);
const HERMES_TEST_MCP_TOKEN_REF = `\${HERMES_TEST_MCP_TOKEN}`;
const ENV_KEYS = [
	"CI",
	"HOME",
	"PATH",
	"CLAWDI_HOME",
	"CLAWDI_API_URL",
	"CLAWDI_AUTH_TOKEN",
	"CLAWDI_ENVIRONMENT_ID",
	"CLAWDI_STATE_DIR",
	"CLAWDI_SERVICE_STATE_DIR",
	"CLAWDI_RUNTIME_MODE",
	"CLAWDI_SERVE_MODE",
	"CLAWDI_SERVE_DEBUG",
	"HERMES_TEST_MCP_TOKEN",
	"PI_CODING_AGENT_DIR",
	"XDG_DATA_HOME",
] as const;

let envSnapshot: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
let agentHomeSnapshot: AgentHomeOverrideSnapshot = {};
let restoreFetch: (() => void) | null = null;
let restoreConsole: (() => void) | null = null;
let originalArgv1: string | undefined;
let home = "";
let consoleOutput: string[] = [];
let consoleErrors: string[] = [];

afterAll(() => {
	rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
	home = mkdtempSync(join(tmpRoot, "case-"));
	envSnapshot = {};
	for (const key of ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) envSnapshot[key] = value;
		delete process.env[key];
	}
	agentHomeSnapshot = snapshotAndClearAgentHomeOverrides();

	process.env.CI = "1";
	process.env.HOME = home;
	process.env.CLAWDI_API_URL = "https://api.test";

	originalArgv1 = process.argv[1];
	const fakeEntry = join(home, "clawdi-bin");
	writeExecutable(fakeEntry, "#!/bin/sh\nexit 0\n");
	process.argv[1] = fakeEntry;

	const stubDir = join(home, "bin");
	mkdirSync(stubDir, { recursive: true });
	writeExecutable(join(stubDir, "codex"), "#!/bin/sh\nexit 0\n");
	writeExecutable(
		join(stubDir, "hermes"),
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(HERMES_CONFIG_CLI_MOCK)} "$@"\n`,
	);
	writeExecutable(
		join(stubDir, "openclaw"),
		'#!/bin/sh\nif [ "$*" = "agents list --json" ]; then printf \'[{"id":"main","workspace":"%s/.openclaw/agents/main"}]\\n\' "$HOME"; exit 0; fi\nprintf "%s\\n" "$@" > "$HOME/openclaw-mcp-args"\nexit 0\n',
	);
	writeExecutable(join(stubDir, "systemctl"), "#!/bin/sh\nexit 0\n");
	writeExecutable(join(stubDir, "launchctl"), "#!/bin/sh\nexit 0\n");
	writeExecutable(join(stubDir, "loginctl"), "#!/bin/sh\nprintf 'yes\\n'\n");
	process.env.PATH = `${stubDir}:${envSnapshot.PATH ?? ""}`;

	seedAuth();
	const originalLog = console.log;
	const originalError = console.error;
	consoleOutput = [];
	consoleErrors = [];
	console.log = (...args: unknown[]) => {
		consoleOutput.push(args.map(String).join(" "));
	};
	console.error = (...args: unknown[]) => {
		consoleErrors.push(args.map(String).join(" "));
	};
	const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
		consoleErrors.push(String(chunk));
		return true;
	});
	restoreConsole = () => {
		stderr.mockRestore();
		console.log = originalLog;
		console.error = originalError;
	};
	process.exitCode = 0;
});

afterEach(() => {
	restoreFetch?.();
	restoreFetch = null;
	restoreConsole?.();
	restoreConsole = null;
	process.argv[1] = originalArgv1 ?? "";
	process.exitCode = 0;

	for (const key of ENV_KEYS) delete process.env[key];
	for (const [key, value] of Object.entries(envSnapshot)) {
		if (value !== undefined) process.env[key as (typeof ENV_KEYS)[number]] = value;
	}
	restoreAgentHomeOverrides(agentHomeSnapshot);
	rmSync(home, { recursive: true, force: true });
});

describe("setup notice", () => {
	it("lists registered agents, opt-out commands, and the dashboard returned by the API", async () => {
		installEnvironmentMock("env-notice", "https://dashboard.example.test/sessions");
		mkdirSync(join(home, ".claude", "projects"), { recursive: true });
		mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
		writeExecutable(join(home, "bin", "claude"), "#!/bin/sh\nprintf '1.0.0\\n'\n");
		writeExecutable(join(home, "bin", "codex"), "#!/bin/sh\nprintf '1.0.0\\n'\n");

		await setup({ yes: true, daemon: false });

		const output = consoleOutput.join("\n");
		expect(output).toContain("iforge is on for this machine:\n  • Agents: Claude Code, Codex");
		expect(output).toContain("  • Skill and MCP tools installed for supported agents");
		expect(output).toContain("To opt out later:\n");
		expect(output).toContain("  • Stop all background sync:   iforge daemon uninstall");
		expect(output).toContain(
			"  • Skip a project:   iforge config set excludeProjects <path>[,<path>]",
		);
		expect(output).toContain("iforge setup --exclude-project <path>[,<path>]");
		expect(output).toContain("Open your dashboard: https://dashboard.example.test/sessions");
		expect(output.match(/iforge is on for this machine:/g)).toHaveLength(1);
		expect(output).not.toContain("Detecting installed agents...");
		const diagnostics = consoleErrors.join("\n");
		expect(diagnostics).toContain("Detecting installed agents...");
		expect(diagnostics).not.toContain("iforge is on for this machine:");
		expect(diagnostics).not.toContain("Could not");
	});

	it.each(["codex", "hermes"])(
		"omits the integration success line when MCP registration fails for %s",
		async (agent) => {
			installEnvironmentMock("env-notice");
			writeExecutable(join(home, "bin", agent), "#!/bin/sh\nexit 1\n");

			await setup({ agent, yes: true, daemon: false });

			const output = consoleOutput.join("\n");
			expect(output).toContain("iforge is on for this machine:");
			expect(consoleErrors.join("\n")).toMatch(/Could not (auto-register|register) MCP server/);
			expect(output).not.toMatch(/Could not (auto-register|register) MCP server/);
			expect(consoleErrors.join("\n")).toContain("iforge skill installed");
			expect(output).not.toContain("Skill and MCP tools installed for supported agents");
			expect(consoleErrors.join("\n")).not.toContain("iforge is on for this machine:");
		},
	);

	it("reports integration success when Codex registration uses the config fallback", async () => {
		installEnvironmentMock("env-notice");
		mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
		writeExecutable(join(home, "bin", "codex"), "#!/bin/sh\nexit 1\n");

		await setup({ agent: "codex", yes: true, daemon: false });

		const output = consoleOutput.join("\n");
		expect(output).toContain("MCP server registered in Codex (config.toml)");
		expect(output).toContain("Skill and MCP tools installed for supported agents");
		expect(consoleErrors.join("\n")).not.toContain("Could not");
	});

	it.each(["claude", "codex"])(
		"reports integration success when the other registered agent succeeds despite %s failing",
		async (failedAgent) => {
			installEnvironmentMock("env-notice");
			mkdirSync(join(home, ".claude", "projects"), { recursive: true });
			mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
			if (failedAgent === "codex") mkdirSync(join(home, ".codex", "config.toml"));
			for (const agent of ["claude", "codex"]) {
				writeExecutable(
					join(home, "bin", agent),
					agent === failedAgent ? "#!/bin/sh\nexit 1\n" : "#!/bin/sh\nprintf '1.0.0\\n'\n",
				);
			}

			await setup({ yes: true, daemon: false });

			const output = consoleOutput.join("\n");
			expect(output).toContain("iforge is on for this machine:\n  • Agents: Claude Code, Codex");
			expect(consoleErrors.join("\n")).toContain("Could not auto-register MCP server");
			expect(output).not.toContain("Could not auto-register MCP server");
			expect(output).toContain("Skill and MCP tools installed for supported agents");
		},
	);

	it.each([null, undefined])("omits the dashboard link when the API returns %s", async (url) => {
		installEnvironmentMock("env-notice", url);

		await setup({ agent: "codex", yes: true, daemon: false });

		const output = consoleOutput.join("\n");
		expect(output).toContain("iforge is on for this machine:\n  • Agents: Codex");
		expect(output).not.toContain("Open your dashboard:");
	});

	it("reports background sync as off when daemon installation fails", async () => {
		installEnvironmentMock("env-notice");
		writeFileSync(join(home, process.platform === "darwin" ? "Library" : ".config"), "blocked");

		await setup({ agent: "codex", yes: true });

		expect(process.exitCode).toBe(1);
		const output = consoleOutput.join("\n");
		expect(consoleErrors.join("\n")).toContain("Could not install daemon:");
		expect(output).not.toContain("Could not install daemon:");
		expect(output).toContain("Background sync: off. Run `iforge push` to upload manually.");
	});
});

describe("setup daemon install", () => {
	it.each([false, true])(
		"persists exclusions before service activation (explicit agent=%s)",
		async (explicit) => {
			installEnvironmentMock("env-exclusions");
			mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
			const paths = [" /private/project/ ", "C:\\private\\project,, /another/project/"];
			setConfigKey("excludeProjects", paths.join(","));
			const expected = getStoredConfig().excludeProjects;
			setConfigKey("excludeProjects", "/previous");
			// Capture what the supervisor sees at the moment it starts the daemon.
			for (const command of ["systemctl", "launchctl"]) {
				writeExecutable(
					join(home, "bin", command),
					`#!/bin/sh
case "$*" in
  *"enable --now"*|"bootstrap "*) cp "$HOME/.iforge/config.json" "$HOME/config-at-start.json" ;;
esac
exit 0
`,
				);
			}

			await setup({ ...(explicit ? { agent: "codex" } : {}), yes: true, excludeProject: paths });

			expect(process.exitCode).toBe(0);
			expect(
				JSON.parse(readFileSync(join(home, "config-at-start.json"), "utf8")).excludeProjects,
			).toEqual(expected);
			expect(getStoredConfig().excludeProjects).toEqual(expected);
		},
	);

	it.each(["missing", "no-manager"])(
		"succeeds when the background supervisor is unsupported: %s",
		async (kind) => {
			installEnvironmentMock("env-unsupported");
			const command = process.platform === "darwin" ? "launchctl" : "systemctl";
			if (kind === "missing") {
				rmSync(join(home, "bin", command));
				process.env.PATH = join(home, "bin");
			} else {
				writeExecutable(join(home, "bin", command), "#!/bin/sh\nexit 1\n");
			}

			await setup({ agent: "codex", yes: true, json: true });

			expect(process.exitCode).toBe(0);
			expect(daemonUnitExists("daemon")).toBe(false);
			expect(JSON.parse(consoleOutput.join("\n"))).toMatchObject({
				status: "completed",
				daemon: { installed: false, reason: "unsupported" },
			});
			const diagnostics = consoleErrors.join("\n");
			expect(diagnostics).toContain("Background service not supported here:");
			expect(diagnostics).toContain("sync runs when you run `iforge push`");
			expect(diagnostics).not.toContain("Could not install daemon:");
		},
	);
	it.each(["default", "override"])(
		"registers dsh Skills and preserves Cordis patches at the %s home",
		async (source) => {
			const { captured } = installEnvironmentMock("env-dsh");
			const dshHome = source === "default" ? join(home, ".dsh") : join(home, "custom-dsh");
			if (source === "override") process.env.DSH_HOME = dshHome;
			mkdirSync(join(dshHome, "profiles", "headless"), { recursive: true });
			const patch = "plugins:\n  custom: !!js fixture-expression\n";
			const patchPaths = [
				join(dshHome, "cordis.patch.yml"),
				join(dshHome, "profiles", "headless", "cordis.patch.yml"),
			];
			for (const path of patchPaths) writeFileSync(path, patch);
			writeExecutable(
				join(home, "bin", "dsh"),
				'#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/dsh-args"\n[ "$*" = "--version" ] || exit 99\nprintf "0.2.0-rc.2\\n"\n',
			);

			await setup({ agent: "dsh", yes: true, daemon: false });

			const registration = captured.find(
				(req) => req.method === "POST" && req.path === "/v1/agents",
			);
			expect(registration?.body).toMatchObject({
				agent_type: "dsh",
				agent_version: "0.2.0-rc.2",
				adapter_modules: ["skills"],
			});
			expect(
				JSON.parse(readFileSync(join(stateRootFor(home), "environments", "dsh.json"), "utf8")),
			).toMatchObject({ id: "env-dsh", agentType: "dsh" });
			const target = join(dshHome, "skills", "iforge");
			expect(existsSync(join(target, "SKILL.md"))).toBe(true);
			expect(managedSkillReservationState(target, "iforge")).toBe("reserved");
			for (const path of patchPaths) expect(readFileSync(path, "utf8")).toBe(patch);
			expect(readFileSync(join(home, "dsh-args"), "utf8").trim()).toBe("--version");
			expect(consoleErrors.join("\n")).toContain("configure iforge MCP manually");
			expect(consoleOutput.join("\n")).not.toContain(
				"Skill and MCP tools installed for supported agents",
			);
		},
	);

	it("registers MCP when the idempotency probe fails", async () => {
		installEnvironmentMock("env-codex-probe");
		writeExecutable(
			join(home, "bin", "codex"),
			'#!/bin/sh\nif [ "$*" = "mcp get iforge --json" ]; then exit 9; fi\ncase "$*" in "mcp add iforge -- "*) printf "%s\\n" "$*" > "$HOME/codex-mcp-register" ;; esac\nexit 0\n',
		);

		await setup({ agent: "codex", yes: true, daemon: false });

		const registration = readFileSync(join(home, "codex-mcp-register"), "utf-8").trim();
		expect(registration).toMatch(/^mcp add iforge -- \/.+ mcp$/);
		expect(consoleErrors.join("\n")).not.toContain("Could not");
	});

	it("finishes setup after a hung MCP registration with a manual hint", async () => {
		installEnvironmentMock("env-codex-timeout");
		writeExecutable(
			join(home, "bin", "codex"),
			`#!/bin/sh
case "$*" in
  'mcp add iforge -- '*) exec '${process.execPath}' -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' ;;
esac
exit 0
`,
		);

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(consoleErrors.join("\n")).toContain("MCP registration in Codex timed out.");
		expect(consoleErrors.join("\n")).toMatch(/Run manually: codex mcp add iforge -- \/.+ mcp/);
		expect(consoleOutput.join("\n")).not.toContain("Run manually:");
		expect(consoleOutput.join("\n")).toContain("iforge is on for this machine:");
		expect(consoleOutput.join("\n")).not.toContain(
			"Skill and MCP tools installed for supported agents",
		);
		expect(
			JSON.parse(readFileSync(join(home, ".iforge", "environments", "codex.json"), "utf8")),
		).toMatchObject({ id: "env-codex-timeout" });
		expect(process.exitCode).toBe(0);
	}, 20_000);

	it("keeps a manual MCP hint for Pi before 0.99.0", async () => {
		const { captured } = installEnvironmentMock("env-pi");
		process.env.PI_CODING_AGENT_DIR = join(home, "pi-agent");
		writeExecutable(join(home, "bin", "pi"), "#!/bin/sh\nprintf '0.98.0\\n'\n");

		await setup({ agent: "pi", yes: true, daemon: false });

		const registration = captured.find((req) => req.method === "POST" && req.path === "/v1/agents");
		expect(registration?.body).toMatchObject({
			agent_type: "pi",
			adapter_modules: ["sessions", "skills"],
		});
		const target = join(home, "pi-agent", "skills", "iforge");
		expect(existsSync(join(target, "SKILL.md"))).toBe(true);
		expect(managedSkillReservationState(target, "iforge")).toBe("reserved");
		expect(existsSync(join(home, "pi-agent", "mcp.json"))).toBe(false);
		expect(consoleErrors.join("\n")).toMatch(/Run manually: pi mcp add iforge -- \/.+ mcp/);
		expect(consoleOutput.join("\n")).not.toContain("Run manually:");
		expect(consoleOutput.join("\n")).not.toContain(
			"Skill and MCP tools installed for supported agents",
		);
	});

	it("registers OpenCode as sessions-only without installing Skill or MCP state", async () => {
		const { captured } = installEnvironmentMock("env-opencode");
		process.env.XDG_DATA_HOME = join(home, "xdg-data");

		await setup({ agent: "opencode", yes: true, daemon: false });

		const registration = captured.find((req) => req.method === "POST" && req.path === "/v1/agents");
		expect(registration?.body).toMatchObject({
			agent_type: "opencode",
			adapter_modules: ["sessions"],
		});
		const openCodeHome = join(home, "xdg-data", "opencode");
		expect(existsSync(join(openCodeHome, "skills"))).toBe(false);
		expect(existsSync(join(openCodeHome, "mcp.json"))).toBe(false);
		expect(consoleOutput.join("\n")).not.toContain(
			"Skill and MCP tools installed for supported agents",
		);
	});

	it("defaults to installing one daemon unit for all registered agents", async () => {
		seedRegisteredAgent("claude_code", "env-claude");
		seedDaemonUnit("claude_code");
		const { captured } = installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true });

		expect(
			captured.some(
				(req) =>
					req.method === "POST" &&
					req.path === "/v1/agents" &&
					(req.body as { agent_type?: string } | undefined)?.agent_type === "codex",
			),
		).toBe(true);
		expectDaemonRunSingleton();
		expect(daemonUnitExists("claude_code")).toBe(true);
		expect(daemonUnitExists("codex")).toBe(false);
		expect(consoleOutput.join("\n")).toContain(
			"Background sync: session history and skills upload to your account automatically",
		);
	});

	it("binds the explicitly selected official OpenClaw workspace", async () => {
		installEnvironmentMock("env-openclaw");
		const workspace = join(home, ".openclaw", "agents", "main");
		mkdirSync(workspace, { recursive: true });
		await setup({ agent: "openclaw", yes: true, daemon: false, vaultNativeAgent: "main" });
		const registration = JSON.parse(
			readFileSync(join(stateRootFor(home), "environments", "openclaw.json"), "utf8"),
		);
		expect(registration.vaultWorkspace).toMatchObject({ path: workspace, nativeAgentId: "main" });
	});

	it("only binds a Vault workspace when explicitly selected", async () => {
		installEnvironmentMock("env-pi");
		await setup({ agent: "pi", yes: true, daemon: false });
		const path = join(stateRootFor(home), "environments", "pi.json");
		expect(JSON.parse(readFileSync(path, "utf8")).vaultWorkspace).toBeUndefined();
		const workspace = join(home, "project");
		mkdirSync(workspace);
		await setup({ agent: "pi", yes: true, daemon: false, vaultWorkspace: workspace });
		expect(JSON.parse(readFileSync(path, "utf8")).vaultWorkspace.path).toBe(workspace);
		await setup({ agent: "pi", yes: true, daemon: false });
		expect(JSON.parse(readFileSync(path, "utf8")).vaultWorkspace.path).toBe(workspace);
		await expect(setup({ yes: true, vaultWorkspace: workspace })).rejects.toThrow(
			"require --agent",
		);
	});

	it("honors --no-daemon while still registering the requested agent", async () => {
		installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true, daemon: false });

		const registrationPath = join(stateRootFor(home), "environments", "codex.json");
		expect(existsSync(registrationPath)).toBe(true);
		expect(JSON.parse(readFileSync(registrationPath, "utf8"))).toMatchObject({
			id: "env-codex",
			agentType: "codex",
			userId: "u1",
		});
		expect(daemonUnitExists("daemon")).toBe(false);
		expect(daemonUnitExists("codex")).toBe(false);
		expect(consoleOutput.join("\n")).toContain(
			"Background sync: off. Run `iforge push` to upload manually.",
		);
	});

	it("does not install a daemon when environment registration fails", async () => {
		installFailingEnvironmentMock();

		await setup({ agent: "codex", yes: true });

		expect(process.exitCode).toBe(1);
		process.exitCode = 0;
		expect(existsSync(join(stateRootFor(home), "environments", "codex.json"))).toBe(false);
		expect(daemonUnitExists("daemon")).toBe(false);
		expect(daemonUnitExists("codex")).toBe(false);
		expect(consoleOutput.join("\n")).not.toContain("iforge is on for this machine:");
	});

	it("installs the bundled Skill with explicit local-setup ownership", async () => {
		installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true, daemon: false });

		const target = join(home, ".codex", "skills", "iforge");
		expect(existsSync(join(target, "SKILL.md"))).toBe(true);
		expect(managedSkillReservationState(target, "iforge")).toBe("reserved");
	});

	it("reconciles the bundled Skill as an exact directory replacement", async () => {
		installEnvironmentMock("env-codex");
		await setup({ agent: "codex", yes: true, daemon: false });
		const target = join(home, ".codex", "skills", "iforge");
		writeFileSync(join(target, "removed-by-upgrade.txt"), "stale\n");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(existsSync(join(target, "removed-by-upgrade.txt"))).toBe(false);
		expect(managedSkillReservationState(target, "iforge")).toBe("reserved");
	});

	it("leaves upstream clawdi's pre-ledger bundle in place when installing the iforge Skill", async () => {
		// iforge names only (user directive, 2026-09-30): the `clawdi` directory is upstream
		// clawdi's bundle, not a pre-rename iforge copy, so setup neither adopts nor removes it.
		const upstreamTarget = join(home, ".codex", "skills", "clawdi");
		cpSync(resolve(import.meta.dir, "../fixtures/legacy-local-clawdi"), upstreamTarget, {
			recursive: true,
		});
		installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(existsSync(upstreamTarget)).toBe(true);
		expect(managedSkillReservationState(upstreamTarget, "clawdi")).toBe("unreserved");
		const target = join(home, ".codex", "skills", "iforge");
		expect(managedSkillReservationState(target, "iforge")).toBe("reserved");
	});

	it("leaves an unadoptable same-name directory alone when installing the moved Skill", async () => {
		// Under coexistence this is upstream `clawdi`'s own bundled Skill: same path, content we
		// have never shipped, so no legacy digest matches and no reservation is ours. Setup must
		// install beside it and leave it byte-identical (T-03.3-44).
		const foreign = join(home, ".codex", "skills", "clawdi");
		mkdirSync(foreign, { recursive: true });
		const foreignBytes = "---\nname: clawdi\ndescription: upstream bundled skill\n---\n";
		writeFileSync(join(foreign, "SKILL.md"), foreignBytes);
		installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(readFileSync(join(foreign, "SKILL.md"), "utf-8")).toBe(foreignBytes);
		expect(managedSkillReservationState(join(home, ".codex", "skills", "iforge"), "iforge")).toBe(
			"reserved",
		);
	});

	it("refuses to replace a custom pre-ledger same-name Skill", async () => {
		const target = join(home, ".codex", "skills", "clawdi");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "SKILL.md"), "# User-owned Clawdi\n");
		installEnvironmentMock("env-codex");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(readFileSync(join(target, "SKILL.md"), "utf-8")).toBe("# User-owned Clawdi\n");
		expect(managedSkillReservationState(target, "clawdi")).toBe("unreserved");
		// The iforge skill id is `iforge`, so the user's `clawdi` directory is not in its way and
		// the install does not fail (upstream's skill id collides here; the fork's does not).
		expect(consoleErrors.join("\n")).not.toContain("Could not install iforge skill");
	});

	it("does not reclaim a future user clawdi target after migration and release", async () => {
		installEnvironmentMock("env-codex");
		await setup({ agent: "codex", yes: true, daemon: false });
		const target = join(home, ".codex", "skills", "clawdi");
		releaseManagedSkill({
			targetDir: target,
			id: "clawdi",
			manager: "local-setup",
			removeTarget: () => rmSync(target, { recursive: true, force: true }),
		});
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "SKILL.md"), "# Future user Clawdi\n");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(readFileSync(join(target, "SKILL.md"), "utf-8")).toBe("# Future user Clawdi\n");
		expect(managedSkillReservationState(target, "clawdi")).toBe("unreserved");
	});

	it("sets a failing exit code without printing install success when service activation fails", async () => {
		if (process.platform !== "linux") return;
		installEnvironmentMock("env-codex");
		writeExecutable(
			join(home, "bin", "systemctl"),
			'#!/bin/sh\n[ "$*" = "--user show-environment" ] && exit 0\nexit 1\n',
		);

		await setup({ agent: "codex", yes: true });

		expect(process.exitCode).toBe(1);
		process.exitCode = 0;
		expect(daemonUnitExists("daemon")).toBe(true);
		const output = consoleOutput.join("\n");
		expect(consoleErrors.join("\n")).toContain("systemctl activation failed");
		expect(consoleErrors.join("\n")).toContain("systemctl --user daemon-reload");
		expect(output).not.toContain("systemctl activation failed");
		expect(output).not.toContain("Singleton daemon installed");
		expect(consoleErrors.join("\n")).not.toContain("Singleton daemon installed");
	});

	it("reports an installation failure in JSON when enable fails with an available manager", async () => {
		if (process.platform !== "linux") return;
		installEnvironmentMock("env-failed");
		writeExecutable(
			join(home, "bin", "systemctl"),
			'#!/bin/sh\ncase "$*" in *"enable --now"*) exit 1;; esac\nexit 0\n',
		);

		await setup({ agent: "codex", yes: true, json: true });

		expect(process.exitCode).toBe(1);
		expect(JSON.parse(consoleOutput.join("\n"))).toMatchObject({
			status: "partial",
			daemon: { installed: false, reason: "failed" },
		});
		expect(consoleErrors.join("\n")).toContain("systemctl activation failed");
	});
});

describe("setup Hermes MCP registration", () => {
	it("replaces cloud HTTP iforge-mcp with canonical stdio iforge", async () => {
		const configPath = prepareHermesConfig(
			[
				"model:",
				"  provider: custom",
				"mcp_servers:",
				"  iforge-mcp:",
				"    url: https://backend.example.test/composio/mcp",
				"    headers:",
				"      Authorization: placeholder",
				"",
			].join("\n"),
		);
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		expect(parseYaml(after)).toMatchObject({
			mcp_servers: { iforge: { command: expect.any(String), args: [expect.any(String), "mcp"] } },
		});
		expect(after).not.toContain("iforge-mcp:");
		expect(after).not.toContain("https://backend.example.test/composio/mcp");
		expect(after).not.toContain("Authorization: placeholder");
	});

	it("normalizes a mixed iforge block back to stdio-only", async () => {
		const configPath = prepareHermesConfig(
			[
				"mcp_servers:",
				"  iforge:",
				'    command: "clawdi"',
				'    args: ["mcp"]',
				"    url: https://backend.example.test/composio/mcp",
				"    headers:",
				"      Authorization: placeholder",
				"  other:",
				'    command: "other"',
				"",
			].join("\n"),
		);
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		expect(parseYaml(after)).toMatchObject({
			mcp_servers: {
				iforge: { command: expect.any(String), args: [expect.any(String), "mcp"] },
				other: { command: "other" },
			},
		});
		expect(after).not.toContain("https://backend.example.test/composio/mcp");
		expect(after).not.toContain("Authorization: placeholder");
	});

	it("removes duplicate HTTP sibling when stdio iforge is already present", async () => {
		const configPath = prepareHermesConfig(
			[
				"mcp_servers:",
				"  iforge-mcp:",
				"    url: https://backend.example.test/composio/mcp",
				"    headers:",
				"      Authorization: placeholder",
				"  iforge:",
				'    command: "clawdi"',
				'    args: ["mcp"]',
				"  other:",
				'    command: "other"',
				"",
			].join("\n"),
		);
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		expect(parseYaml(after)).toMatchObject({
			mcp_servers: {
				iforge: { command: expect.any(String), args: [expect.any(String), "mcp"] },
				other: { command: "other" },
			},
		});
		expect(after).not.toContain("iforge-mcp:");
		expect(after).not.toContain("https://backend.example.test/composio/mcp");
	});

	it("keeps installing legacy stdio for local Hermes configs without HTTP MCP", async () => {
		const configPath = prepareHermesConfig(["model:", "  provider: custom", ""].join("\n"));
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		expect(parseYaml(after)).toMatchObject({
			mcp_servers: { iforge: { command: expect.any(String), args: [expect.any(String), "mcp"] } },
		});
	});

	it("preserves env references in unrelated Hermes MCP servers", async () => {
		process.env.HERMES_TEST_MCP_TOKEN = "resolved-secret-must-not-be-written";
		const configPath = prepareHermesConfig(
			[
				"mcp_servers:",
				"  user.server:",
				"    url: https://mcp.example.test",
				"    headers:",
				`      Authorization: "Bearer ${HERMES_TEST_MCP_TOKEN_REF}"`,
				"",
			].join("\n"),
		);
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		expect(parseYaml(after)).toMatchObject({
			mcp_servers: {
				"user.server": {
					headers: { Authorization: `Bearer ${HERMES_TEST_MCP_TOKEN_REF}` },
				},
				iforge: { command: expect.any(String), args: [expect.any(String), "mcp"] },
			},
		});
		expect(after).not.toContain("resolved-secret-must-not-be-written");
	});

	it("leaves a foreign clawdi block value-identical while normalizing its own", async () => {
		// Coexistence (P33-01): upstream `clawdi` writes its own blocks into the SAME
		// `~/.hermes/config.yaml`. Normalisation removes this product's own stale forms and
		// nothing else, so upstream's entries survive a setup run untouched -- the writer-side
		// half of the rule teardown enforces on removal (T-03.3-43).
		const foreignBlock = [
			"  clawdi:",
			'    command: "clawdi"',
			'    args: ["mcp"]',
			"  clawdi-mcp:",
			"    url: https://upstream.example.test/mcp",
			"    headers:",
			"      Authorization: upstream-token",
		].join("\n");
		const configPath = prepareHermesConfig(
			[
				"mcp_servers:",
				foreignBlock,
				"  iforge-mcp:",
				"    url: https://backend.example.test/composio/mcp",
				"",
			].join("\n"),
		);
		installEnvironmentMock("env-hermes-test");

		await setup({ agent: "hermes", yes: true, daemon: false });

		const after = readFileSync(configPath, "utf-8");
		// Value-identical, and complete. Since upstream #1114 registration goes through Hermes' own
		// `hermes config` writer, which re-serialises the whole file, so byte identity is no longer
		// something either product can promise; what this product still guarantees is that it never
		// adds, changes or removes another product's keys. `toEqual` on the whole map (not
		// `toMatchObject`) is what proves nothing else was touched.
		expect(parseYaml(after).mcp_servers).toEqual({
			clawdi: { command: "clawdi", args: ["mcp"] },
			"clawdi-mcp": {
				url: "https://upstream.example.test/mcp",
				headers: { Authorization: "upstream-token" },
			},
			// Setup registers the CURRENT invocation (resolveCurrentCliInvocation), under the iforge key.
			iforge: (({ command, args }) => ({ command, args }))(resolveCurrentCliInvocation(["mcp"])),
		});
		expect(after).not.toContain("https://backend.example.test/composio/mcp");
	});
});

describe("setup OpenClaw MCP registration", () => {
	it("registers canonical stdio iforge through OpenClaw MCP config", async () => {
		installEnvironmentMock("env-openclaw-test");

		await setup({ agent: "openclaw", yes: true, daemon: false });

		const args = readFileSync(join(home, "openclaw-mcp-args"), "utf-8").trim().split("\n");
		expect(args.slice(0, 3)).toEqual(["mcp", "set", "iforge"]);
		expect(JSON.parse(args[3] ?? "{}")).toMatchObject({
			command: expect.any(String),
			args: [expect.any(String), "mcp"],
		});
	});
});

describe("setup MCP registration names the shipped executable", () => {
	// The registered command is the CURRENT invocation (`resolveCurrentCliInvocation`): the exact
	// installation that ran `setup`, never a bare name resolved through PATH later. Any adapter that
	// registered a command that is not this product's executable would write an MCP entry that
	// cannot start, and every one of these adapters reports success before that failure is
	// observable.
	//
	// The server *name* moved in plan 03.3-10. D-07 had kept it as the key third-party config
	// already held; P33-07 retired that, because upstream `clawdi` claims the same key on the same
	// machine and one key cannot hold two servers, so the `clawdi` key is never touched.
	it("registers the iforge key, not clawdi, with the current invocation for Codex", async () => {
		const recorded = recordAgentInvocations("codex");
		installEnvironmentMock("env-codex-test");

		await setup({ agent: "codex", yes: true, daemon: false });

		const add = recorded().find((line) => line.startsWith("mcp add"));
		expect(add).toMatch(/^mcp add iforge -- \/.+ mcp$/);
		expect(add).not.toContain("mcp add clawdi");
	});

	it("registers the iforge key, not clawdi, with the current invocation for Claude Code", async () => {
		const recorded = recordAgentInvocations("claude");
		installEnvironmentMock("env-claude-test");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		const add = recorded().find((line) => line.startsWith("mcp add-json"));
		expect(add).toStartWith("mcp add-json iforge ");
		expect(add).toContain(`"command":${JSON.stringify(currentMcpCommand())}`);
		expect(add).not.toContain("mcp add-json clawdi");
	});

	it("prints a manual fallback that would actually work when Codex registration fails", async () => {
		writeExecutable(join(home, "bin", "codex"), "#!/bin/sh\nexit 1\n");
		installEnvironmentMock("env-codex-fallback");

		await setup({ agent: "codex", yes: true, daemon: false });

		const hint = consoleErrors.find((line) => line.includes("codex mcp add"));
		// The printed form must name the same key the executed form used, or it walks the user
		// into registering the wrong server by hand.
		expect(hint).toContain("codex mcp add iforge -- ");
		expect(hint).not.toContain("codex mcp add clawdi");
	});
});

describe("setup repairs a stale MCP registration", () => {
	// A name-keyed short-circuit reports success for an entry still pointing at a binary that no
	// longer exists. Every assertion here is about the registered *command*, because that is what
	// distinguishes a healthy entry from a stale one -- and, since the server name moved in plan
	// 03.3-10, what distinguishes OUR entry from an upstream `clawdi` install's.
	it("re-registers Claude Code when the stored command is the pre-rename executable", async () => {
		const recorded = stubAgentWithRegisteredCommand("claude", "clawdi");
		installEnvironmentMock("env-claude-stale");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		expect(recorded().some((line) => line.startsWith("mcp remove iforge"))).toBe(true);
		expect(recorded().find((line) => line.startsWith("mcp add-json"))).toStartWith(
			"mcp add-json iforge ",
		);
		expect(consoleOutput.join("\n")).not.toContain("already registered");
	});

	it("re-registers Codex when the stored command is the pre-rename executable", async () => {
		const recorded = stubAgentWithRegisteredCommand("codex", "clawdi");
		installEnvironmentMock("env-codex-stale");

		await setup({ agent: "codex", yes: true, daemon: false });

		expect(recorded().some((line) => line.startsWith("mcp remove iforge"))).toBe(true);
		expect(recorded().find((line) => line.startsWith("mcp add iforge -- "))).toMatch(
			/^mcp add iforge -- \/.+ mcp$/,
		);
	});

	it("never removes a clawdi entry, even one whose command is the current invocation", async () => {
		// iforge names only (user directive, 2026-09-30): the `clawdi` key is upstream clawdi's,
		// and there is no pre-rename iforge registration to retire.
		const recorded = stubAgentWithRegisteredCommand("claude", currentMcpCommand(), "clawdi");
		installEnvironmentMock("env-claude-upstream-key");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		expect(recorded().some((line) => line.startsWith("mcp remove clawdi"))).toBe(false);
		expect(recorded().find((line) => line.startsWith("mcp add-json"))).toStartWith(
			"mcp add-json iforge ",
		);
	});

	it("leaves a foreign clawdi entry registered when its command is not ours", async () => {
		// Under coexistence the `clawdi` key belongs to an upstream install pointing at its own
		// executable. Removing it would be the denial-of-service P33-07 fixes in teardown, so the
		// command probe -- not the key -- decides (T-03.3-43).
		const recorded = stubAgentWithRegisteredCommand("claude", "clawdi", "clawdi");
		installEnvironmentMock("env-claude-foreign");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		expect(recorded().some((line) => line.startsWith("mcp remove clawdi"))).toBe(false);
		expect(recorded().find((line) => line.startsWith("mcp add-json"))).toStartWith(
			"mcp add-json iforge ",
		);
	});

	it("leaves an already-correct Claude Code registration untouched", async () => {
		const recorded = stubAgentWithRegisteredCommand("claude", currentMcpCommand());
		installEnvironmentMock("env-claude-fresh");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		expect(consoleOutput.join("\n")).toContain("already registered");
		expect(recorded().some((line) => line.startsWith("mcp add-json"))).toBe(false);
		expect(recorded().some((line) => line.startsWith("mcp remove"))).toBe(false);
	});

	it("re-registers rather than trusting a probe it cannot read", async () => {
		// An agent build without `mcp get --json` must not be read as "healthy". Unknown has to
		// mean re-register, or the stale entry survives on exactly the machines being upgraded.
		const recorded = recordAgentInvocations("claude");
		installEnvironmentMock("env-claude-unknown");

		await setup({ agent: "claude_code", yes: true, daemon: false });

		expect(recorded().find((line) => line.startsWith("mcp add-json"))).toStartWith(
			"mcp add-json iforge ",
		);
		expect(consoleOutput.join("\n")).not.toContain("already registered");
	});
});

describe("setup Pi MCP registration", () => {
	it("registers the canonical stdio server using the official Pi command", async () => {
		installEnvironmentMock("env-pi-mcp");
		writeExecutable(
			join(home, "bin", "pi"),
			`#!/bin/sh
case "$*" in
  --version) printf '1.0.4\\n' ;;
  'mcp list --json') printf '{"servers":[],"errors":[]}\\n' ;;
  *) printf '%s\\n' "$@" > "$HOME/pi-mcp-args" ;;
esac
`,
		);
		await setup({ agent: "pi", yes: true, daemon: false });
		const args = readFileSync(join(home, "pi-mcp-args"), "utf8").trim().split("\n");
		expect(args.slice(0, 4)).toEqual(["mcp", "add", "iforge", "--"]);
		expect(args.at(-1)).toBe("mcp");
		expect(args[4]).toMatch(/^\/.+/);
	});
});

function installEnvironmentMock(envId: string, dashboardUrl?: string | null) {
	const mock = mockFetch([
		{
			method: "POST",
			path: "/v1/agents",
			response: () => jsonResponse({ id: envId, dashboard_url: dashboardUrl }),
		},
	]);
	restoreFetch = mock.restore;
	return mock;
}

function installFailingEnvironmentMock() {
	const mock = mockFetch([
		{
			method: "POST",
			path: "/v1/agents",
			response: () => jsonResponse({ error: "boom" }, 500),
		},
	]);
	restoreFetch = mock.restore;
	return mock;
}

function prepareHermesConfig(configYaml: string): string {
	const hermesHome = join(home, ".hermes");
	process.env.HERMES_HOME = hermesHome;
	const configPath = join(hermesHome, "config.yaml");
	mkdirSync(hermesHome, { recursive: true });
	writeFileSync(configPath, configYaml);
	return configPath;
}

function seedAuth(): void {
	const stateDir = stateRootFor(home);
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(
		join(stateDir, "auth.json"),
		`${JSON.stringify({
			apiKey: "test-key",
			userId: "u1",
			email: "u@example.test",
			endpointBinding: { version: 1, cloudApiOrigin: "https://api.test" },
		})}\n`,
		{ mode: 0o600 },
	);
}

function seedRegisteredAgent(agent: string, envId: string): void {
	const envDir = join(stateRootFor(home), "environments");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(
		join(envDir, `${agent}.json`),
		`${JSON.stringify({ id: envId, agentType: agent })}\n`,
		{ mode: 0o600 },
	);
}

function daemonUnitPath(agent: string): string {
	if (agent === "daemon") {
		if (process.platform === "darwin") {
			return join(home, "Library", "LaunchAgents", `${LAUNCHD_DAEMON_LABEL}.plist`);
		}
		return join(home, ".config", "systemd", "user", daemonUnitFileName());
	}
	if (process.platform === "darwin") {
		return join(home, "Library", "LaunchAgents", `${LAUNCHD_DAEMON_LABEL}.${agent}.plist`);
	}
	// The per-agent form is retired upstream (#1794); a seeded one is still a leftover to detect.
	return join(
		home,
		".config",
		"systemd",
		"user",
		`${SYSTEMD_DAEMON_UNIT_BASENAME}-${agent}.service`,
	);
}

function daemonUnitExists(agent: string): boolean {
	return existsSync(daemonUnitPath(agent));
}

function seedDaemonUnit(agent: string): void {
	const path = daemonUnitPath(agent);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "legacy daemon unit\n");
}

function readDaemonUnit(agent: string): string {
	return readFileSync(daemonUnitPath(agent), "utf-8");
}

function expectDaemonRunSingleton(): void {
	const content = readDaemonUnit("daemon");
	if (process.platform === "darwin") {
		expect(content).toContain("<string>daemon</string>");
		expect(content).toContain("<string>run</string>");
		expect(content).not.toContain("<string>--all</string>");
		expect(content).not.toContain("<string>--agent</string>");
		return;
	}
	expect(content).toContain("daemon run");
	expect(content).not.toContain("--all");
	expect(content).not.toContain("--agent");
}

function writeExecutable(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o755 });
	chmodSync(path, 0o755);
}

/**
 * Replace a stubbed agent binary with one that appends each invocation's argument line to a log,
 * and return a reader for it. Appending rather than overwriting keeps the idempotency probe and
 * the registration call both visible, which is what the stale-command assertions inspect.
 */
/** The executable `setup` registers: the current invocation, not a bare name. */
function currentMcpCommand(): string {
	return resolveCurrentCliInvocation(["mcp"]).command;
}

function recordAgentInvocations(binary: string): () => string[] {
	const log = join(home, `${binary}-invocations`);
	writeExecutable(
		join(home, "bin", binary),
		`#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`,
	);
	return () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : []);
}

/**
 * A stubbed agent that answers `mcp get <name> --json` with a registration whose command is
 * `command`, and records every other invocation. This is what distinguishes a repair from a
 * no-op: the probe has to be answerable for the "already registered" path to be reachable at all.
 */
/**
 * Stub an agent CLI that reports `command` registered under `serverName`, and nothing under any
 * other name. `serverName` is explicit so a case can prove the `clawdi` key is left alone.
 */
function stubAgentWithRegisteredCommand(
	binary: string,
	command: string,
	serverName = "iforge",
): () => string[] {
	const log = join(home, `${binary}-invocations`);
	writeExecutable(
		join(home, "bin", binary),
		`${[
			"#!/bin/sh",
			`printf '%s\\n' "$*" >> "${log}"`,
			'case "$*" in',
			`  "mcp get ${serverName} --json") printf '{"command":"${command}","args":["mcp"]}\\n'; exit 0;;`,
			'  "mcp get "*) exit 1;;',
			"esac",
			"exit 0",
		].join("\n")}\n`,
	);
	return () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : []);
}
