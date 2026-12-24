import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
	OpenClawCliUnavailableError,
	resolveOpenClawCommandPath,
	runOpenClawCommand,
	safeOpenClawErrorText,
} from "./openclaw-command";

/**
 * Failure classes of the official OpenClaw session inventory read (`openclaw sessions --json`).
 *
 * Every class below makes the session scan THROW. The one exception is a CLI that is proven not to
 * have an official inventory at all (see {@link inventoryIsUnsupported}); the legacy
 * `sessions.json` path is reserved for that case and never used because a read "failed".
 *
 * - `command_failed`    the CLI ran and exited non-zero (a refused read, for example OpenClaw's
 *                       state-owner guard in another PID namespace)
 * - `command_unrunnable` the CLI exists but could not be started (EACCES, ENOEXEC, ...)
 * - `timed_out`         the read exceeded its deadline
 * - `output_too_large`  the read exceeded its output budget
 * - `output_invalid`    the CLI exited 0 but its output is not an inventory object with a
 *                       `sessions` array (not JSON, an array, no `sessions`, empty output)
 */
export type OpenClawInventoryFailureReason =
	| "command_failed"
	| "command_unrunnable"
	| "timed_out"
	| "output_too_large"
	| "output_invalid";

export class OpenClawInventoryError extends Error {
	constructor(
		readonly reason: OpenClawInventoryFailureReason,
		readonly exitCode: number | null = null,
		diagnostic?: string,
	) {
		super(
			`OpenClaw session inventory could not be read (${reason}${
				exitCode === null ? "" : `, exit ${exitCode}`
			}${diagnostic ? `: ${diagnostic}` : ""})`,
		);
		this.name = "OpenClawInventoryError";
	}
}

export interface InventoryCommandFailure {
	reason: OpenClawInventoryFailureReason;
	exitCode: number | null;
	/** OpenClaw's own fixed diagnostic text only; never raw command output. */
	diagnostic?: string;
	/** The executable could not be found at all. */
	absent: boolean;
}

function safeDiagnostic(error: object): string | undefined {
	for (const key of ["stderr", "stdout"]) {
		const output = Reflect.get(error, key);
		const diagnostic = typeof output === "string" ? safeOpenClawErrorText(output) : undefined;
		if (diagnostic) return diagnostic;
	}
	return undefined;
}

export function classifyInventoryCommandFailure(error: unknown): InventoryCommandFailure {
	if (error instanceof OpenClawCliUnavailableError) {
		return { reason: "command_unrunnable", exitCode: null, absent: true };
	}
	if (error && typeof error === "object") {
		const code = Reflect.get(error, "code");
		if (code === "ENOENT") return { reason: "command_unrunnable", exitCode: null, absent: true };
		if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			return { reason: "output_too_large", exitCode: null, absent: false };
		}
		if (code === "ETIMEDOUT" || (code === null && Reflect.get(error, "killed") === true)) {
			return { reason: "timed_out", exitCode: null, absent: false };
		}
		if (typeof code === "number") {
			return {
				reason: "command_failed",
				exitCode: code,
				diagnostic: safeDiagnostic(error),
				absent: false,
			};
		}
	}
	return { reason: "command_unrunnable", exitCode: null, absent: false };
}

const PROBE_TIMEOUT_MS = 30_000;
const PROBE_MAX_BUFFER_BYTES = 256 * 1024;
// Keyed by the executable's identity so an upgrade (a new file) is probed again.
const verdicts = new Map<string, boolean>();

function executableIdentity(command: string): string | undefined {
	const candidates = isAbsolute(command)
		? [command]
		: (process.env.PATH ?? "")
				.split(delimiter)
				.filter(Boolean)
				.map((dir) => join(dir, command));
	for (const candidate of candidates) {
		try {
			const stat = statSync(candidate);
			if (stat.isFile()) return `${candidate}:${stat.mtimeMs}:${stat.size}`;
		} catch {
			// Try the next PATH entry.
		}
	}
	return undefined;
}

function openClawCommandFileExists(): boolean {
	try {
		return executableIdentity(resolveOpenClawCommandPath()) !== undefined;
	} catch {
		return false;
	}
}

function helpAdvertises(help: string, flag: string): boolean {
	const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?:^|[\\s,|])${escaped}(?=$|[\\s,=<\\[|])`, "m").test(help);
}

/**
 * Feature detection, not failure interpretation: true only when the installed CLI's own
 * `sessions --help` positively lacks an option the inventory call needs. A help read that fails,
 * is empty, or cannot be recognized proves nothing and answers false (the caller then throws).
 */
async function cliLacksInventoryOptions(
	args: readonly string[],
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const required = args.filter((arg) => arg.startsWith("--"));
	let command: string;
	try {
		command = resolveOpenClawCommandPath();
	} catch {
		return false;
	}
	const identity = executableIdentity(command);
	const key = identity ? `${identity}:${required.join(" ")}` : undefined;
	const cached = key === undefined ? undefined : verdicts.get(key);
	if (cached !== undefined) return cached;
	let help: string;
	try {
		help = await runOpenClawCommand(["sessions", "--help"], {
			signal,
			timeout: PROBE_TIMEOUT_MS,
			maxBuffer: PROBE_MAX_BUFFER_BYTES,
		});
	} catch {
		signal?.throwIfAborted();
		return false;
	}
	if (!/\bsessions\b/i.test(help)) return false;
	const lacks = required.some((flag) => !helpAdvertises(help, flag));
	if (key !== undefined) verdicts.set(key, lacks);
	return lacks;
}

/**
 * Whether a failed official inventory read means "this OpenClaw has no official inventory", which
 * is the only reason the legacy `sessions.json` scan may take over.
 *
 * - no OpenClaw executable file at all: unsupported (nothing could have refused the read)
 * - exit non-zero or unusable exit-0 output: unsupported only if the CLI's help proves the options
 *   are missing
 * - timeout, output limit, spawn failure: never unsupported
 */
export async function inventoryIsUnsupported(
	failure: InventoryCommandFailure,
	args: readonly string[],
	signal: AbortSignal | undefined,
): Promise<boolean> {
	// Bun reports a present-but-unrunnable file (no execute bit, bad interpreter) as ENOENT, so
	// "absent" also needs the file itself to be missing.
	if (failure.absent) return !openClawCommandFileExists();
	if (failure.reason !== "command_failed" && failure.reason !== "output_invalid") return false;
	return cliLacksInventoryOptions(args, signal);
}
