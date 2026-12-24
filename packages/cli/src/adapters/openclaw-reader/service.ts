import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { log } from "../../serve/log";
import { openClawCliInvocation, safeOpenClawErrorText } from "../openclaw-command";
import {
	assertExchangeDirectory,
	ExchangeFileSink,
	ExchangeFsError,
	ensureExchangeDirectories,
	exchangeFileExists,
	exchangeOwnerUid,
	listExchangeDirectory,
	readExchangeFile,
	removeExchangeEntry,
	validateStageTree,
	writeExchangeFileAtomic,
} from "./exchange-fs";
import { ReaderHeartbeat } from "./heartbeat";
import {
	EMPTY_SHA256,
	encodeResponseMeta,
	parseReaderRequest,
	READER_ENV_VAR,
	READER_LIMITS,
	READER_PROTOCOL_VERSION,
	READER_REQUEST_ID,
	READER_SUBDIRECTORIES,
	type ReaderFailureReason,
	type ReaderLimits,
	type ReaderOperation,
	ReaderProtocolError,
	type ReaderRequest,
	type ReaderResponseMeta,
} from "./protocol";
import { killGroup, TranscriptWorker, type TranscriptWorkerOptions } from "./transcript-worker";
import { forceDirectOpenClawTransport } from "./transport";

/**
 * The keyless OpenClaw reader (`iforge openclaw-reader run`).
 *
 * It runs in the gateway's PID and network namespaces, holds no sync key, and serves exactly four
 * fixed operations (see protocol.ts for the wire format and the limits). It always runs the
 * OpenClaw executors DIRECTLY: it is the one process that must never route through the reader
 * transport, even though its own environment carries `IFORGE_OPENCLAW_READER_DIR`.
 *
 * Streaming: a child's output goes to a temp file in 64 KiB chunks and is never accumulated in
 * memory; a child that crosses the output cap is killed. Requests are served one at a time.
 */

export type ReaderOutcome =
	| "ok"
	| "exit"
	| "timeout"
	| "output_limit"
	| "spawn_failed"
	| "internal";

export interface ReaderExecutionResult {
	outcome: ReaderOutcome;
	/** The child's exit code when it exited on its own. */
	code: number | null;
	/** OpenClaw's own fixed diagnostic, when one was recognized. */
	detail?: string;
}

export interface ReaderSink {
	write(chunk: Buffer): boolean;
}

export interface ReaderExecutors {
	cli(args: string[], sink: ReaderSink, timeoutMs: number): Promise<ReaderExecutionResult>;
	transcript(
		params: { agentId: string; sessionId: string; sessionKey: string },
		sink: ReaderSink,
		timeoutMs: number,
	): Promise<ReaderExecutionResult>;
	/** Stop whatever the executors keep running between requests (the reader is stopping). */
	dispose?(): void;
}

interface CaptureSpec {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	cwd?: string;
	/** 1 = stdout (CLI calls); 3 = the SDK helper's result pipe. */
	captureFd: 1 | 3;
}

const HEAD_BYTES = 4096;
const KILL_GRACE_MS = 2_000;

/** Run a child, stream the captured descriptor into `sink`, and bound time and output. */
export function captureToSink(
	spec: CaptureSpec,
	sink: ReaderSink,
	timeoutMs: number,
): Promise<ReaderExecutionResult> {
	return new Promise((resolveResult) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(spec.command, spec.args, {
				stdio:
					spec.captureFd === 1
						? ["ignore", "pipe", "pipe"]
						: ["ignore", "ignore", "ignore", "pipe"],
				env: spec.env,
				cwd: spec.cwd,
				// Its own process group, so a timeout kills the whole tree, not only the launcher.
				detached: true,
			});
		} catch {
			resolveResult({ outcome: "spawn_failed", code: null });
			return;
		}
		const heads: Buffer[] = [];
		let headBytes = 0;
		const keepHead = (chunk: Buffer) => {
			if (headBytes >= HEAD_BYTES) return;
			const part = chunk.subarray(0, HEAD_BYTES - headBytes);
			heads.push(Buffer.from(part));
			headBytes += part.length;
		};
		let failure: "timeout" | "output_limit" | "internal" | undefined;
		let settled = false;
		const finish = (result: ReaderExecutionResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			clearTimeout(grace);
			resolveResult(result);
		};
		let grace: ReturnType<typeof setTimeout> | undefined;
		const kill = (reason: "timeout" | "output_limit" | "internal") => {
			if (failure) return;
			failure = reason;
			killGroup(child.pid, () => child.kill("SIGKILL"));
			// A descendant that escaped the group could hold the pipes open: stop waiting for it.
			grace = setTimeout(() => {
				for (const stream of child.stdio) stream?.destroy?.();
				finish({ outcome: reason, code: null });
			}, KILL_GRACE_MS);
		};
		const deadline = setTimeout(() => kill("timeout"), timeoutMs);
		const captured = child.stdio[spec.captureFd];
		captured?.on("data", (chunk: Buffer) => {
			if (failure) return;
			if (spec.captureFd === 1) keepHead(chunk);
			try {
				if (!sink.write(chunk)) kill("output_limit");
			} catch {
				// The response file cannot be written (disk full, directory gone): stop the child.
				kill("internal");
			}
		});
		if (spec.captureFd === 1) child.stderr?.on("data", (chunk: Buffer) => keepHead(chunk));
		child.on("error", () => finish({ outcome: "spawn_failed", code: null }));
		child.on("close", (code) => {
			if (failure) return finish({ outcome: failure, code: null });
			if (code === 0) return finish({ outcome: "ok", code: 0 });
			finish({
				outcome: "exit",
				code,
				detail: safeOpenClawErrorText(Buffer.concat(heads).toString("utf8")),
			});
		});
	});
}

/**
 * The real executors. CLI operations run as one process each. Transcript reads are served by one SDK
 * process that stays up between requests (transcript-worker.ts); it is ended before every CLI operation
 * (a CLI child needs about 430 MiB and the reader's whole limit is 1 GiB), after `idleMs`, and by
 * `dispose()`.
 */
export function directReaderExecutors(
	options: { transcript?: Partial<TranscriptWorkerOptions> } = {},
): ReaderExecutors {
	const worker = new TranscriptWorker(options.transcript);
	return {
		cli: (args, sink, timeoutMs) => {
			worker.stop();
			try {
				return captureToSink({ ...openClawCliInvocation(args), captureFd: 1 }, sink, timeoutMs);
			} catch {
				// No installed OpenClaw CLI to run.
				return Promise.resolve<ReaderExecutionResult>({ outcome: "spawn_failed", code: null });
			}
		},
		transcript: (params, sink, timeoutMs) => worker.transcript(params, sink, timeoutMs),
		dispose: () => worker.stop(),
	};
}

export interface OpenClawReaderOptions {
	/** The exchange directory (an absolute path). */
	dir: string;
	limits?: Partial<ReaderLimits>;
	executors?: ReaderExecutors;
	/** Clock for stale-file sweeps; tests inject one. */
	now?: () => number;
	/** The uid every exchange entry must belong to (defaults to the running user). */
	ownerUid?: number;
	/**
	 * The liveness heartbeat (heartbeat.ts) the serving loop declares its progress to. Only `run()`
	 * uses it: a reader driven tick by tick (tests, tooling) writes nothing.
	 */
	heartbeat?: ReaderHeartbeat;
}

const FAILURE_FOR_OUTCOME: Record<Exclude<ReaderOutcome, "ok">, ReaderFailureReason> = {
	exit: "exit",
	timeout: "timeout",
	output_limit: "output_limit",
	spawn_failed: "spawn_failed",
	internal: "internal",
};

export class OpenClawReader {
	private readonly root: string;
	private readonly limits: ReaderLimits;
	private readonly executors: ReaderExecutors;
	private readonly now: () => number;
	private readonly uid: number | undefined;
	private readonly heartbeat: ReaderHeartbeat | undefined;
	private readonly answered = new Set<string>();
	private lastSweep = 0;

	constructor(options: OpenClawReaderOptions) {
		if (!isAbsolute(options.dir)) throw new Error(`${READER_ENV_VAR} must be an absolute path`);
		this.root = resolve(options.dir);
		this.limits = { ...READER_LIMITS, ...options.limits };
		this.executors = options.executors ?? directReaderExecutors();
		this.now = options.now ?? Date.now;
		this.uid = options.ownerUid ?? exchangeOwnerUid();
		this.heartbeat = options.heartbeat;
	}

	private path(...parts: string[]): string {
		return join(this.root, ...parts);
	}

	/** Create (if needed) and check the exchange directories. Throws if any is not a real directory. */
	prepare(): void {
		ensureExchangeDirectories(this.root, true);
	}

	private checkDirectories(): void {
		assertExchangeDirectory(this.root, this.uid);
		for (const name of READER_SUBDIRECTORIES) assertExchangeDirectory(this.path(name), this.uid);
	}

	/** Remove entries older than the stale age. Bounded in both entries inspected and removed. */
	sweep(): number {
		let removed = 0;
		for (const name of READER_SUBDIRECTORIES) {
			for (const entry of listExchangeDirectory(this.path(name), this.limits.sweepMaxInspected)) {
				if (removed >= this.limits.sweepMaxRemovals) return removed;
				if (this.now() - entry.mtimeMs <= this.limits.staleAgeMs) continue;
				removeExchangeEntry(entry.path);
				removed += 1;
			}
		}
		return removed;
	}

	/** Serve the pending requests once, oldest first. Returns how many were answered. */
	async tick(): Promise<number> {
		this.checkDirectories();
		const now = this.now();
		if (now - this.lastSweep >= this.limits.sweepIntervalMs) {
			this.lastSweep = now;
			this.sweep();
		}
		const pending = listExchangeDirectory(this.path("req"), this.limits.tickMaxRequests * 4)
			.flatMap((entry) => {
				const match = /^([0-9a-f]{32})\.json$/.exec(entry.name);
				return match?.[1] && READER_REQUEST_ID.test(match[1])
					? [{ id: match[1], mtimeMs: entry.mtimeMs }]
					: [];
			})
			.sort((left, right) => left.mtimeMs - right.mtimeMs)
			.slice(0, this.limits.tickMaxRequests);
		let served = 0;
		for (const { id } of pending) {
			await this.serve(id);
			served += 1;
		}
		return served;
	}

	/**
	 * Serve requests until `signal` aborts. With a heartbeat, the loop declares before each step how
	 * long the step may take (see heartbeat.ts): a tick's own work, an operation (its deadline plus
	 * the kill grace, declared in `execute`), the idle poll. The heartbeat's timer refreshes its file
	 * only inside those bounds and after an iteration that did not throw.
	 */
	async run(signal: AbortSignal): Promise<void> {
		this.prepare();
		const heartbeat = this.heartbeat;
		heartbeat?.start();
		log.info("openclaw_reader.started", { dir: this.root });
		let lastError = "";
		try {
			while (!signal.aborted) {
				heartbeat?.expect("tick", 0);
				try {
					await this.tick();
					lastError = "";
					heartbeat?.iterationSucceeded();
				} catch (error) {
					const message = error instanceof Error ? error.message : "reader tick failed";
					if (message !== lastError) log.error("openclaw_reader.tick_failed", { error: message });
					lastError = message;
					heartbeat?.iterationFailed();
				}
				heartbeat?.expect("idle", this.limits.pollIntervalMs);
				await sleep(this.limits.pollIntervalMs, undefined, { signal }).catch(() => {});
			}
		} finally {
			heartbeat?.stop();
			this.executors.dispose?.();
		}
		log.info("openclaw_reader.stopped");
	}

	private remember(id: string): void {
		this.answered.add(id);
		if (this.answered.size > 1024) {
			const oldest = this.answered.values().next().value;
			if (oldest !== undefined) this.answered.delete(oldest);
		}
	}

	private async serve(id: string): Promise<void> {
		const requestPath = this.path("req", `${id}.json`);
		const started = this.now();
		let op: ReaderOperation = "agents_list";
		try {
			if (this.answered.has(id) || exchangeFileExists(this.path("res", `${id}.json`))) return;
			this.remember(id);
			let request: ReaderRequest;
			try {
				const body = readExchangeFile(requestPath, this.limits.requestBytes, this.uid);
				op = operationHint(body);
				request = parseReaderRequest(id, body.toString("utf8"));
			} catch (error) {
				this.respondError(id, op, requestFailure(error), null);
				return;
			}
			op = request.op;
			await this.execute(id, request);
		} catch (error) {
			log.error("openclaw_reader.request_failed", {
				op,
				error: error instanceof Error ? error.message : "unknown",
			});
			try {
				this.respondError(id, op, "internal", null);
			} catch {
				// Nothing more can be done for this request; the sweep removes its leftovers.
			}
		} finally {
			removeExchangeEntry(requestPath);
			removeExchangeEntry(this.path("stage", id));
			log.debug("openclaw_reader.served", { op, ms: this.now() - started });
		}
	}

	private async execute(id: string, request: ReaderRequest): Promise<void> {
		const timeoutMs = this.limits.operationTimeoutMs[request.op];
		let args: string[] | undefined;
		switch (request.op) {
			case "agents_list":
				args = ["agents", "list", "--json"];
				break;
			case "sessions_list":
				args = [
					"sessions",
					"--json",
					...(request.agent ? ["--agent", request.agent] : ["--all-agents"]),
					"--limit",
					"all",
				];
				break;
			case "skills_install": {
				const staged = this.path("stage", id);
				try {
					validateStageTree(
						staged,
						{
							entries: this.limits.stageEntries,
							files: this.limits.stageFiles,
							fileBytes: this.limits.stageFileBytes,
							totalBytes: this.limits.stageTotalBytes,
							depth: this.limits.stageDepth,
							nameBytes: this.limits.stageNameBytes,
						},
						this.uid,
					);
				} catch (error) {
					if (!(error instanceof ExchangeFsError)) throw error;
					this.respondError(id, request.op, "refused", null);
					return;
				}
				args = [
					"skills",
					"install",
					staged,
					"--agent",
					request.agent,
					"--as",
					request.slug,
					"--force",
				];
				break;
			}
			case "transcript":
				break;
		}
		const sink = new ExchangeFileSink(this.path("res", `${id}.out`), this.limits.responseBytes);
		let result: ReaderExecutionResult;
		// The executor's own deadline kills the child and gives up on its pipes after KILL_GRACE_MS, so
		// an operation that has not settled by then is a hung loop, not a slow read.
		this.heartbeat?.expect(request.op, timeoutMs + KILL_GRACE_MS);
		try {
			result =
				request.op === "transcript"
					? await this.executors.transcript(
							{
								agentId: request.agentId,
								sessionId: request.sessionId,
								sessionKey: request.sessionKey,
							},
							sink,
							timeoutMs,
						)
					: await this.executors.cli(args ?? [], sink, timeoutMs);
		} catch (error) {
			sink.discard();
			throw error;
		}
		if (result.outcome !== "ok") {
			sink.discard();
			this.respondError(
				id,
				request.op,
				FAILURE_FOR_OUTCOME[result.outcome],
				result.code,
				result.detail,
			);
			return;
		}
		const { bytes, sha256 } = sink.commit();
		this.writeMeta({
			v: READER_PROTOCOL_VERSION,
			id,
			op: request.op,
			status: "ok",
			code: 0,
			reason: null,
			bytes,
			sha256,
		});
	}

	private respondError(
		id: string,
		op: ReaderOperation,
		reason: ReaderFailureReason,
		code: number | null,
		detail?: string,
	): void {
		this.writeMeta({
			v: READER_PROTOCOL_VERSION,
			id,
			op,
			status: "error",
			code: code !== null && code >= 0 && code <= 255 ? code : null,
			reason,
			bytes: 0,
			sha256: EMPTY_SHA256,
			...(detail ? { detail } : {}),
		});
	}

	private writeMeta(meta: ReaderResponseMeta): void {
		writeExchangeFileAtomic(this.path("res", `${meta.id}.json`), encodeResponseMeta(meta));
	}
}

function requestFailure(error: unknown): ReaderFailureReason {
	if (error instanceof ReaderProtocolError) return error.reason;
	return "invalid_request";
}

/** Best effort at the op named in an unparsed body, so an error response can name it. */
function operationHint(body: Buffer): ReaderOperation {
	try {
		const value: unknown = JSON.parse(body.toString("utf8"));
		const op = value && typeof value === "object" ? Reflect.get(value, "op") : undefined;
		if (op === "sessions_list" || op === "transcript" || op === "skills_install") return op;
	} catch {
		// Not JSON: the request is refused below.
	}
	return "agents_list";
}

/**
 * `iforge openclaw-reader run`: serve until SIGTERM or SIGINT. The service writes its liveness
 * heartbeat (heartbeat.ts) unless told `heartbeat: null`; a caller may pass its own.
 */
export async function runOpenClawReaderCommand(
	env: NodeJS.ProcessEnv = process.env,
	stopSignal?: AbortSignal,
	options: { heartbeat?: ReaderHeartbeat | null } = {},
): Promise<void> {
	const dir = env[READER_ENV_VAR]?.trim();
	if (!dir) throw new Error(`${READER_ENV_VAR} is not set`);
	if (!isAbsolute(dir)) throw new Error(`${READER_ENV_VAR} must be an absolute path`);
	// This process must read OpenClaw state itself. Its own environment names a reader directory,
	// which the daemon's transport would otherwise honor.
	forceDirectOpenClawTransport();
	const heartbeat =
		options.heartbeat === null ? undefined : (options.heartbeat ?? new ReaderHeartbeat());
	const reader = new OpenClawReader({ dir, heartbeat });
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	stopSignal?.addEventListener("abort", stop, { once: true });
	try {
		await reader.run(controller.signal);
	} finally {
		process.off("SIGTERM", stop);
		process.off("SIGINT", stop);
	}
}
