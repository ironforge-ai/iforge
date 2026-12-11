import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import * as p from "@clack/prompts";
import chalk from "chalk";
import { reconcileAllLocalHermesMcp } from "../commands/hermes-mcp";
import {
	type CurrentCliInvocation,
	resolveCurrentCliInvocation,
} from "../lib/current-cli-invocation";
import { errMessage } from "../lib/errors";
import { compareSemver, isValidSemver } from "../lib/semver";
import { ensureCodexMcpServer, removeCodexMcpServer } from "./codex-mcp-config";
import { getCodexHome } from "./paths";
import { readCommandVersion } from "./version";

const MCP_COMMAND_TIMEOUT_MS = 15_000;

function commandTimedOut(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && error.code === "ETIMEDOUT"
	);
}

export interface McpLifecycle {
	register(opts?: { json?: boolean }): Promise<boolean>;
	unregister(opts?: { json?: boolean; strict?: boolean }): Promise<void>;
}

type CommandArgv = readonly [command: string, ...args: string[]];
type CommandSpec = CommandArgv | ((invocation: CurrentCliInvocation) => CommandArgv);

/**
 * The executable the Pi and fallback transports compare against. `@iforge/cli` ships exactly one
 * binary (this package's `bin`), so this is the only value that can actually start; the executable
 * a registration WRITES is the current invocation (`resolveCurrentCliInvocation`).
 */
export const MCP_COMMAND = "iforge";

/**
 * The server NAME this product registers inside a third-party agent's config, at all four
 * adapters. It used to stay `clawdi` under D-07 on the grounds that it was the key third-party
 * config already held; P33-07 retired that, because upstream `clawdi` registers under the same
 * key on the same machine and one key cannot hold two servers. `packages/cli/src/mcp/server.ts`
 * moved its self-reported name to match in plan 03.3-01. Teardown removes THIS key and no other:
 * removing `clawdi` would delete an upstream install's registration from a config file iforge
 * does not own (T-03.3-43).
 */
export const MCP_SERVER_NAME = "iforge";

function resolveCommand(spec: CommandSpec, invocation: CurrentCliInvocation): CommandArgv {
	return typeof spec === "function" ? spec(invocation) : spec;
}

function shellQuote(value: string): string {
	return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function invocationCommand(invocation: CurrentCliInvocation): string {
	return [invocation.command, ...invocation.args].map(shellQuote).join(" ");
}

function stdioMcpConfig(invocation: CurrentCliInvocation): string {
	return JSON.stringify({ type: "stdio", command: invocation.command, args: invocation.args });
}

function openClawMcpConfig(invocation: CurrentCliInvocation): string {
	return JSON.stringify({ command: invocation.command, args: invocation.args });
}

function commandOnPath(command: string): boolean {
	const extensions =
		process.platform === "win32"
			? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")]
			: [""];
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		for (const extension of extensions) {
			try {
				accessSync(join(directory, `${command}${extension}`), constants.X_OK);
				return true;
			} catch {
				// Continue searching the remaining PATH entries.
			}
		}
	}
	return false;
}

/** Resolve Claude Code's documented native-installer launcher when PATH is incomplete. */
export function claudeExecutable(): string {
	if (commandOnPath("claude")) return "claude";
	const launcher = join(process.env.HOME?.trim() || homedir(), ".local", "bin", "claude");
	return existsSync(launcher) ? launcher : "claude";
}

function run(command: CommandArgv, encoding?: "utf8"): string {
	const [file, ...args] = command;
	const output = execFileSync(file, args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: process.env,
		...(encoding ? { encoding } : {}),
	});
	return typeof output === "string" ? output : output.toString("utf8");
}

/**
 * The executable an agent currently has registered for an MCP server name, or `undefined`
 * when that cannot be established -- not registered, agent not installed, or an output shape this
 * does not parse.
 *
 * `undefined` deliberately means "unknown", never "healthy". Callers must re-register on unknown:
 * accepting an unreadable probe as a pass is precisely the defect this replaces.
 */
function registeredMcpCommand(probe: CommandArgv): string | undefined {
	let output: string;
	try {
		output = run(probe, "utf8");
	} catch {
		return undefined;
	}

	try {
		const parsed: unknown = JSON.parse(output);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const command = (parsed as Record<string, unknown>).command;
			if (typeof command === "string") return command.trim() || undefined;
		}
	} catch {
		// Not JSON — older agent builds print a plain-text record, handled below.
	}

	const field = output.match(/^[ \t]*"?command"?[ \t]*[:=][ \t]*"?([^"\n]+?)"?[ \t]*,?$/im);
	return field?.[1]?.trim() || undefined;
}

/**
 * Best-effort removal of an existing entry before re-registering. Both agents' `add` refuse to
 * overwrite an existing server name, so without this a stale entry survives every future
 * setup run. Each candidate is tried in turn because the scope flag is not universal; a failure
 * here is expected whenever nothing is registered and must not stop registration.
 */
function removeStaleMcpEntry(candidates: readonly CommandArgv[]): void {
	for (const candidate of candidates) {
		try {
			run(candidate);
			return;
		} catch {
			// Not registered, unsupported flag, or the agent is absent — try the next form.
		}
	}
}

function commandLifecycle(input: {
	label: string;
	/**
	 * Idempotency keys on the registered *command*, not on the server name: a name match cannot
	 * tell a healthy entry from one an earlier setup wrote pointing at a binary that no longer
	 * exists, and "already registered" for both left the user permanently unrepairable behind a
	 * green checkmark.
	 */
	probeCommand?: CommandSpec;
	staleRemoveCommands?: readonly CommandSpec[];
	listCommand?: CommandSpec;
	registeredPattern?: RegExp;
	isRegistered?: (listed: string) => boolean;
	isSupported?: () => boolean;
	registerCommand: (invocation: CurrentCliInvocation) => CommandArgv;
	unregisterCommand: CommandSpec;
	manualRegister: (invocation: CurrentCliInvocation) => string;
	manualUnregister?: (invocation: CurrentCliInvocation) => string;
	fallbackRegister?: (invocation: CurrentCliInvocation) => boolean;
	fallbackUnregister?: (invocation: CurrentCliInvocation) => boolean;
	registeredMessage: string;
	fallbackRegisteredMessage?: string;
}): McpLifecycle {
	return {
		async register(opts) {
			const log = opts?.json ? console.error : console.log;
			const invocation = resolveCurrentCliInvocation(["mcp"]);
			const manualRegister = input.manualRegister(invocation);
			const reportTimeout = () => {
				console.error(chalk.yellow(`⚠ MCP registration in ${input.label} timed out.`));
				console.error(chalk.gray(`  Run manually: ${manualRegister}`));
			};
			if (input.isSupported && !input.isSupported()) {
				console.error(chalk.yellow(`⚠ Could not auto-register MCP server in ${input.label}.`));
				console.error(chalk.gray(`  Run manually: ${manualRegister}`));
				return false;
			}
			if (
				input.probeCommand &&
				registeredMcpCommand(resolveCommand(input.probeCommand, invocation)) === invocation.command
			) {
				log(chalk.gray(`✓ MCP server already registered in ${input.label}`));
				return true;
			}
			if (input.listCommand && (input.registeredPattern || input.isRegistered)) {
				try {
					const [command, ...args] = resolveCommand(input.listCommand, invocation);
					const listed = execFileSync(command, args, {
						stdio: ["ignore", "pipe", "pipe"],
						env: process.env,
						encoding: "utf8",
						timeout: MCP_COMMAND_TIMEOUT_MS,
						killSignal: "SIGKILL",
					});
					if (input.isRegistered?.(listed) || input.registeredPattern?.test(listed)) {
						log(chalk.gray(`✓ MCP server already registered in ${input.label}`));
						return true;
					}
				} catch (error) {
					if (commandTimedOut(error)) {
						reportTimeout();
						return false;
					}
					// A failed probe is not evidence that registration cannot work.
				}
			}
			if (input.staleRemoveCommands) {
				removeStaleMcpEntry(
					input.staleRemoveCommands.map((spec) => resolveCommand(spec, invocation)),
				);
			}
			try {
				const [command, ...args] = input.registerCommand(invocation);
				execFileSync(command, args, {
					stdio: "pipe",
					env: process.env,
					timeout: MCP_COMMAND_TIMEOUT_MS,
					killSignal: "SIGKILL",
				});
				log(chalk.green(input.registeredMessage));
				return true;
			} catch (error) {
				if (commandTimedOut(error)) {
					reportTimeout();
					return false;
				}
				try {
					if (input.fallbackRegister?.(invocation)) {
						log(chalk.green(input.fallbackRegisteredMessage ?? input.registeredMessage));
						return true;
					}
				} catch {
					// Fall through to the manual command when the fallback cannot write safely.
				}
				console.error(chalk.yellow(`⚠ Could not auto-register MCP server in ${input.label}.`));
				// The printed form must name the same key the executed form used. A hint naming the
				// old key sends the user to register the wrong server by hand.
				console.error(chalk.gray(`  Run manually: ${manualRegister}`));
				return false;
			}
		},
		async unregister(opts) {
			const log = opts?.json ? console.error : console.log;
			if (input.isSupported && !input.isSupported()) {
				log(chalk.gray(`${input.label}: MCP server removal not supported`));
				return;
			}
			const invocation = resolveCurrentCliInvocation(["mcp"]);
			try {
				const [command, ...args] = resolveCommand(input.unregisterCommand, invocation);
				execFileSync(command, args, {
					stdio: "pipe",
					env: process.env,
					timeout: MCP_COMMAND_TIMEOUT_MS,
					killSignal: "SIGKILL",
				});
				log(chalk.green(`${input.label}: removed MCP server registration`));
			} catch {
				// `mcp remove` returns non-zero if the entry didn't exist — that's fine.
				try {
					if (input.fallbackUnregister?.(invocation)) {
						log(chalk.green(`${input.label}: removed MCP server registration`));
						return;
					}
				} catch {
					// Fall through to the usual absent/manual hint.
				}
				log(chalk.gray(`${input.label}: MCP server already absent (or removal not supported)`));
				if (opts?.strict) {
					if (input.listCommand && (input.registeredPattern || input.isRegistered)) {
						const [command, ...args] = resolveCommand(input.listCommand, invocation);
						const listed = execFileSync(command, args, {
							encoding: "utf8",
							stdio: "pipe",
							timeout: MCP_COMMAND_TIMEOUT_MS,
							killSignal: "SIGKILL",
						});
						if (!input.isRegistered?.(listed) && !input.registeredPattern?.test(listed)) return;
					}
					throw new Error(`Could not remove MCP registration in ${input.label}`);
				}
				if (input.manualUnregister) {
					log(chalk.gray(`  Remove manually: ${input.manualUnregister(invocation)}`));
				}
			}
		},
	};
}

export const claudeMcpLifecycle: McpLifecycle = commandLifecycle({
	label: "Claude Code",
	probeCommand: () => [claudeExecutable(), "mcp", "get", MCP_SERVER_NAME, "--json"],
	staleRemoveCommands: [
		() => [claudeExecutable(), "mcp", "remove", MCP_SERVER_NAME, "--scope", "user"],
		() => [claudeExecutable(), "mcp", "remove", MCP_SERVER_NAME],
	],
	// `--scope user` is Claude Code CLI terminology: register MCP at user level (not
	// project-local). This is unrelated to iforge Project data boundaries.
	registerCommand: (invocation) => [
		claudeExecutable(),
		"mcp",
		"add-json",
		MCP_SERVER_NAME,
		stdioMcpConfig(invocation),
		"--scope",
		"user",
	],
	unregisterCommand: () => [claudeExecutable(), "mcp", "remove", MCP_SERVER_NAME],
	manualRegister: (invocation) =>
		`claude mcp add-json ${MCP_SERVER_NAME} ${shellQuote(stdioMcpConfig(invocation))} --scope user`,
	registeredMessage: "✓ MCP server registered in Claude Code",
});

// In `codex mcp add <name> -- <command...>` the token after `--` is the executable. `@iforge/cli`
// ships exactly one binary, `iforge`, so any other token here registers an MCP server that cannot
// start and reports success anyway.
export const codexMcpLifecycle: McpLifecycle = commandLifecycle({
	label: "Codex",
	probeCommand: ["codex", "mcp", "get", MCP_SERVER_NAME, "--json"],
	staleRemoveCommands: [["codex", "mcp", "remove", MCP_SERVER_NAME]],
	registerCommand: (invocation) => [
		"codex",
		"mcp",
		"add",
		MCP_SERVER_NAME,
		"--",
		invocation.command,
		...invocation.args,
	],
	unregisterCommand: ["codex", "mcp", "remove", MCP_SERVER_NAME],
	manualRegister: (invocation) =>
		`codex mcp add ${MCP_SERVER_NAME} -- ${invocationCommand(invocation)}`,
	manualUnregister: () => `remove [mcp_servers.${MCP_SERVER_NAME}] from $CODEX_HOME/config.toml`,
	fallbackRegister: (invocation) => {
		const codexHome = getCodexHome();
		if (!existsSync(codexHome)) return false;
		ensureCodexMcpServer(join(codexHome, "config.toml"), invocation);
		return true;
	},
	fallbackUnregister: (invocation) =>
		removeCodexMcpServer(join(getCodexHome(), "config.toml"), invocation),
	registeredMessage: "✓ MCP server registered in Codex",
	fallbackRegisteredMessage: "✓ MCP server registered in Codex (config.toml)",
});

export const piMcpLifecycle: McpLifecycle = commandLifecycle({
	label: "Pi",
	isSupported: () => {
		const version = readCommandVersion("pi", ["--version"]);
		return version !== null && isValidSemver(version) && compareSemver(version, "0.99.0") >= 0;
	},
	listCommand: ["pi", "mcp", "list", "--json"],
	isRegistered: (listed) => {
		const report: unknown = JSON.parse(listed);
		if (!report || typeof report !== "object" || !("servers" in report)) return false;
		return (
			Array.isArray(report.servers) &&
			report.servers.some(
				(server: unknown) =>
					server !== null &&
					typeof server === "object" &&
					"name" in server &&
					server.name === MCP_SERVER_NAME &&
					"scope" in server &&
					server.scope === "global" &&
					"transport" in server &&
					server.transport === `${MCP_COMMAND} mcp` &&
					"enabled" in server &&
					server.enabled === true,
			)
		);
	},
	registerCommand: (invocation) => [
		"pi",
		"mcp",
		"add",
		MCP_SERVER_NAME,
		"--",
		invocation.command,
		...invocation.args,
	],
	unregisterCommand: ["pi", "mcp", "remove", MCP_SERVER_NAME],
	manualRegister: (invocation) =>
		`pi mcp add ${MCP_SERVER_NAME} -- ${invocationCommand(invocation)} (requires Pi >= 0.99.0)`,
	registeredMessage: "✓ MCP server registered in Pi",
});

// OpenClaw exposes a non-interactive config setter, so prefer its native CLI over editing
// ~/.openclaw/openclaw.json directly.
export const openClawMcpLifecycle: McpLifecycle = commandLifecycle({
	label: "OpenClaw",
	registerCommand: (invocation) => [
		"openclaw",
		"mcp",
		"set",
		MCP_SERVER_NAME,
		openClawMcpConfig(invocation),
	],
	unregisterCommand: ["openclaw", "mcp", "unset", MCP_SERVER_NAME],
	manualRegister: (invocation) =>
		`openclaw mcp set ${MCP_SERVER_NAME} ${shellQuote(openClawMcpConfig(invocation))}`,
	registeredMessage: "✓ MCP server registered in OpenClaw",
});

export const hermesMcpLifecycle: McpLifecycle = {
	async register(opts) {
		const log = opts?.json ? console.error : console.log;
		try {
			if (!(await reconcileAllLocalHermesMcp(true))) {
				log(chalk.gray("✓ MCP server already registered in Hermes"));
				return true;
			}
			log(chalk.green("✓ MCP server registered in Hermes"));
			return true;
		} catch (error) {
			console.error(
				chalk.yellow(`⚠ Could not register MCP server in Hermes: ${errMessage(error)}`),
			);
			console.error(chalk.gray("  Check with: hermes config get mcp_servers --json"));
			return false;
		}
	},
	async unregister(opts) {
		const log = opts?.json ? console.error : console.log;
		try {
			if (await reconcileAllLocalHermesMcp(false)) {
				log(chalk.green("Hermes: removed MCP server registration"));
				// UI-SPEC S2. A user running both products must be able to READ that iforge left the
				// other install alone; silence here is indistinguishable from the P33-07 defect.
				p.log.info(
					`  Removing ${MCP_SERVER_NAME} entries only. Any clawdi entries in this file are left alone.`,
					{ output: opts?.json ? process.stderr : process.stdout },
				);
			} else {
				log(chalk.gray("Hermes: MCP server already absent"));
			}
		} catch (error) {
			console.error(
				chalk.yellow(`Hermes: could not remove MCP server registration (${errMessage(error)})`),
			);
			console.error(chalk.gray("  Check with: hermes config get mcp_servers --json"));
			if (opts?.strict) throw error;
		}
	},
};
