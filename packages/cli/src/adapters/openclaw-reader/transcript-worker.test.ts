import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { READER_ENV_VAR, READER_LIMITS, type ReaderLimits } from "./protocol";
import { directReaderExecutors, OpenClawReader, type ReaderExecutors } from "./service";
import { resetOpenClawTransportForTests } from "./transport";

/**
 * The reader serves transcript requests from one SDK process that stays up between requests.
 *
 * Almost all of a transcript read used to be the process starting (about 1.6 s importing the SDK and 1.4 s
 * loading its config; the read itself is 15 to 100 ms for an ordinary session), paid again for every
 * request. The SDK stub below logs each module load and each read with the process id, so a test can tell
 * one process from several.
 */

const idFor = (n: number) => n.toString(16).padStart(32, "0");

let root: string;
let dir: string;
let log: string;
let data: string;
let executors: (ReaderExecutors & { dispose?: () => void }) | undefined;
const saved = new Map<string, string | undefined>();

function sdkPackage(): void {
	const packageRoot = join(root, "home", ".local", "lib", "node_modules", "openclaw");
	mkdirSync(packageRoot, { recursive: true });
	writeFileSync(
		join(packageRoot, "package.json"),
		JSON.stringify({
			name: "openclaw",
			type: "module",
			exports: { "./plugin-sdk/session-transcript-runtime": "./session-transcript-runtime.js" },
		}),
	);
	writeFileSync(
		join(packageRoot, "session-transcript-runtime.js"),
		`import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
appendFileSync(${JSON.stringify(log)}, "load " + process.pid + "\\n");
function require_fd3(id) { writeFileSync(3, id === "rogue-id" ? '{"id":999999,"bytes":2,"rss":1}\\n[]' : "not a header\\n"); }
export async function readVisibleSessionTranscriptMessageEntries(params) {
  appendFileSync(${JSON.stringify(log)}, "read " + process.pid + " " + params.sessionId + "\\n");
  if (params.sessionId === "hang") {
    const grandchild = spawn("sleep", ["60"], { stdio: "ignore" });
    appendFileSync(${JSON.stringify(log)}, "grandchild " + grandchild.pid + "\\n");
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (params.sessionId === "slow") await new Promise((resolve) => setTimeout(resolve, 4000));
  if (params.sessionId === "noisy") {
    console.log('{"id":1,"bytes":3,"rss":1}');
    process.stderr.write("token=sk-secret-from-the-sdk\\n");
  }
  if (params.sessionId.startsWith("rogue")) require_fd3(params.sessionId);
  if (params.sessionId === "crash") process.exit(7);
  if (params.sessionId === "throw") throw new Error("boom");
  if (params.sessionId === "big") return [{ entryId: "big", message: { role: "assistant", content: "x".repeat(6 * 1024 * 1024) } }];
  const all = JSON.parse(readFileSync(${JSON.stringify(data)}, "utf8"));
  return (all[params.sessionId] ?? []).map((message) => ({ entryId: message.id, message }));
}
`,
	);
}

function setSession(sessionId: string, messages: Array<Record<string, unknown>>): void {
	const all = existsSync(data)
		? (JSON.parse(readFileSync(data, "utf8")) as Record<string, unknown>)
		: {};
	all[sessionId] = messages;
	writeFileSync(data, JSON.stringify(all));
}

function lines(kind: string): string[][] {
	return readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.startsWith(`${kind} `))
		.map((line) => line.split(" ").slice(1));
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

function newReader(
	limits: Partial<ReaderLimits> = {},
	worker: Record<string, number> = {},
): OpenClawReader {
	// Options for the worker go through the factory; a build without them ignores them.
	executors = (
		directReaderExecutors as unknown as (options?: {
			transcript?: Record<string, number>;
		}) => ReaderExecutors
	)({ transcript: worker });
	const reader = new OpenClawReader({ dir, limits, executors });
	reader.prepare();
	return reader;
}

let counter = 0;
async function read(reader: OpenClawReader, sessionId: string): Promise<Record<string, unknown>> {
	// The reader remembers the ids it answered: every request gets a fresh one.
	const id = idFor(++counter);
	const path = join(dir, "req", `${id}.json`);
	writeFileSync(
		`${path}.tmp`,
		JSON.stringify({
			v: 1,
			id,
			op: "transcript",
			agentId: "main",
			sessionId,
			sessionKey: `agent:main:${sessionId}`,
		}),
		{ mode: 0o600 },
	);
	renameSync(`${path}.tmp`, path);
	await reader.tick();
	return JSON.parse(readFileSync(join(dir, "res", `${id}.json`), "utf8")) as Record<
		string,
		unknown
	>;
}

const message = (id: string, text: string) => ({ id, role: "user", content: text });

beforeEach(() => {
	for (const key of ["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", READER_ENV_VAR])
		saved.set(key, process.env[key]);
	root = mkdtempSync(join(tmpdir(), "iforge-reader-worker-"));
	dir = join(root, "xchg");
	log = join(root, "sdk.log");
	data = join(root, "data.json");
	writeFileSync(log, "");
	mkdirSync(join(root, "home"));
	process.env.HOME = join(root, "home");
	process.env.PATH = "/usr/bin:/bin";
	delete process.env.OPENCLAW_STATE_DIR;
	process.env.OPENCLAW_CONFIG_PATH = join(root, "openclaw.json");
	delete process.env[READER_ENV_VAR];
	writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify({ gateway: { port: 1 } }));
	sdkPackage();
	setSession("alpha", [message("m1", "hello")]);
	setSession("beta", [message("m1", "other")]);
	counter = 0;
});

afterEach(() => {
	executors?.dispose?.();
	executors = undefined;
	resetOpenClawTransportForTests();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	rmSync(root, { recursive: true, force: true });
});

describe("one SDK process serves consecutive transcript reads", () => {
	it("loads the SDK once for several reads and returns each session's own entries", async () => {
		const reader = newReader();
		const first = await read(reader, "alpha");
		const second = await read(reader, "beta");
		const third = await read(reader, "alpha");
		for (const answer of [first, second, third])
			expect(answer).toMatchObject({ status: "ok", op: "transcript", code: 0 });
		expect(lines("load")).toHaveLength(1);
		expect(new Set(lines("read").map(([pid]) => pid)).size).toBe(1);
		expect(lines("read").map(([, session]) => session)).toEqual(["alpha", "beta", "alpha"]);
		const answer = JSON.parse(readFileSync(join(dir, "res", `${second.id}.out`), "utf8")) as Array<{
			message: { content: string };
		}>;
		expect(answer[0]?.message.content).toBe("other");
	});

	it("sees a session that changed between two reads", async () => {
		const reader = newReader();
		await read(reader, "alpha");
		setSession("alpha", [message("m1", "hello"), message("m2", "and again")]);
		const changed = await read(reader, "alpha");
		const entries = JSON.parse(
			readFileSync(join(dir, "res", `${changed.id}.out`), "utf8"),
		) as unknown[];
		expect(entries).toHaveLength(2);
		expect(lines("load")).toHaveLength(1);
	});

	it("starts a new process when the OpenClaw config changed, so a changed config is seen", async () => {
		const reader = newReader();
		await read(reader, "alpha");
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(1);
		const config = process.env.OPENCLAW_CONFIG_PATH ?? "";
		writeFileSync(config, JSON.stringify({ gateway: { port: 2 } }));
		const later = new Date(Date.now() + 5_000);
		utimesSync(config, later, later);
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(2);
	});

	it("does not keep a process older than its maximum age, whatever else changed", async () => {
		const reader = newReader({}, { maxAgeMs: 300 });
		await read(reader, "alpha");
		await new Promise((resolve) => setTimeout(resolve, 450));
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(2);
	});

	it("keeps the process between reads, and ends it after the idle time so an idle tenant holds no memory", async () => {
		const reader = newReader({}, { idleMs: 700 });
		await read(reader, "alpha");
		const [pid] = lines("load")[0] ?? [];
		const worker = Number(pid);
		expect(alive(worker)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(alive(worker)).toBe(true);
		await waitFor(() => !alive(worker), "the idle process to exit", 8_000);
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(2);
	});

	it("is stopped when the reader stops", async () => {
		const reader = newReader();
		await read(reader, "alpha");
		const worker = Number(lines("load")[0]?.[0]);
		expect(alive(worker)).toBe(true);
		executors?.dispose?.();
		await waitFor(() => !alive(worker), "the process to be stopped");
	});

	it("is stopped when the reader's serving loop ends", async () => {
		const reader = newReader();
		const stop = new AbortController();
		const running = reader.run(stop.signal);
		const id = idFor(500);
		const path = join(dir, "req", `${id}.json`);
		writeFileSync(
			`${path}.tmp`,
			JSON.stringify({
				v: 1,
				id,
				op: "transcript",
				agentId: "main",
				sessionId: "alpha",
				sessionKey: "k",
			}),
			{ mode: 0o600 },
		);
		renameSync(`${path}.tmp`, path);
		await waitFor(() => existsSync(join(dir, "res", `${id}.json`)), "the request to be served");
		const worker = Number(lines("load")[0]?.[0]);
		expect(alive(worker)).toBe(true);
		stop.abort();
		await running;
		await waitFor(() => !alive(worker), "the process to be stopped with the loop");
	});

	it("is stopped before a CLI operation runs, so the two never hold memory together", async () => {
		const bin = join(root, "bin");
		mkdirSync(bin);
		const seen = join(root, "worker-state-at-cli-start");
		const reader = newReader();
		await read(reader, "alpha");
		const worker = Number(lines("load")[0]?.[0]);
		expect(alive(worker)).toBe(true);
		// The CLI stub records what the worker was doing when the CLI started (R, S: running; Z: dead).
		writeFileSync(
			join(bin, "openclaw"),
			`#!/bin/sh\n# SIGKILL is delivered when the target is next scheduled: give it a moment, a live worker would not die by itself.\nfor i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do\nstate=$(sed -n 's/^State:[[:space:]]*\\(.\\).*/\\1/p' /proc/${worker}/status 2>/dev/null)\ncase "$state" in ""|Z) break;; esac\nsleep 0.05\ndone\necho "\${state:-gone}" > '${seen}'\nprintf '[]'\n`,
			{ mode: 0o755 },
		);
		process.env.PATH = `${bin}:/usr/bin:/bin`;
		const id = idFor(999);
		writeFileSync(join(dir, "req", `${id}.json`), JSON.stringify({ v: 1, id, op: "agents_list" }), {
			mode: 0o600,
		});
		await reader.tick();
		expect(JSON.parse(readFileSync(join(dir, "res", `${id}.json`), "utf8"))).toMatchObject({
			status: "ok",
		});
		expect(["gone", "Z"]).toContain(readFileSync(seen, "utf8").trim());
		await waitFor(() => !alive(worker), "the process to be reaped");
	});

	it("restarts the process after a large answer, so its memory is given back", async () => {
		const reader = newReader({}, { restartAfterBytes: 4 * 1024 * 1024 });
		await read(reader, "alpha");
		const small = Number(lines("load")[0]?.[0]);
		expect(alive(small)).toBe(true);
		const big = await read(reader, "big");
		expect(big).toMatchObject({ status: "ok" });
		const afterBig = Number(lines("load")[0]?.[0]);
		expect(afterBig).toBe(small);
		await waitFor(() => !alive(small), "the process to restart after the large answer");
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(2);
	});
});

describe("a failure ends the process and fails only its own request", () => {
	it("kills the whole process group on timeout and starts a fresh process for the next request", async () => {
		const reader = newReader({
			operationTimeoutMs: { ...READER_LIMITS.operationTimeoutMs, transcript: 1_500 },
		});
		const first = await read(reader, "alpha");
		expect(first).toMatchObject({ status: "ok" });
		const before = Number(lines("load")[0]?.[0]);
		const hung = await read(reader, "hang");
		expect(hung).toMatchObject({ status: "error", reason: "timeout" });
		const grandchild = Number(lines("grandchild")[0]?.[0]);
		await waitFor(() => !alive(before) && !alive(grandchild), "the timed-out process group to die");
		const next = await read(reader, "beta");
		expect(next).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
	}, 30_000);

	it("kills the process that crosses the output cap and serves the next request from a fresh one", async () => {
		const reader = newReader({ responseBytes: 1024 * 1024 });
		const big = await read(reader, "big");
		expect(big).toMatchObject({ status: "error", reason: "output_limit", bytes: 0 });
		expect(readFileSync(log, "utf8")).toContain("read");
		const worker = Number(lines("load")[0]?.[0]);
		await waitFor(() => !alive(worker), "the over-cap process to die");
		const next = await read(reader, "alpha");
		expect(next).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
	});

	it("reports the exit code of a process that dies mid-request, then starts afresh", async () => {
		const reader = newReader();
		await read(reader, "alpha");
		const crashed = await read(reader, "crash");
		expect(crashed).toMatchObject({ status: "error", reason: "exit", code: 7, bytes: 0 });
		const next = await read(reader, "alpha");
		expect(next).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
	});

	it("does not signal the process group of a process that already exited", async () => {
		// Its pid belongs to no one once it is reaped: a group kill by that number could hit a stranger.
		const reader = newReader();
		await read(reader, "alpha");
		const crashing = Number(lines("load")[0]?.[0]);
		const signalled: Array<[number, string | number | undefined]> = [];
		const original = process.kill;
		process.kill = ((pid: number, signal?: string | number) => {
			signalled.push([pid, signal]);
			return original.call(process, pid, signal as NodeJS.Signals);
		}) as typeof process.kill;
		try {
			const crashed = await read(reader, "crash");
			expect(crashed).toMatchObject({ status: "error", reason: "exit", code: 7 });
		} finally {
			process.kill = original;
		}
		expect(signalled.filter(([pid]) => pid === -crashing || pid === crashing)).toEqual([]);
	});

	it("reports exit 1 for a read that throws, as the one-shot helper did, then starts afresh", async () => {
		const reader = newReader();
		const thrown = await read(reader, "throw");
		expect(thrown).toMatchObject({ status: "error", reason: "exit", code: 1 });
		const next = await read(reader, "alpha");
		expect(next).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
	});

	it("keeps the missing-export exit code and never answers from a process that has none", async () => {
		writeFileSync(
			join(
				root,
				"home",
				".local",
				"lib",
				"node_modules",
				"openclaw",
				"session-transcript-runtime.js",
			),
			"export const somethingElse = 1;\n",
		);
		const reader = newReader();
		expect(await read(reader, "alpha")).toMatchObject({ status: "error", reason: "exit", code: 2 });
		expect(await read(reader, "alpha")).toMatchObject({ status: "error", reason: "exit", code: 2 });
	});
});

describe("the process never outlives the reader and survives nothing it should not", () => {
	it("exits on its own when the reader is killed outright, idle or in the middle of a read", async () => {
		for (const [label, session] of [
			["idle", "alpha"],
			["reading", "slow"],
		] as const) {
			writeFileSync(log, "");
			const host = join(root, `host-${label}.ts`);
			const workerModule = new URL("./transcript-worker.ts", import.meta.url).pathname;
			writeFileSync(
				host,
				`import { TranscriptWorker } from ${JSON.stringify(workerModule)};
const worker = new TranscriptWorker();
const params = (sessionId) => ({ agentId: "main", sessionId, sessionKey: "agent:main:" + sessionId });
const sink = { write: () => true };
await worker.transcript(params("alpha"), sink, 20000);
console.log("warm");
if (${JSON.stringify(session)} === "slow") worker.transcript(params("slow"), sink, 20000);
await new Promise(() => setInterval(() => {}, 1000));
`,
			);
			const reader = spawn(process.execPath, ["run", host], {
				env: process.env,
				stdio: ["ignore", "pipe", "inherit"],
			});
			await new Promise<void>((resolve, reject) => {
				reader.stdout?.on(
					"data",
					(chunk: Buffer) => chunk.toString().includes("warm") && resolve(),
				);
				reader.on("exit", () => reject(new Error("host exited early")));
			});
			if (session === "slow")
				await waitFor(
					() => lines("read").some(([, id]) => id === "slow"),
					"the slow read to start",
				);
			const worker = Number(lines("load")[0]?.[0]);
			expect(alive(worker)).toBe(true);
			process.kill(reader.pid ?? 0, "SIGKILL");
			await waitFor(
				() => !alive(worker),
				`the ${label} process to exit after SIGKILL of the reader`,
				8_000,
			);
		}
	}, 60_000);

	it("starts a new process when the old one died between requests", async () => {
		const reader = newReader();
		await read(reader, "alpha");
		const worker = Number(lines("load")[0]?.[0]);
		process.kill(worker, "SIGKILL");
		await waitFor(() => !alive(worker), "the process to die");
		expect(await read(reader, "alpha")).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
	});

	it("replaces the process when its resident size after a read is above the threshold", async () => {
		const reader = newReader({}, { restartAboveRssBytes: 1 });
		await read(reader, "alpha");
		await read(reader, "alpha");
		expect(lines("load")).toHaveLength(2);
	});

	it("takes the answer from descriptor 3 only: what the SDK prints elsewhere is never an answer", async () => {
		setSession("noisy", [message("m1", "quiet")]);
		const reader = newReader();
		const answer = await read(reader, "noisy");
		expect(answer).toMatchObject({ status: "ok", op: "transcript", code: 0 });
		const body = readFileSync(join(dir, "res", `${answer.id}.out`), "utf8");
		expect(JSON.parse(body)).toHaveLength(1);
		expect(body).not.toContain("sk-secret");
		expect(readFileSync(join(dir, "res", `${answer.id}.json`), "utf8")).not.toContain("sk-secret");
	});

	it("fails a request whose answer is not framed as promised, and serves the next from a fresh process", async () => {
		const reader = newReader();
		expect(await read(reader, "rogue")).toMatchObject({ status: "error", reason: "internal" });
		expect(await read(reader, "alpha")).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(2);
		// A header for some other request is not this request's answer either.
		expect(await read(reader, "rogue-id")).toMatchObject({ status: "error", reason: "internal" });
		expect(await read(reader, "beta")).toMatchObject({ status: "ok" });
		expect(lines("load")).toHaveLength(3);
	});
});
