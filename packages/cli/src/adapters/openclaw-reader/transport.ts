import { isAbsolute } from "node:path";
import { READER_ENV_VAR } from "./protocol";

/**
 * Which way the process reads OpenClaw state.
 *
 * - `direct`: spawn `openclaw` (and the SDK helper) in this process's own namespaces. This is every
 *   non-hosted install, and the reader service itself.
 * - `reader`: `IFORGE_OPENCLAW_READER_DIR` is set, so the four guarded operations go through the
 *   keyless reader's exchange directory instead.
 *
 * The reader service process sets {@link forceDirectOpenClawTransport} before it does anything
 * else, because its own environment carries the variable too.
 */
export type OpenClawTransport = { mode: "direct" } | { mode: "reader"; dir: string };

/** Why a reader exchange failed. A closed set; never reader-supplied free text. */
export type OpenClawReaderFailure =
	| "misconfigured"
	| "unavailable"
	| "unsupported"
	| "timeout"
	| "failed"
	| "refused"
	| "malformed"
	| "too_large";

export class OpenClawReaderError extends Error {
	constructor(
		readonly failure: OpenClawReaderFailure,
		message: string,
		/** The operation's exit code, when the reader reported one. */
		readonly exitCode: number | null = null,
	) {
		super(message);
		this.name = "OpenClawReaderError";
	}
}

let forcedDirect = false;

/** Make every OpenClaw call in this process direct, whatever the environment says. */
export function forceDirectOpenClawTransport(): void {
	forcedDirect = true;
}

export function openClawTransport(env: NodeJS.ProcessEnv = process.env): OpenClawTransport {
	if (forcedDirect) return { mode: "direct" };
	const value = env[READER_ENV_VAR];
	if (value === undefined || value.trim() === "") return { mode: "direct" };
	const dir = value.trim();
	// A reader directory that is set but unusable must fail closed, never fall back to a direct read.
	if (!isAbsolute(dir))
		throw new OpenClawReaderError("misconfigured", `${READER_ENV_VAR} must be an absolute path`);
	return { mode: "reader", dir };
}

/** Test seam: undo {@link forceDirectOpenClawTransport}. */
export function resetOpenClawTransportForTests(): void {
	forcedDirect = false;
}
