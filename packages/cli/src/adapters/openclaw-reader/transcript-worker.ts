import { type ChildProcess, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type OpenClawChildInvocation, openClawSdkWorkerInvocation } from "../openclaw-command";
import type { ReaderExecutionResult, ReaderSink } from "./service";

/**
 * One OpenClaw SDK process that stays up between transcript reads (the reader's long-lived variant of
 * the one-shot helper, see OPENCLAW_SDK_WORKER_SOURCE in openclaw-command.ts).
 *
 * Almost all of a transcript read is the process starting (about 1.6 s importing the SDK and 1.4 s
 * loading its config); the read itself is 15 to 100 ms for an ordinary session. Reusing the process
 * turns a first sync of N sessions from about 5 s per read into about 4 s once plus 0.1 s per read.
 *
 * The guarantees of the one-shot helper stay:
 * - one request at a time, each with its own deadline; a deadline kills the process GROUP (the helper's
 *   own children included);
 * - the answer is streamed in the chunks the pipe delivers into the sink, never held here, and a sink
 *   that refuses (the output cap) or a failing sink kills the process;
 * - any failure (timeout, over-cap answer, crash, a protocol error, a read that throws) kills the process
 *   and fails only that request: the next request starts a fresh one;
 * - the process is the reader's own child with the helper's own environment: no key, and neither stdout
 *   nor stderr is read, so nothing the SDK prints is taken for an answer or can leak into a response.
 *
 * What a long-lived process adds, and how each is bounded:
 * - it never outlives the reader: it exits when its request pipe closes (the reader's death, however it
 *   happens), the reader kills it on shutdown, and it exits after `idleMs` without a request;
 * - memory: it is replaced after an answer larger than `restartAfterBytes` or when its resident size
 *   after a read exceeds `restartAboveRssBytes`, and `stop()` ends it before the reader runs an OpenClaw
 *   CLI operation, so it never coexists with a CLI child inside the reader's memory limit;
 * - freshness: every read opens the session's store again (a session written between two reads is seen),
 *   but the SDK captures the OpenClaw config once per process, so the process is replaced when
 *   `openclaw.json` changed (mtime, size or inode) and at the latest after `maxAgeMs`, which also bounds
 *   anything the stat cannot show (an included file, an environment value).
 */

export interface TranscriptWorkerOptions {
	/** Exit after this long without a request. */
	idleMs: number;
	/** Replace the process after this age, whatever else holds. */
	maxAgeMs: number;
	/** Replace the process after an answer of more than this many bytes. */
	restartAfterBytes: number;
	/** Replace the process when its resident size after a read exceeds this. */
	restartAboveRssBytes: number;
}

const MIB = 1024 * 1024;
export const TRANSCRIPT_WORKER_DEFAULTS: TranscriptWorkerOptions = {
	idleMs: 20_000,
	maxAgeMs: 5 * 60_000,
	restartAfterBytes: 2 * MIB,
	restartAboveRssBytes: 450 * MIB,
};

const KILL_GRACE_MS = 2_000;
/** The header line of an answer is a small JSON object. */
const HEADER_MAX_BYTES = 256;

export function killGroup(pid: number | undefined, fallback: () => void): void {
	try {
		if (pid !== undefined) process.kill(-pid, "SIGKILL");
		else fallback();
	} catch {
		fallback();
	}
}

/** What the SDK reads its config from: a stat of this file is the cheap "did the config change" check. */
function openClawConfigSignature(): string {
	const home = process.env.HOME ?? homedir();
	const path =
		process.env.OPENCLAW_CONFIG_PATH?.trim() ||
		join(process.env.OPENCLAW_STATE_DIR?.trim() || join(home, ".openclaw"), "openclaw.json");
	try {
		const stat = statSync(path);
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	} catch {
		return "missing";
	}
}

interface ActiveRequest {
	id: number;
	/** Parsed answer header: the byte count the payload must have. */
	expected?: number;
	rss?: number;
	received: number;
	header: Buffer[];
	headerBytes: number;
	onChunk(chunk: Buffer): void;
	onClose(code: number | null): void;
	onFailure(reason: "internal"): void;
}

interface LiveChild {
	child: ChildProcess;
	startedAt: number;
	signature: string;
	exited: boolean;
	active?: ActiveRequest;
}

export class TranscriptWorker {
	private readonly options: TranscriptWorkerOptions;
	private current: LiveChild | undefined;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private tail: Promise<unknown> = Promise.resolve();
	private nextId = 1;

	constructor(options: Partial<TranscriptWorkerOptions> = {}) {
		this.options = { ...TRANSCRIPT_WORKER_DEFAULTS, ...options };
	}

	/** True while a process is up (tests and the memory rule look at this). */
	get running(): boolean {
		return this.current !== undefined && !this.current.exited;
	}

	transcript(
		params: { agentId: string; sessionId: string; sessionKey: string },
		sink: ReaderSink,
		timeoutMs: number,
	): Promise<ReaderExecutionResult> {
		const run = this.tail.then(() => this.serve(params, sink, timeoutMs));
		this.tail = run.catch(() => undefined);
		return run;
	}

	/** End the process now (before an OpenClaw CLI operation, and when the reader stops). */
	stop(): void {
		this.clearIdle();
		const live = this.current;
		if (live) this.kill(live);
	}

	private clearIdle(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private kill(live: LiveChild): void {
		if (this.current === live) this.current = undefined;
		killGroup(live.child.pid, () => live.child.kill("SIGKILL"));
	}

	private spawnChild(invocation: OpenClawChildInvocation, signature: string): LiveChild {
		const child = spawn(invocation.command, invocation.args, {
			// stdin: requests. fd 3: answers. stdout and stderr are never read.
			stdio: ["pipe", "ignore", "ignore", "pipe"],
			env: invocation.env,
			cwd: invocation.cwd,
			// Its own process group, so a deadline kills the whole tree.
			detached: true,
		});
		const live: LiveChild = { child, startedAt: Date.now(), signature, exited: false };
		const answers = child.stdio[3];
		answers?.on("data", (chunk: Buffer) => live.active?.onChunk(chunk));
		answers?.on("error", () => live.active?.onFailure("internal"));
		// A write to a child that is gone must not take the reader down.
		child.stdin?.on("error", () => {});
		child.on("error", () => {
			live.exited = true;
			if (this.current === live) this.current = undefined;
			live.active?.onClose(null);
		});
		child.on("close", (code) => {
			live.exited = true;
			if (this.current === live) this.current = undefined;
			live.active?.onClose(code);
		});
		// The reader's event loop is not held open by an idle helper.
		child.unref();
		(child.stdio[3] as { unref?: () => void } | null)?.unref?.();
		(child.stdin as { unref?: () => void } | null)?.unref?.();
		return live;
	}

	private async serve(
		params: { agentId: string; sessionId: string; sessionKey: string },
		sink: ReaderSink,
		timeoutMs: number,
	): Promise<ReaderExecutionResult> {
		this.clearIdle();
		let invocation: OpenClawChildInvocation | null;
		try {
			invocation = openClawSdkWorkerInvocation();
		} catch {
			return { outcome: "spawn_failed", code: null };
		}
		// No transcript SDK export: the helper's own "missing export" exit code.
		if (!invocation) return { outcome: "exit", code: 2 };
		const signature = openClawConfigSignature();
		let live = this.current;
		if (
			live &&
			(live.exited ||
				live.signature !== signature ||
				Date.now() - live.startedAt > this.options.maxAgeMs)
		) {
			this.kill(live);
			live = undefined;
		}
		if (!live) {
			try {
				live = this.spawnChild(invocation, signature);
			} catch {
				return { outcome: "spawn_failed", code: null };
			}
			this.current = live;
		}
		return this.ask(live, params, sink, timeoutMs);
	}

	private ask(
		live: LiveChild,
		params: { agentId: string; sessionId: string; sessionKey: string },
		sink: ReaderSink,
		timeoutMs: number,
	): Promise<ReaderExecutionResult> {
		return new Promise((resolveResult) => {
			const active: ActiveRequest = {
				id: this.nextId++,
				received: 0,
				header: [],
				headerBytes: 0,
				onChunk: () => {},
				onClose: () => {},
				onFailure: () => {},
			};
			let failure: "timeout" | "output_limit" | "internal" | undefined;
			let settled = false;
			let grace: ReturnType<typeof setTimeout> | undefined;
			const finish = (result: ReaderExecutionResult, keep: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				if (grace) clearTimeout(grace);
				live.active = undefined;
				if (keep && !live.exited && this.current === live) this.armIdle(live);
				// A child that already exited is reaped: its pid may belong to a stranger by now.
				else if (!live.exited) this.kill(live);
				resolveResult(result);
			};
			const fail = (reason: "timeout" | "output_limit" | "internal") => {
				if (failure || settled) return;
				failure = reason;
				this.kill(live);
				// A descendant that escaped the group could hold the pipe open: stop waiting for it.
				grace = setTimeout(() => finish({ outcome: reason, code: null }, false), KILL_GRACE_MS);
			};
			const deadline = setTimeout(() => fail("timeout"), timeoutMs);
			const complete = () => {
				if (active.expected === undefined || active.received !== active.expected) return;
				const restart =
					active.expected > this.options.restartAfterBytes ||
					(active.rss ?? 0) > this.options.restartAboveRssBytes;
				finish({ outcome: "ok", code: 0 }, !restart);
			};
			const payload = (chunk: Buffer) => {
				if (chunk.length === 0) return;
				if (active.expected === undefined || active.received + chunk.length > active.expected)
					return fail("internal");
				active.received += chunk.length;
				try {
					if (!sink.write(chunk)) return fail("output_limit");
				} catch {
					// The response file cannot be written (disk full, directory gone): stop the process.
					return fail("internal");
				}
			};
			active.onChunk = (chunk) => {
				if (failure || settled) return;
				if (active.expected === undefined) {
					active.header.push(chunk);
					active.headerBytes += chunk.length;
					const joined = Buffer.concat(active.header, active.headerBytes);
					const newline = joined.indexOf(10);
					if (newline < 0) {
						if (joined.length > HEADER_MAX_BYTES) fail("internal");
						return;
					}
					const header = parseHeader(joined.subarray(0, newline).toString("utf8"), active.id);
					if (!header) return fail("internal");
					active.expected = header.bytes;
					active.rss = header.rss;
					active.header = [];
					payload(joined.subarray(newline + 1));
				} else payload(chunk);
				if (!failure && !settled) complete();
			};
			active.onFailure = () => fail("internal");
			active.onClose = (code) => {
				if (failure) return finish({ outcome: failure, code: null }, false);
				// A process that closes before its answer is complete is a crash or a throw: report its exit
				// code as the one-shot helper did. A clean exit mid-request is a protocol error.
				finish(code === 0 ? { outcome: "internal", code: null } : { outcome: "exit", code }, false);
			};
			live.active = active;
			try {
				live.child.stdin?.write(`${JSON.stringify({ id: active.id, params })}\n`);
			} catch {
				fail("internal");
			}
		});
	}

	private armIdle(live: LiveChild): void {
		this.clearIdle();
		this.idleTimer = setTimeout(() => {
			if (this.current === live && !live.active) this.kill(live);
		}, this.options.idleMs);
		this.idleTimer.unref?.();
	}
}

function parseHeader(text: string, id: number): { bytes: number; rss: number } | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (!value || typeof value !== "object") return undefined;
		const bytes = Reflect.get(value, "bytes");
		const rss = Reflect.get(value, "rss");
		if (Reflect.get(value, "id") !== id) return undefined;
		if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return undefined;
		return { bytes, rss: typeof rss === "number" && Number.isFinite(rss) ? rss : 0 };
	} catch {
		return undefined;
	}
}
