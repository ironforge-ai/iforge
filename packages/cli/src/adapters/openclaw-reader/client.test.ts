import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarSkillDir } from "../../lib/tar";
import { OpenClawAdapter } from "../openclaw";
import { runOpenClawCommand, runOpenClawSdkCommand } from "../openclaw-command";
import {
	listOpenClawAgentWorkspaces,
	resolveOpenClawAgentWorkspaceAsync,
} from "../openclaw-workspace";
import { discoverAgentProfiles } from "../profiles";
import { overrideReaderLimitsForTests, readerRequestForCliArgs, readerRequestSync } from "./client";
import { EMPTY_SHA256, READER_ENV_VAR, READER_LIMITS } from "./protocol";
import { OpenClawReaderError, resetOpenClawTransportForTests } from "./transport";

/**
 * The daemon side of the reader exchange, end to end: a REAL `iforge openclaw-reader run` child
 * process serves the exchange directory while this process plays the daemon (the synchronous
 * call sites block this process's event loop, so the reader cannot share it).
 */

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const INDEX = join(import.meta.dir, "..", "..", "index.ts");

let root: string;
let dir: string;
let bin: string;
let log: string;
let home: string;
let reader: ChildProcess | undefined;
const saved = new Map<string, string | undefined>();
const ENV_KEYS = [
	"HOME",
	"PATH",
	"OPENCLAW_STATE_DIR",
	"OPENCLAW_CONFIG_PATH",
	"OPENCLAW_AGENT_ID",
	"IFORGE_AUTH_TOKEN",
	"IFORGE_NO_AUTO_UPDATE",
	READER_ENV_VAR,
];

function stub(body: string): void {
	const path = join(bin, "openclaw");
	writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${body}\n`);
	chmodSync(path, 0o755);
}

function calls(): string[] {
	return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

/** Poll until `condition` holds; fail with `what` after `timeoutMs` (a condition, never a fixed sleep). */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function startReader(): Promise<void> {
	// Never two readers on one exchange directory: they would both answer the same request.
	if (reader && reader.exitCode === null) return;
	reader = spawn(process.execPath, ["run", INDEX, "openclaw-reader", "run"], {
		env: {
			...process.env,
			[READER_ENV_VAR]: dir,
			IFORGE_NO_AUTO_UPDATE: "1",
			IFORGE_NO_UPDATE_CHECK: "1",
		},
		stdio: ["ignore", "ignore", "ignore"],
	});
	for (let attempt = 0; attempt < 100 && !existsSync(join(dir, "req")); attempt++)
		await new Promise((resolve) => setTimeout(resolve, 100));
	if (!existsSync(join(dir, "req"))) throw new Error("the reader did not start");
}

async function stopReader(): Promise<void> {
	const child = reader;
	reader = undefined;
	if (!child || child.exitCode !== null) return;
	child.kill("SIGTERM");
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve();
		}, 5_000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

beforeAll(async () => {
	for (const key of ENV_KEYS) saved.set(key, process.env[key]);
	root = mkdtempSync(join(tmpdir(), "iforge-reader-client-"));
	dir = join(root, "xchg");
	bin = join(root, "bin");
	log = join(root, "calls.log");
	home = join(root, "home");
	mkdirSync(bin);
	mkdirSync(join(home, ".openclaw", "agents", "main", "agent"), { recursive: true });
	process.env.HOME = home;
	process.env.PATH = `${bin}:/usr/bin:/bin`;
	delete process.env.OPENCLAW_STATE_DIR;
	delete process.env.OPENCLAW_CONFIG_PATH;
	delete process.env.OPENCLAW_AGENT_ID;
	process.env[READER_ENV_VAR] = dir;
	stub("exit 1");
	await startReader();
}, 30_000);

afterAll(async () => {
	await stopReader();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	process.env[READER_ENV_VAR] = dir;
	rmSync(log, { force: true });
});

afterEach(() => {
	overrideReaderLimitsForTests(undefined);
	resetOpenClawTransportForTests();
	process.env[READER_ENV_VAR] = dir;
});

function leftovers(): string[] {
	return ["req", "res", "stage"].flatMap((name) =>
		readdirSync(join(dir, name)).map((entry) => `${name}/${entry}`),
	);
}

describe("the transport seam", () => {
	it("serves runOpenClawCommand through the reader instead of spawning in this process", async () => {
		stub(`printf '%s' '[{"id":"main","workspace":"/w"}]'`);
		const output = await runOpenClawCommand(["agents", "list", "--json"], {
			timeout: 15_000,
			maxBuffer: 1024 * 1024,
		});
		expect(output).toBe('[{"id":"main","workspace":"/w"}]');
		expect(calls()).toEqual(["agents list --json"]);
		expect(leftovers()).toEqual([]);
	});

	it("raises the 15 s workspace deadline on the reader path only", () => {
		expect(
			READER_LIMITS.operationTimeoutMs.agents_list + READER_LIMITS.clientSlackMs,
		).toBeGreaterThan(15_000);
	});

	it("passes the exact sessions argument vectors and refuses every other command", async () => {
		stub(`printf '%s' '{"sessions":[]}'`);
		await runOpenClawCommand(["sessions", "--json", "--all-agents", "--limit", "all"], {
			maxBuffer: 1024 * 1024,
		});
		await runOpenClawCommand(["sessions", "--json", "--agent", "work", "--limit", "all"], {
			maxBuffer: 1024 * 1024,
		});
		expect(calls()).toEqual([
			"sessions --json --all-agents --limit all",
			"sessions --json --agent work --limit all",
		]);
		for (const args of [
			["--version"],
			["sessions", "--help"],
			["gateway", "call", "chat.history", "--params", "{}", "--json"],
			["skills", "install", "/x", "--agent", "main", "--as", "s", "--force"],
			["sessions", "--json", "--agent", "../x", "--limit", "all"],
			["sessions", "--json", "--all-agents", "--limit", "5"],
			["agents", "list"],
		]) {
			expect(() => readerRequestForCliArgs(args)).toThrow(OpenClawReaderError);
			await expect(runOpenClawCommand(args, { maxBuffer: 1024 })).rejects.toBeInstanceOf(
				OpenClawReaderError,
			);
		}
		expect(calls()).toHaveLength(2);
	});

	it("serves the SDK transcript read without naming a path", async () => {
		const packageRoot = join(home, ".local", "lib", "node_modules", "openclaw");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: "openclaw",
				type: "module",
				exports: { "./plugin-sdk/session-transcript-runtime": "./t.js" },
			}),
		);
		writeFileSync(
			join(packageRoot, "t.js"),
			`export async function readVisibleSessionTranscriptMessageEntries(p) { return [{ entryId: "e", message: { role: "user", content: p.sessionId } }]; }`,
		);
		const output = await runOpenClawSdkCommand(
			"/nonexistent/sdk.js",
			{ agentId: "main", sessionId: "sess-9", sessionKey: "agent:main:main" },
			{ timeout: 120_000, maxBuffer: 1024 * 1024 },
		);
		expect(JSON.parse(output)).toEqual([
			{ entryId: "e", message: { role: "user", content: "sess-9" } },
		]);
		rmSync(packageRoot, { recursive: true, force: true });
	});

	it("serves the synchronous workspace roster through the reader", () => {
		stub(`printf '%s' '[{"id":"main","workspace":"/w/main"}]'`);
		expect(listOpenClawAgentWorkspaces()).toEqual([{ id: "main", workspace: "/w/main" }]);
		expect(calls()).toEqual(["agents list --json"]);
	});

	it("serves the async workspace and the profile roster through the reader", async () => {
		stub(`printf '%s' '[{"id":"main","workspace":"/w/main"},{"id":"work","workspace":"/w/work"}]'`);
		expect(await resolveOpenClawAgentWorkspaceAsync("work")).toBe("/w/work");
		const discovery = await discoverAgentProfiles(new OpenClawAdapter());
		expect(discovery.complete).toBe(true);
		expect(discovery.profiles.map((profile) => profile.upstreamKey)).toEqual(["main", "work"]);
	});

	it("keeps the daemon-side failure readable and closed when the reader refuses", async () => {
		stub(
			`printf '%s\\n' '{"ok":false,"error":{"message":"OpenClaw config could not be read: x"}}'\nexit 1`,
		);
		expect(() => listOpenClawAgentWorkspaces()).toThrow(
			/OpenClaw workspace resolution requires `openclaw agents list --json`.*exit 1: OpenClaw config could not be read/,
		);
		const error = await runOpenClawCommand(["agents", "list", "--json"], {
			maxBuffer: 1024,
		}).then(
			() => null,
			(failure: unknown) => failure,
		);
		expect(error).toBeInstanceOf(OpenClawReaderError);
		expect((error as OpenClawReaderError).failure).toBe("failed");
		expect((error as OpenClawReaderError).exitCode).toBe(1);
	});

	it("rejects an output larger than the caller's own budget", async () => {
		stub(`head -c 5000 /dev/zero | tr '\\0' 'a'`);
		await expect(
			runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1000 }),
		).rejects.toMatchObject({ failure: "too_large" });
		expect(leftovers()).toEqual([]);
	});
});

describe("the daemon never depends on the reader being well behaved", () => {
	it("fails (never succeeds empty, never spawns) when no reader answers", async () => {
		await stopReader();
		overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 500);
		stub(`printf '%s' '[{"id":"main","workspace":"/w"}]'`);
		await expect(
			runOpenClawCommand(["agents", "list", "--json"], { timeout: 15_000, maxBuffer: 1024 }),
		).rejects.toMatchObject({ failure: "timeout" });
		expect(calls()).toEqual([]);
		expect(leftovers()).toEqual([]);
		await startReader();
	});

	it("lets a blocking call site cap its own wait", async () => {
		await stopReader();
		const started = Date.now();
		expect(() =>
			readerRequestSync(dir, { op: "agents_list" }, { timeoutMs: 120_000, maxWaitMs: 300 }),
		).toThrow(/did not answer/);
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(leftovers()).toEqual([]);
		await startReader();
	});

	it("fails closed, with no direct spawn, when the reader directory is unusable", async () => {
		stub(`printf '%s' '[{"id":"main","workspace":"/w"}]'`);
		process.env[READER_ENV_VAR] = "relative/dir";
		await expect(
			runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 }),
		).rejects.toMatchObject({ failure: "misconfigured" });
		expect(() => listOpenClawAgentWorkspaces()).toThrow(/absolute path/);
		process.env[READER_ENV_VAR] = join(root, "missing-dir");
		await expect(
			runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 }),
		).rejects.toMatchObject({ failure: "unavailable" });
		expect(calls()).toEqual([]);
	});

	it("abandons the request when the caller aborts, while the reader is still busy with it", async () => {
		// The stub holds the reader mid-request until released (bounded, so a crashed test cannot leave
		// an orphan looping forever). The abort is therefore observed while the reader has NOT answered,
		// which a reader-side answer could never explain. The reader is never stopped here: a graceful
		// stop waits for its in-flight child, so stopping it mid-request would take as long as the stub.
		const release = join(root, "release-abort");
		rmSync(release, { force: true });
		stub(`i=0; while [ ! -e '${release}' ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done`);
		const controller = new AbortController();
		try {
			const running = runOpenClawCommand(["agents", "list", "--json"], {
				maxBuffer: 1024,
				signal: controller.signal,
			});
			await waitFor(() => calls().length === 1, "the reader to start serving the request");
			const [requestFile] = readdirSync(join(dir, "req"));
			expect(requestFile).toMatch(/^[0-9a-f]{32}\.json$/);
			// res/<id>.json is the reader's answer to req/<id>.json: the same file name.
			const answer = join(dir, "res", requestFile ?? "");
			controller.abort(new Error("cancelled"));
			const outcome = await Promise.race([
				running.then(
					() => "resolved",
					(error: unknown) => error,
				),
				new Promise((resolve) => setTimeout(() => resolve("still waiting on the reader"), 2_000)),
			]);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toBe("cancelled");
			// The daemon withdrew the request; the reader is still inside the stub and has removed nothing.
			expect(readdirSync(join(dir, "req"))).toEqual([]);
			expect(existsSync(answer)).toBe(false);
			// The abandoned request does not wedge the exchange: once the reader is free, the next call works.
			writeFileSync(release, "");
			await waitFor(() => existsSync(answer), "the reader to finish the abandoned request");
			for (const entry of readdirSync(join(dir, "res")))
				rmSync(join(dir, "res", entry), { recursive: true, force: true });
			stub(`printf '%s' '[]'`);
			expect(await runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 })).toBe(
				"[]",
			);
			expect(leftovers()).toEqual([]);
		} finally {
			writeFileSync(release, "");
		}
	}, 10_000);

	it("writes only fixed request fields, never a key, token path or environment", async () => {
		process.env.IFORGE_AUTH_TOKEN = "sk-super-secret-sync-key";
		stub(
			`cat "$(ls "${join(dir, "req")}"/*.json 2>/dev/null | head -1)" >> '${join(root, "seen.log")}'; printf '%s' '[]'`,
		);
		try {
			await stopReader();
			// Capture the request exactly as written: no reader runs, so the file stays in req/.
			overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 1000);
			const running = runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 });
			await waitFor(() => readdirSync(join(dir, "req")).length > 0, "the request to be written");
			const requests = readdirSync(join(dir, "req"));
			expect(requests).toHaveLength(1);
			const body = readFileSync(join(dir, "req", requests[0] ?? ""), "utf8");
			await running.catch(() => {});
			expect(JSON.parse(body)).toEqual({
				v: 1,
				id: requests[0]?.replace(".json", ""),
				op: "agents_list",
			});
			expect(body).not.toContain("secret");
			expect(body).not.toContain(home);
		} finally {
			// A failed assertion must not leave the secret in the environment or the reader stopped for
			// every later test.
			delete process.env.IFORGE_AUTH_TOKEN;
			await startReader();
		}
	});
});

describe("a forged or broken response is an error", () => {
	/** Answer the next request in req/ with `respond`, playing a hostile or broken reader. */
	async function forge(respond: (id: string, res: string) => void): Promise<void> {
		await stopReader();
		overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 1500);
		const watcher = setInterval(() => {
			for (const name of readdirSync(join(dir, "req"))) {
				const id = name.replace(".json", "");
				if (existsSync(join(dir, "res", `${id}.json`))) continue;
				clearInterval(watcher);
				respond(id, join(dir, "res"));
			}
		}, 10);
		setTimeout(() => clearInterval(watcher), 5_000);
	}

	function okMeta(id: string, body: Buffer, patch: Record<string, unknown> = {}): string {
		return JSON.stringify({
			v: 1,
			id,
			op: "agents_list",
			status: "ok",
			code: 0,
			reason: null,
			bytes: body.length,
			sha256: sha(body),
			...patch,
		});
	}

	const call = () => runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 64 * 1024 });

	afterEach(async () => {
		for (const name of ["req", "res", "stage"])
			for (const entry of readdirSync(join(dir, name)))
				rmSync(join(dir, name, entry), { recursive: true, force: true });
		await startReader();
	});

	it("accepts a well-formed forged success (the daemon's later parsing is its defence)", async () => {
		await forge((id, res) => {
			writeFileSync(join(res, `${id}.out`), "[]");
			writeFileSync(join(res, `${id}.json`), okMeta(id, Buffer.from("[]")));
		});
		expect(await call()).toBe("[]");
	});

	it.each([
		["JSON that is not an object", () => "[1]"],
		["text that is not JSON", () => "ok"],
		["an unknown field", (id: string) => okMeta(id, Buffer.from("[]"), { extra: true })],
		["a different request's id", () => okMeta("a".repeat(32), Buffer.from("[]"))],
		["a different operation", (id: string) => okMeta(id, Buffer.from("[]"), { op: "transcript" })],
		[
			"a size that disagrees with the output",
			(id: string) => okMeta(id, Buffer.from("[]"), { bytes: 5 }),
		],
		[
			"a digest that disagrees with the output",
			(id: string) => okMeta(id, Buffer.from("[]"), { sha256: "b".repeat(64) }),
		],
		[
			"a success carrying a failure reason",
			(id: string) => okMeta(id, Buffer.from("[]"), { reason: "exit" }),
		],
		[
			"free text in the detail",
			(id: string) =>
				JSON.stringify({
					v: 1,
					id,
					op: "agents_list",
					status: "error",
					code: 1,
					reason: "exit",
					bytes: 0,
					sha256: EMPTY_SHA256,
					detail: "sk-secret",
				}),
		],
	])("refuses a response with %s", async (_name, meta) => {
		await forge((id, res) => {
			writeFileSync(join(res, `${id}.out`), "[]");
			writeFileSync(join(res, `${id}.json`), meta(id));
		});
		await expect(call()).rejects.toBeInstanceOf(OpenClawReaderError);
	});

	it("never follows a symlinked response, metadata or output", async () => {
		const victim = join(root, "victim.json");
		writeFileSync(victim, "[]");
		await forge((id, res) => {
			writeFileSync(join(res, `${id}.out`), "[]");
			symlinkSync(victim, join(res, `${id}.json`));
		});
		await expect(call()).rejects.toMatchObject({ failure: "malformed" });
		await forge((id, res) => {
			symlinkSync(victim, join(res, `${id}.out`));
			writeFileSync(join(res, `${id}.json`), okMeta(id, Buffer.from("[]")));
		});
		await expect(call()).rejects.toBeInstanceOf(OpenClawReaderError);
		expect(readFileSync(victim, "utf8")).toBe("[]");
	});

	it("refuses a response whose output file is a FIFO without blocking", async () => {
		await forge((id, res) => {
			execFileSync("mkfifo", [join(res, `${id}.out`)]);
			writeFileSync(join(res, `${id}.json`), okMeta(id, Buffer.from("[]")));
		});
		const started = Date.now();
		await expect(call()).rejects.toBeInstanceOf(OpenClawReaderError);
		expect(Date.now() - started).toBeLessThan(3_000);
	});

	it("refuses an oversized metadata file and an output beyond its declared size", async () => {
		await forge((id, res) => {
			writeFileSync(
				join(res, `${id}.json`),
				`{"pad":"${"x".repeat(READER_LIMITS.responseMetaBytes * 2)}"}`,
			);
		});
		await expect(call()).rejects.toMatchObject({ failure: "too_large" });
		await forge((id, res) => {
			writeFileSync(join(res, `${id}.out`), "x".repeat(500));
			writeFileSync(
				join(res, `${id}.json`),
				okMeta(id, Buffer.from("x".repeat(500)), { bytes: 2 }),
			);
		});
		await expect(call()).rejects.toBeInstanceOf(OpenClawReaderError);
	});

	it("reports a reader-claimed failure with a closed reason and nothing else", async () => {
		await forge((id, res) => {
			writeFileSync(
				join(res, `${id}.json`),
				JSON.stringify({
					v: 1,
					id,
					op: "agents_list",
					status: "error",
					code: 1,
					reason: "exit",
					bytes: 0,
					sha256: EMPTY_SHA256,
					detail: "OpenClaw config is invalid",
				}),
			);
		});
		const error = await call().then(
			() => null,
			(failure: unknown) => failure,
		);
		expect((error as OpenClawReaderError).message).toBe(
			"OpenClaw reader could not run agents_list (exit, exit 1: OpenClaw config is invalid)",
		);
	});

	it("makes a forged empty or malformed inventory a failed scan, not an empty one", async () => {
		const adapter = new OpenClawAdapter();
		for (const forged of ["", "not json", "[]", '{"stores":[]}']) {
			await forge((id, res) => {
				writeFileSync(join(res, `${id}.out`), forged);
				writeFileSync(
					join(res, `${id}.json`),
					okMeta(id, Buffer.from(forged), { op: "sessions_list" }),
				);
			});
			overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 1500);
			await expect(
				adapter.sessions.scan({ kind: "complete" }, new Map(), {
					signal: new AbortController().signal,
					userActivityObservedAt: Date.now(),
					materializeUserActivity: true,
				}),
			).rejects.toThrow(/session inventory/i);
			await stopReader().catch(() => {});
			await startReader().catch(() => {});
		}
	});
});

describe("through the reader the session scan is end to end and fail closed", () => {
	const messages = [
		{ id: "u1", role: "user", content: "hello via reader", timestamp: "2026-04-20T10:00:00.000Z" },
		{ id: "a1", role: "assistant", content: "world", timestamp: "2026-04-20T10:00:01.000Z" },
	];

	function installInventory(): void {
		writeFileSync(
			join(root, "inventory.json"),
			JSON.stringify({
				stores: [],
				sessions: [
					{
						agentId: "main",
						key: "agent:main:main",
						sessionId: "via-reader",
						updatedAt: Date.parse("2026-04-20T10:00:05Z"),
						label: "Reader session",
					},
				],
			}),
		);
		const packageRoot = join(home, ".local", "lib", "node_modules", "openclaw");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: "openclaw",
				type: "module",
				exports: { "./plugin-sdk/session-transcript-runtime": "./t.js" },
			}),
		);
		writeFileSync(
			join(packageRoot, "t.js"),
			`export async function readVisibleSessionTranscriptMessageEntries() { return ${JSON.stringify(
				messages.map((message) => ({ entryId: message.id, createdAt: message.timestamp, message })),
			)}; }`,
		);
	}

	afterEach(() => {
		rmSync(join(home, ".local"), { recursive: true, force: true });
	});

	async function scan(adapter = new OpenClawAdapter()) {
		const result = await adapter.sessions.scan({ kind: "complete" }, new Map(), {
			signal: new AbortController().signal,
			userActivityObservedAt: Date.parse("2026-04-20T10:30:00Z"),
			materializeUserActivity: true,
		});
		const sessions = [];
		for await (const batch of result.batches) sessions.push(...batch.sessions);
		return { result, sessions };
	}

	it("reads the inventory and the transcript through the reader", async () => {
		installInventory();
		stub(`case "$1" in sessions) cat '${join(root, "inventory.json")}';; *) exit 1;; esac`);
		const { result, sessions } = await scan();
		expect(sessions.map((session) => session.localSessionId)).toEqual(["via-reader"]);
		expect(sessions[0]?.messages.map((message) => message.content)).toEqual([
			"hello via reader",
			"world",
		]);
		expect(result.userActivity?.complete).toBe(true);
		expect(calls()).toEqual(["sessions --json --all-agents --limit all"]);
	});

	it("throws, with legacy sessions.json present, when the reader's inventory read fails", async () => {
		mkdirSync(join(home, ".openclaw", "agents", "main", "sessions"), { recursive: true });
		writeFileSync(
			join(home, ".openclaw", "agents", "main", "sessions", "sessions.json"),
			JSON.stringify({ x: { sessionId: "legacy", updatedAt: 1776247200000 } }),
		);
		stub(
			`printf '%s\\n' '{"ok":false,"error":{"message":"OpenClaw config could not be read"}}'\nexit 1`,
		);
		await expect(scan()).rejects.toMatchObject({ name: "OpenClawReaderError", failure: "failed" });
		rmSync(join(home, ".openclaw", "agents", "main", "sessions"), { recursive: true });
	});

	it("throws, never skips the session, when the reader's transcript read fails", async () => {
		installInventory();
		rmSync(join(home, ".local", "lib", "node_modules", "openclaw", "t.js"));
		writeFileSync(
			join(home, ".local", "lib", "node_modules", "openclaw", "t.js"),
			"export const unsupported = true;",
		);
		stub(`case "$1" in sessions) cat '${join(root, "inventory.json")}';; *) exit 1;; esac`);
		await expect(scan()).rejects.toMatchObject({ name: "OpenClawReaderError" });
	});

	it("blocks only a session whose transcript exceeds the output cap, and still scans the rest", async () => {
		// A transcript over the cap can never be read, whatever the reader does. It is a property of
		// that one session, so it must not stop every other session from syncing (a poison pill).
		writeFileSync(
			join(root, "inventory.json"),
			JSON.stringify({
				stores: [],
				sessions: ["small-one", "huge-one"].map((sessionId, index) => ({
					agentId: "main",
					key: `agent:main:${sessionId}`,
					sessionId,
					updatedAt: Date.parse("2026-04-20T10:00:05Z") + index,
					label: sessionId,
				})),
			}),
		);
		const packageRoot = join(home, ".local", "lib", "node_modules", "openclaw");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: "openclaw",
				type: "module",
				exports: { "./plugin-sdk/session-transcript-runtime": "./t.js" },
			}),
		);
		writeFileSync(
			join(packageRoot, "t.js"),
			`export async function readVisibleSessionTranscriptMessageEntries(p) {
	const content = p.sessionId === "huge-one" ? "x".repeat(20000) : "hello";
	return [{ entryId: "e-" + p.sessionId, createdAt: "2026-04-20T10:00:00.000Z", message: { role: "user", content } }];
}`,
		);
		stub(`case "$1" in sessions) cat '${join(root, "inventory.json")}';; *) exit 1;; esac`);
		overrideReaderLimitsForTests({ responseBytes: 8192 });
		const result = await new OpenClawAdapter().sessions.scan({ kind: "complete" }, new Map(), {
			signal: new AbortController().signal,
			userActivityObservedAt: Date.parse("2026-04-20T10:30:00Z"),
			materializeUserActivity: true,
		});
		const sessions = [];
		const issues = [];
		for await (const batch of result.batches) {
			sessions.push(...batch.sessions);
			issues.push(...(batch.scanIssues ?? []));
		}
		expect(sessions.map((session) => session.localSessionId)).toEqual(["small-one"]);
		expect(issues).toEqual([
			expect.objectContaining({
				kind: "permanent_skip",
				reason: expect.stringContaining("exceeds the reader output limit"),
			}),
		]);
		// The skipped session is an activity gap, never a claim: the scan does not call itself complete.
		expect(result.userActivity?.complete).toBe(false);
	});

	it("throws when the reader is not running at all", async () => {
		installInventory();
		stub(`case "$1" in sessions) cat '${join(root, "inventory.json")}';; *) exit 1;; esac`);
		await stopReader();
		overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 500);
		await expect(scan()).rejects.toMatchObject({ failure: "timeout" });
		await startReader();
	});
});

describe("skills install through the reader", () => {
	let skillDir: string;

	beforeEach(() => {
		skillDir = join(root, "skill-src", "demo");
		mkdirSync(join(skillDir, "scripts"), { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n");
		writeFileSync(join(skillDir, "scripts", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "skills"), { recursive: true });
		stub(`
case "$1 $2" in
  "agents list") printf '[{"id":"main","workspace":"${workspace}"}]'; exit 0;;
  "skills install")
    src="$3"; slug=""; shift 3
    while [ "$#" -gt 0 ]; do [ "$1" = "--as" ] && slug="$2" && shift; shift; done
    rm -rf "${workspace}/skills/$slug" && mkdir -p "${workspace}/skills/$slug" && cp -R "$src/." "${workspace}/skills/$slug/"
    [ -f "${join(root, "tamper")}" ] && echo tampered >> "${workspace}/skills/$slug/SKILL.md"
    exit 0;;
esac
exit 1`);
	});

	afterEach(() => {
		rmSync(join(root, "workspace"), { recursive: true, force: true });
		rmSync(join(root, "tamper"), { force: true });
	});

	it("stages the skill, lets the reader install it, and verifies the installed tree", async () => {
		const archive = await tarSkillDir(skillDir);
		await new OpenClawAdapter().skills.writeArchive("demo", archive);
		const installed = join(root, "workspace", "skills", "demo");
		expect(readFileSync(join(installed, "SKILL.md"), "utf8")).toContain("name: demo");
		expect(readFileSync(join(installed, "scripts", "run.sh"), "utf8")).toContain("echo hi");
		const installCalls = calls().filter((line) => line.startsWith("skills install"));
		expect(installCalls).toHaveLength(1);
		expect(installCalls[0]).toMatch(
			new RegExp(
				`^skills install ${dir.replaceAll("/", "\\/")}/stage/[0-9a-f]{32} --agent main --as demo --force$`,
			),
		);
		expect(leftovers()).toEqual([]);
	});

	it("rejects and rolls back an install whose result differs from the daemon's own copy", async () => {
		writeFileSync(join(root, "tamper"), "1");
		const archive = await tarSkillDir(skillDir);
		await expect(new OpenClawAdapter().skills.writeArchive("demo", archive)).rejects.toThrow(
			/unexpected Skill tree/,
		);
		expect(existsSync(join(root, "workspace", "skills", "demo"))).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	it("reports a reader failure as a failed install and cleans the staging area", async () => {
		const workspace = join(root, "workspace");
		stub(`
case "$1 $2" in
  "agents list") printf '[{"id":"main","workspace":"${workspace}"}]'; exit 0;;
  "skills install") printf '%s\\n' '{"ok":false,"error":{"message":"OpenClaw config is invalid: x"}}'; exit 1;;
esac
exit 1`);
		const archive = await tarSkillDir(skillDir);
		await expect(new OpenClawAdapter().skills.writeArchive("demo", archive)).rejects.toThrow(
			/Skill install failed: OpenClaw reader could not run skills_install \(exit, exit 1: OpenClaw config is invalid\)/,
		);
		expect(existsSync(join(workspace, "skills", "demo"))).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	it("never installs when the daemon cannot reach the reader to resolve the workspace", async () => {
		await stopReader();
		overrideReaderLimitsForTests({ clientPollIntervalMs: 20 }, 500);
		const archive = await tarSkillDir(skillDir);
		await expect(new OpenClawAdapter().skills.writeArchive("demo", archive)).rejects.toThrow(
			/workspace resolution requires `openclaw agents list --json`: OpenClaw reader did not answer/,
		);
		expect(calls()).toEqual([]);
		expect(leftovers()).toEqual([]);
		await startReader();
	});
});
