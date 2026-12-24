import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	ExchangeFsError,
	ensureExchangeDirectories,
	readExchangeFile,
	removeExchangeEntry,
	writeExchangeFileAtomic,
} from "./exchange-fs";
import {
	encodeReaderRequest,
	parseResponseMeta,
	READER_AGENT_ID,
	READER_LIMITS,
	type ReaderFailureReason,
	type ReaderLimits,
	type ReaderOperation,
	ReaderProtocolError,
	type ReaderRequest,
	readerClientTimeoutMs,
} from "./protocol";
import { OpenClawReaderError, type OpenClawReaderFailure } from "./transport";

/**
 * The daemon's side of the exchange (see protocol.ts for the wire format and the trust model).
 *
 * Everything read back is treated as forged until proven well-formed: response files are opened
 * without following links, must be regular files owned by the running user, are size limited, and
 * must parse against a strict schema that names this very request. Any deviation is an
 * {@link OpenClawReaderError}. A reader that is down, slow, wrong or hostile can therefore make a
 * read FAIL, never make it succeed with invented data, and never make the daemon run or read
 * anything. This code writes only a request id and fixed operation fields: never the sync key, a
 * token path or any environment.
 */

export interface ReaderCallOptions {
	/** The caller's own deadline; raised to the reader's operation deadline plus slack. */
	timeoutMs?: number;
	/** The caller's output budget; never above the reader's response cap. */
	maxBuffer?: number;
	/** Never wait longer than this, whatever the deadlines say (for call sites that block the daemon). */
	maxWaitMs?: number;
	signal?: AbortSignal;
	limits?: ReaderLimits;
}

let limitsOverride: Partial<ReaderLimits> | undefined;
let deadlineOverrideMs: number | undefined;

/**
 * Test seam: shorten the daemon's limits, and optionally force every deadline (the callers' own
 * 120 s deadlines would otherwise outlast a test). Pass nothing to restore the real values.
 */
export function overrideReaderLimitsForTests(
	limits?: Partial<ReaderLimits>,
	forcedDeadlineMs?: number,
): void {
	limitsOverride = limits;
	deadlineOverrideMs = forcedDeadlineMs;
}

function limitsFor(options: ReaderCallOptions): ReaderLimits {
	return options.limits ?? { ...READER_LIMITS, ...limitsOverride };
}

interface PreparedCall {
	id: string;
	op: ReaderOperation;
	deadline: number;
	maxBytes: number;
	limits: ReaderLimits;
}

const FAILURE_FOR_REASON: Record<ReaderFailureReason, OpenClawReaderFailure> = {
	invalid_request: "refused",
	unsupported_op: "refused",
	refused: "refused",
	exit: "failed",
	timeout: "timeout",
	output_limit: "too_large",
	spawn_failed: "failed",
	internal: "failed",
};

function exchangeFailure(error: unknown): unknown {
	if (error instanceof OpenClawReaderError) return error;
	if (error instanceof ExchangeFsError) {
		const failure: OpenClawReaderFailure =
			error.kind === "unavailable"
				? "unavailable"
				: error.kind === "too_large"
					? "too_large"
					: "malformed";
		return new OpenClawReaderError(failure, `OpenClaw reader exchange: ${error.message}`);
	}
	if (error instanceof ReaderProtocolError) {
		const failure: OpenClawReaderFailure =
			error.reason === "output_limit" ? "too_large" : "malformed";
		return new OpenClawReaderError(failure, `OpenClaw reader response: ${error.message}`);
	}
	// An abort reason or an unexpected bug passes through untouched.
	return error;
}

function path(dir: string, ...parts: string[]): string {
	return join(dir, ...parts);
}

/** Write the request. Throws if the exchange directory is not usable. */
function submit(
	dir: string,
	request: ReaderRequest,
	options: ReaderCallOptions,
	id = randomBytes(16).toString("hex"),
): PreparedCall {
	const limits = limitsFor(options);
	try {
		ensureExchangeDirectories(dir, false);
		writeExchangeFileAtomic(path(dir, "req", `${id}.json`), encodeReaderRequest(id, request));
	} catch (error) {
		throw exchangeFailure(error);
	}
	return {
		id,
		op: request.op,
		deadline:
			Date.now() +
			Math.min(
				deadlineOverrideMs ?? readerClientTimeoutMs(request.op, options.timeoutMs, limits),
				options.maxWaitMs ?? Number.POSITIVE_INFINITY,
			),
		maxBytes: Math.min(options.maxBuffer ?? limits.responseBytes, limits.responseBytes),
		limits,
	};
}

/** The response if one is there, undefined while the reader is still working. */
function poll(dir: string, call: PreparedCall): Buffer | undefined {
	const metaPath = path(dir, "res", `${call.id}.json`);
	let text: Buffer;
	try {
		text = readExchangeFile(metaPath, call.limits.responseMetaBytes);
	} catch (error) {
		// Not written yet. Anything else (a link, a directory, a foreign owner) is not a response.
		if (error instanceof ExchangeFsError && error.kind === "unavailable") return undefined;
		throw exchangeFailure(error);
	}
	try {
		const meta = parseResponseMeta(call.id, call.op, text.toString("utf8"), call.maxBytes);
		if (meta.status === "error") {
			const reason = meta.reason ?? "internal";
			throw new OpenClawReaderError(
				FAILURE_FOR_REASON[reason],
				`OpenClaw reader could not run ${call.op} (${reason}${
					meta.code === null ? "" : `, exit ${meta.code}`
				}${meta.detail ? `: ${meta.detail}` : ""})`,
				meta.code,
			);
		}
		const body = readExchangeFile(path(dir, "res", `${call.id}.out`), meta.bytes);
		if (body.length !== meta.bytes)
			throw new OpenClawReaderError("malformed", "OpenClaw reader response size mismatch");
		if (createHash("sha256").update(body).digest("hex") !== meta.sha256)
			throw new OpenClawReaderError("malformed", "OpenClaw reader response digest mismatch");
		return body;
	} catch (error) {
		throw exchangeFailure(error);
	}
}

function cleanup(dir: string, id: string): void {
	for (const entry of [
		path(dir, "req", `${id}.json`),
		path(dir, "res", `${id}.json`),
		path(dir, "res", `${id}.out`),
		path(dir, "stage", id),
	]) {
		try {
			removeExchangeEntry(entry);
		} catch {
			// The reader's stale sweep removes what this cannot.
		}
	}
}

function timedOut(call: PreparedCall): OpenClawReaderError {
	return new OpenClawReaderError(
		"timeout",
		`OpenClaw reader did not answer ${call.op} before its deadline`,
	);
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** One blocking round trip (for the daemon's synchronous call sites). */
export function readerRequestSync(
	dir: string,
	request: ReaderRequest,
	options: ReaderCallOptions = {},
	prepare?: (id: string) => void,
): Buffer {
	const limits = limitsFor(options);
	const id = randomBytes(16).toString("hex");
	try {
		prepare?.(id);
		const prepared = submit(dir, request, options, id);
		for (;;) {
			const body = poll(dir, prepared);
			if (body) return body;
			if (Date.now() >= prepared.deadline) throw timedOut(prepared);
			sleepSync(limits.clientPollIntervalMs);
		}
	} catch (error) {
		throw exchangeFailure(error);
	} finally {
		cleanup(dir, id);
	}
}

/** One non-blocking round trip. Cancelling `options.signal` abandons the request. */
export async function readerRequest(
	dir: string,
	request: ReaderRequest,
	options: ReaderCallOptions = {},
): Promise<Buffer> {
	const limits = limitsFor(options);
	options.signal?.throwIfAborted();
	const prepared = submit(dir, request, options);
	try {
		for (;;) {
			options.signal?.throwIfAborted();
			const body = poll(dir, prepared);
			if (body) return body;
			if (Date.now() >= prepared.deadline) throw timedOut(prepared);
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					clearTimeout(timer);
					reject(options.signal?.reason);
				};
				const timer = setTimeout(() => {
					options.signal?.removeEventListener("abort", onAbort);
					resolve();
				}, limits.clientPollIntervalMs);
				options.signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
	} finally {
		cleanup(dir, prepared.id);
	}
}

/**
 * Map an `openclaw` argument vector to the one reader operation that serves it. The set is closed:
 * these are the exact calls the daemon makes today, and anything else (a gateway call, `--version`,
 * a `--help` probe) is refused rather than forwarded.
 */
export function readerRequestForCliArgs(args: readonly string[]): ReaderRequest {
	const [a, b, c, d, e, f] = args;
	if (args.length === 3 && a === "agents" && b === "list" && c === "--json")
		return { op: "agents_list" };
	if (
		args.length === 5 &&
		a === "sessions" &&
		b === "--json" &&
		c === "--all-agents" &&
		d === "--limit" &&
		e === "all"
	)
		return { op: "sessions_list" };
	if (
		args.length === 6 &&
		a === "sessions" &&
		b === "--json" &&
		c === "--agent" &&
		typeof d === "string" &&
		READER_AGENT_ID.test(d) &&
		e === "--limit" &&
		f === "all"
	)
		return { op: "sessions_list", agent: d };
	throw new OpenClawReaderError("refused", "OpenClaw reader does not serve this command");
}

/** One file of a skill tree to stage. */
export interface StagedFile {
	path: string;
	mode: number;
	bytes: Buffer;
}

/**
 * Stage a skill directory under `stage/<id>` for a `skills_install` request. Files are created
 * exclusively (never through a link) with plain modes. The caller keeps its own private copy: it
 * verifies the INSTALLED tree against that copy afterwards, so a staged tree altered by the gateway
 * side after staging yields a failed verification and a rollback, never a silently wrong install.
 */
function stageSkillTree(dir: string, id: string, files: readonly StagedFile[]): void {
	try {
		const root = path(dir, "stage", id);
		mkdirSync(root, { mode: 0o755 });
		for (const file of files) {
			const target = join(root, file.path);
			mkdirSync(join(target, ".."), { recursive: true, mode: 0o755 });
			writeFileSync(target, file.bytes, { flag: "wx", mode: file.mode & 0o111 ? 0o755 : 0o644 });
		}
	} catch {
		rmSync(path(dir, "stage", id), { recursive: true, force: true });
		throw new OpenClawReaderError("unavailable", "OpenClaw reader could not stage the skill");
	}
}

/** Install a skill through the reader (blocking). Resolves when the reader reports success. */
export function readerSkillInstallSync(
	dir: string,
	input: { agent: string; slug: string; files: readonly StagedFile[] },
	options: ReaderCallOptions = {},
): void {
	readerRequestSync(
		dir,
		{ op: "skills_install", agent: input.agent, slug: input.slug },
		options,
		(id) => {
			ensureExchangeDirectories(dir, false);
			stageSkillTree(dir, id, input.files);
		},
	);
}
