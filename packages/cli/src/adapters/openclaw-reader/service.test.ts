import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_SHA256, READER_ENV_VAR, READER_LIMITS, type ReaderLimits } from "./protocol";
import {
	captureToSink,
	directReaderExecutors,
	OpenClawReader,
	type ReaderExecutors,
	type ReaderSink,
	runOpenClawReaderCommand,
} from "./service";
import { openClawTransport, resetOpenClawTransportForTests } from "./transport";

/**
 * These tests speak the wire format directly (hand-written request files, parsed response files)
 * so they pin the documented format rather than this module's own encoder.
 */

const ID = "0123456789abcdef0123456789abcdef";
const ID2 = "fedcba9876543210fedcba9876543210";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

let root: string;
let dir: string;
let bin: string;
let log: string;
const saved = new Map<string, string | undefined>();

function newReader(
	limits: Partial<ReaderLimits> = {},
	extra: { executors?: ReaderExecutors; ownerUid?: number; now?: () => number } = {},
): OpenClawReader {
	const reader = new OpenClawReader({ dir, limits, ...extra });
	reader.prepare();
	return reader;
}

function stub(body: string): void {
	const path = join(bin, "openclaw");
	writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${body}\n`);
	chmodSync(path, 0o755);
}

function calls(): string[] {
	return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

function sendRaw(id: string, text: string): void {
	const path = join(dir, "req", `${id}.json`);
	writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

function send(id: string, body: Record<string, unknown>): void {
	sendRaw(id, JSON.stringify({ v: 1, id, ...body }));
}

function meta(id: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(dir, "res", `${id}.json`), "utf8")) as Record<
		string,
		unknown
	>;
}

function out(id: string): Buffer {
	return readFileSync(join(dir, "res", `${id}.out`));
}

function sdkPackage(source: string): void {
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
	writeFileSync(join(packageRoot, "session-transcript-runtime.js"), source);
}

beforeEach(() => {
	for (const key of ["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", READER_ENV_VAR])
		saved.set(key, process.env[key]);
	root = mkdtempSync(join(tmpdir(), "iforge-reader-"));
	dir = join(root, "xchg");
	bin = join(root, "bin");
	log = join(root, "calls.log");
	mkdirSync(bin);
	mkdirSync(join(root, "home"));
	process.env.HOME = join(root, "home");
	process.env.PATH = `${bin}:/usr/bin:/bin`;
	delete process.env.OPENCLAW_STATE_DIR;
	delete process.env.OPENCLAW_CONFIG_PATH;
	delete process.env[READER_ENV_VAR];
});

afterEach(() => {
	resetOpenClawTransportForTests();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	rmSync(root, { recursive: true, force: true });
});

describe("the four operations", () => {
	it("serves agents_list with the documented response files", async () => {
		stub(`printf '%s' '[{"id":"main","workspace":"/w"}]'`);
		const reader = newReader();
		send(ID, { op: "agents_list" });
		await reader.tick();
		const stdout = Buffer.from('[{"id":"main","workspace":"/w"}]');
		expect(meta(ID)).toEqual({
			v: 1,
			id: ID,
			op: "agents_list",
			status: "ok",
			code: 0,
			reason: null,
			bytes: stdout.length,
			sha256: sha(stdout),
		});
		expect(out(ID).equals(stdout)).toBe(true);
		expect(calls()).toEqual(["agents list --json"]);
		// The request is consumed; the response files stay for the daemon to read and delete.
		expect(readdirSync(join(dir, "req"))).toEqual([]);
		expect(readdirSync(join(dir, "res")).sort()).toEqual([`${ID}.json`, `${ID}.out`]);
	});

	it("serves sessions_list for all agents and for one agent, exactly as the daemon calls it", async () => {
		stub(`printf '%s' '{"sessions":[]}'`);
		const reader = newReader();
		send(ID, { op: "sessions_list" });
		send(ID2, { op: "sessions_list", agent: "work-2" });
		await reader.tick();
		expect(calls().sort()).toEqual([
			"sessions --json --agent work-2 --limit all",
			"sessions --json --all-agents --limit all",
		]);
		expect(meta(ID)).toMatchObject({ status: "ok", op: "sessions_list" });
		expect(meta(ID2)).toMatchObject({ status: "ok", op: "sessions_list" });
	});

	it("serves transcript through the SDK helper and returns the JSON array", async () => {
		sdkPackage(
			`export async function readVisibleSessionTranscriptMessageEntries(params) {
  return [{ entryId: "e1", message: { role: "user", content: JSON.stringify(params) } }];
}`,
		);
		const reader = newReader();
		send(ID, {
			op: "transcript",
			agentId: "main",
			sessionId: "sess-1",
			sessionKey: "agent:main:main",
		});
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "ok", op: "transcript", code: 0 });
		const entries = JSON.parse(out(ID).toString("utf8")) as Array<{
			message: { content: string };
		}>;
		expect(JSON.parse(entries[0]?.message.content ?? "{}")).toEqual({
			agentId: "main",
			sessionId: "sess-1",
			sessionKey: "agent:main:main",
		});
	});

	it("reports the missing-SDK exit code when no transcript SDK is installed", async () => {
		const reader = newReader();
		send(ID, { op: "transcript", agentId: "main", sessionId: "s", sessionKey: "k" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "exit", code: 2, bytes: 0 });
		expect(existsSync(join(dir, "res", `${ID}.out`))).toBe(false);
	});

	it("installs a staged skill directory and removes it afterwards", async () => {
		stub(`
if [ "$1 $2" = "skills install" ]; then
  mkdir -p "$HOME/installed" && cp -R "$3" "$HOME/installed/slug"
  exit 0
fi
exit 1`);
		const reader = newReader();
		const staged = join(dir, "stage", ID);
		mkdirSync(join(staged, "scripts"), { recursive: true });
		writeFileSync(join(staged, "SKILL.md"), "---\nname: demo\n---\n");
		writeFileSync(join(staged, "scripts", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
		send(ID, { op: "skills_install", agent: "main", slug: "owner/demo__abc" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "ok", op: "skills_install", bytes: 0 });
		expect(calls()).toEqual([`skills install ${staged} --agent main --as owner/demo__abc --force`]);
		expect(readFileSync(join(root, "home", "installed", "slug", "SKILL.md"), "utf8")).toContain(
			"demo",
		);
		expect(existsSync(staged)).toBe(false);
	});
});

describe("the reader is an allowlist and every argument is validated", () => {
	it.each([
		["an unknown operation", { op: "gateway_call" }, "unsupported_op"],
		["a shell-looking operation", { op: "agents_list; id" }, "unsupported_op"],
		["no operation", {}, "unsupported_op"],
		["an unknown extra key", { op: "agents_list", args: ["--help"] }, "invalid_request"],
		[
			"a path argument on install",
			{ op: "skills_install", agent: "main", slug: "a", dir: "/etc" },
			"invalid_request",
		],
		["a protocol version it does not speak", { op: "agents_list", v: 2 }, "invalid_request"],
		[
			"a request id that disagrees with the file name",
			{ op: "agents_list", id: ID2 },
			"invalid_request",
		],
		["a non-canonical agent id", { op: "sessions_list", agent: "Main" }, "invalid_request"],
		["an agent id that climbs", { op: "sessions_list", agent: "../main" }, "invalid_request"],
		[
			"an agent id with an option prefix",
			{ op: "sessions_list", agent: "--all-agents" },
			"invalid_request",
		],
		["an over-long agent id", { op: "sessions_list", agent: "a".repeat(65) }, "invalid_request"],
		[
			"an over-long session id",
			{ op: "transcript", agentId: "main", sessionId: "s".repeat(257), sessionKey: "k" },
			"invalid_request",
		],
		[
			"an over-long session key",
			{ op: "transcript", agentId: "main", sessionId: "s", sessionKey: "k".repeat(513) },
			"invalid_request",
		],
		[
			"a session id with NUL",
			{ op: "transcript", agentId: "main", sessionId: "a\u0000b", sessionKey: "k" },
			"invalid_request",
		],
		[
			"a slug that climbs",
			{ op: "skills_install", agent: "main", slug: "../x" },
			"invalid_request",
		],
		[
			"an absolute slug",
			{ op: "skills_install", agent: "main", slug: "/etc/x" },
			"invalid_request",
		],
		[
			"an option-looking slug",
			{ op: "skills_install", agent: "main", slug: "-rf" },
			"invalid_request",
		],
		[
			"a slug that is too deep",
			{ op: "skills_install", agent: "main", slug: "a/b/c/d/e" },
			"invalid_request",
		],
	])("refuses %s without running anything", async (_name, body, reason) => {
		stub("exit 0");
		const reader = newReader();
		// The id may legitimately be overridden by the body (for the mismatch case).
		sendRaw(ID, JSON.stringify({ v: 1, id: ID, ...body }));
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason });
		expect(calls()).toEqual([]);
		expect(existsSync(join(dir, "res", `${ID}.out`))).toBe(false);
	});

	it.each([
		["not JSON", "agents list"],
		["a JSON array", "[]"],
		["a JSON string", '"agents_list"'],
		["empty", ""],
	])("refuses a request body that is %s", async (_name, text) => {
		stub("exit 0");
		const reader = newReader();
		sendRaw(ID, text);
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error" });
		expect(calls()).toEqual([]);
	});

	it("ignores request names that are not a 32-hex id and never answers them", async () => {
		stub("exit 0");
		const reader = newReader();
		for (const name of ["agents.json", `${ID}.json.bak`, "ABCDEF0123456789abcdef0123456789.json"])
			writeFileSync(join(dir, "req", name), "{}");
		expect(await reader.tick()).toBe(0);
		expect(readdirSync(join(dir, "res"))).toEqual([]);
		expect(calls()).toEqual([]);
	});

	it("never forwards the request id into the operation arguments", async () => {
		stub(`printf '%s' '{"sessions":[]}'`);
		const reader = newReader();
		send(ID, { op: "sessions_list", agent: "main" });
		await reader.tick();
		expect(calls()[0]).not.toContain(ID);
	});
});

describe("the exchange directory is untrusted", () => {
	it("does not follow a symlinked request file", async () => {
		stub("exit 0");
		const reader = newReader();
		const target = join(root, "target.json");
		writeFileSync(target, JSON.stringify({ v: 1, id: ID, op: "agents_list" }));
		symlinkSync(target, join(dir, "req", `${ID}.json`));
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "invalid_request" });
		expect(calls()).toEqual([]);
		expect(readFileSync(target, "utf8")).toContain("agents_list");
		expect(existsSync(join(dir, "req", `${ID}.json`))).toBe(false);
	});

	it("refuses an oversized request without reading it whole", async () => {
		stub("exit 0");
		const reader = newReader({ requestBytes: 128 });
		sendRaw(ID, JSON.stringify({ v: 1, id: ID, op: "agents_list", pad: "x".repeat(200) }));
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "invalid_request" });
		expect(calls()).toEqual([]);
	});

	it("refuses a FIFO request promptly instead of blocking", async () => {
		stub("exit 0");
		const reader = newReader();
		execFileSync("mkfifo", [join(dir, "req", `${ID}.json`)]);
		const started = Date.now();
		await reader.tick();
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(meta(ID)).toMatchObject({ status: "error" });
		expect(calls()).toEqual([]);
	});

	it("refuses a request that is a directory", async () => {
		stub("exit 0");
		const reader = newReader();
		mkdirSync(join(dir, "req", `${ID}.json`));
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error" });
		expect(calls()).toEqual([]);
	});

	it("will not serve a directory tree owned by another user", async () => {
		const foreign = newReader({}, { ownerUid: (process.geteuid?.() ?? 0) + 1 });
		send(ID, { op: "agents_list" });
		await expect(foreign.tick()).rejects.toThrow(/owned by another user/);
		expect(existsSync(join(dir, "res", `${ID}.json`))).toBe(false);
	});

	it("refuses to run when an exchange directory is a symlink or writable by others", async () => {
		const reader = newReader();
		rmSync(join(dir, "res"), { recursive: true });
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(dir, "res"));
		await expect(reader.tick()).rejects.toThrow(/real directory/);
		expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
		rmSync(join(dir, "res"));
		mkdirSync(join(dir, "res"), { mode: 0o700 });
		chmodSync(join(dir, "res"), 0o777);
		await expect(reader.tick()).rejects.toThrow(/writable by other users/);
		expect(() => new OpenClawReader({ dir }).prepare()).toThrow(/writable by other users/);
	});

	it("treats a planted response name as already answered and never writes through it", async () => {
		stub(`printf '%s' 'ok'`);
		const reader = newReader();
		const victim = join(root, "victim");
		writeFileSync(victim, "keep");
		symlinkSync(victim, join(dir, "res", `${ID}.out`));
		symlinkSync(victim, join(dir, "res", `${ID}.json`));
		send(ID, { op: "agents_list" });
		await reader.tick();
		// An answered id is never re-run: the planted .json counts as the (forged) answer and the
		// victim file is untouched.
		expect(readFileSync(victim, "utf8")).toBe("keep");
		expect(calls()).toEqual([]);
	});

	it("does not answer a request twice", async () => {
		stub(`printf '%s' 'x'`);
		const reader = newReader();
		send(ID, { op: "agents_list" });
		await reader.tick();
		send(ID, { op: "agents_list" });
		await reader.tick();
		expect(calls()).toEqual(["agents list --json"]);
	});
});

describe("limits and failure", () => {
	it("kills a child that crosses the output cap and leaves no output file", async () => {
		stub("exec yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
		const reader = newReader({ responseBytes: 4096 });
		send(ID, { op: "agents_list" });
		const started = Date.now();
		await reader.tick();
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(meta(ID)).toMatchObject({ status: "error", reason: "output_limit", bytes: 0 });
		expect(readdirSync(join(dir, "res")).sort()).toEqual([`${ID}.json`]);
	});

	it("kills the whole process group on timeout", async () => {
		const pidFile = join(root, "grandchild.pid");
		stub(`sleep 60 &\necho $! > '${pidFile}'\nwait`);
		const reader = newReader({
			operationTimeoutMs: { ...READER_LIMITS.operationTimeoutMs, agents_list: 400 },
		});
		send(ID, { op: "agents_list" });
		const started = Date.now();
		await reader.tick();
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(meta(ID)).toMatchObject({ status: "error", reason: "timeout" });
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		let alive = true;
		for (let attempt = 0; attempt < 20 && alive; attempt++) {
			try {
				process.kill(pid, 0);
				await new Promise((resolve) => setTimeout(resolve, 100));
			} catch {
				alive = false;
			}
		}
		expect(alive).toBe(false);
	});

	it("reports an exit code and only OpenClaw's own fixed diagnostic", async () => {
		stub(
			`printf '%s\\n' '{"ok":false,"error":{"message":"OpenClaw config could not be read: ~/.openclaw/openclaw.json sk-secret-token"}}'\nexit 1`,
		);
		const reader = newReader();
		send(ID, { op: "sessions_list" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({
			status: "error",
			reason: "exit",
			code: 1,
			detail: "OpenClaw config could not be read",
		});
		expect(readFileSync(join(dir, "res", `${ID}.json`), "utf8")).not.toContain("sk-secret");
	});

	it("never echoes unrecognized output of a failing child", async () => {
		stub(`printf '%s\\n' 'token=sk-secret-token' >&2\nexit 3`);
		const reader = newReader();
		send(ID, { op: "agents_list" });
		await reader.tick();
		const written = readFileSync(join(dir, "res", `${ID}.json`), "utf8");
		expect(JSON.parse(written)).toMatchObject({ status: "error", reason: "exit", code: 3 });
		expect(written).not.toContain("secret");
		expect(JSON.parse(written)).not.toHaveProperty("detail");
	});

	it("answers spawn failure when there is no openclaw to run", async () => {
		process.env.PATH = "/usr/bin:/bin";
		const reader = newReader();
		send(ID, { op: "agents_list" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({
			status: "error",
			reason: "spawn_failed",
			sha256: EMPTY_SHA256,
		});
	});

	it("serves requests one at a time, oldest first", async () => {
		stub(
			`echo "start $$" >> '${join(root, "order.log")}'\nsleep 0.3\necho "end $$" >> '${join(root, "order.log")}'\nprintf x`,
		);
		const reader = newReader();
		send(ID, { op: "agents_list" });
		utimesSync(
			join(dir, "req", `${ID}.json`),
			new Date(Date.now() - 5_000),
			new Date(Date.now() - 5_000),
		);
		send(ID2, { op: "agents_list" });
		await reader.tick();
		const events = readFileSync(join(root, "order.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ")[0]);
		expect(events).toEqual(["start", "end", "start", "end"]);
	});

	it("streams a large transcript to disk in bounded chunks", async () => {
		const megabytes = 12;
		sdkPackage(
			`export async function readVisibleSessionTranscriptMessageEntries() {
  return [{ entryId: "big", message: { role: "assistant", content: "x".repeat(${megabytes} * 1024 * 1024) } }];
}`,
		);
		const sizes: number[] = [];
		const inner = directReaderExecutors();
		const reader = newReader(
			{},
			{
				executors: {
					cli: inner.cli,
					transcript: (params, sink: ReaderSink, timeoutMs) =>
						inner.transcript(
							params,
							{
								write: (chunk) => {
									sizes.push(chunk.length);
									return sink.write(chunk);
								},
							},
							timeoutMs,
						),
				},
			},
		);
		send(ID, { op: "transcript", agentId: "main", sessionId: "s", sessionKey: "k" });
		await reader.tick();
		const written = meta(ID);
		expect(written).toMatchObject({ status: "ok" });
		expect(written.bytes as number).toBeGreaterThan(megabytes * 1024 * 1024);
		expect(written.sha256).toBe(sha(out(ID)));
		// Nothing was accumulated: every chunk the reader handled is a small pipe-sized piece of a
		// 12 MiB payload.
		expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
		expect(sizes.length).toBeGreaterThan(20);
	});

	it("stops the child and reports an internal failure when the response file cannot be written", async () => {
		const started = Date.now();
		const result = await captureToSink(
			{ command: "sh", args: ["-c", "exec yes x"], env: process.env, captureFd: 1 },
			{
				write: () => {
					throw new Error("disk full");
				},
			},
			30_000,
		);
		expect(result).toMatchObject({ outcome: "internal" });
		expect(Date.now() - started).toBeLessThan(10_000);
	});

	it("refuses a transcript larger than the response cap", async () => {
		sdkPackage(
			`export async function readVisibleSessionTranscriptMessageEntries() {
  return [{ entryId: "big", message: { role: "assistant", content: "x".repeat(2 * 1024 * 1024) } }];
}`,
		);
		const reader = newReader({ responseBytes: 1024 * 1024 });
		send(ID, { op: "transcript", agentId: "main", sessionId: "s", sessionKey: "k" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "output_limit" });
		expect(readdirSync(join(dir, "res")).sort()).toEqual([`${ID}.json`]);
	});
});

describe("staged skill directories", () => {
	function stage(id: string, files: Record<string, string> = { "SKILL.md": "---\n---\n" }): string {
		const staged = join(dir, "stage", id);
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(staged, name, ".."), { recursive: true });
			writeFileSync(join(staged, name), content);
		}
		return staged;
	}

	it("refuses a symlink inside the tree and never installs", async () => {
		stub("exit 0");
		const reader = newReader();
		const staged = stage(ID);
		writeFileSync(join(root, "secret"), "token");
		symlinkSync(join(root, "secret"), join(staged, "linked.md"));
		send(ID, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "refused" });
		expect(calls()).toEqual([]);
		expect(existsSync(staged)).toBe(false);
		expect(readFileSync(join(root, "secret"), "utf8")).toBe("token");
	});

	it("refuses a staged root that is a symlink", async () => {
		stub("exit 0");
		const reader = newReader();
		const real = join(root, "real-skill");
		mkdirSync(real);
		writeFileSync(join(real, "SKILL.md"), "x");
		symlinkSync(real, join(dir, "stage", ID));
		send(ID, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "refused" });
		expect(calls()).toEqual([]);
		expect(existsSync(join(real, "SKILL.md"))).toBe(true);
	});

	it("refuses a missing stage, a missing SKILL.md and a FIFO", async () => {
		stub("exit 0");
		const reader = newReader();
		send(ID, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "refused" });
		stage(ID2, { "readme.md": "x" });
		send(ID2, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(ID2)).toMatchObject({ status: "error", reason: "refused" });
		const third = "11111111111111111111111111111111";
		const staged = stage(third);
		execFileSync("mkfifo", [join(staged, "pipe")]);
		send(third, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(third)).toMatchObject({ status: "error", reason: "refused" });
		expect(calls()).toEqual([]);
	});

	it.each([
		["too many files", { stageFiles: 2 }, { "SKILL.md": "x", a: "x", b: "x" }],
		["a file over the size cap", { stageFileBytes: 8 }, { "SKILL.md": "123456789" }],
		["a tree over the total cap", { stageTotalBytes: 10 }, { "SKILL.md": "123456", a: "123456" }],
		["a tree that is too deep", { stageDepth: 2 }, { "SKILL.md": "x", "a/b/c/d.md": "x" }],
		["too many entries", { stageEntries: 2 }, { "SKILL.md": "x", "a/b.md": "x" }],
	])("refuses %s", async (_name, limits, files) => {
		stub("exit 0");
		const reader = newReader(limits);
		stage(ID, files);
		send(ID, { op: "skills_install", agent: "main", slug: "demo" });
		await reader.tick();
		expect(meta(ID)).toMatchObject({ status: "error", reason: "refused" });
		expect(calls()).toEqual([]);
	});
});

describe("stale files", () => {
	it("removes only entries older than the stale age, bounded per sweep", () => {
		let now = 1_000_000_000_000;
		const reader = newReader(
			{ staleAgeMs: 60_000, sweepMaxRemovals: 3, sweepMaxInspected: 100 },
			{ now: () => now },
		);
		const old = new Date(now - 120_000);
		const fresh = new Date(now - 1_000);
		for (let index = 0; index < 5; index++) {
			const path = join(dir, "res", `old-${index}`);
			writeFileSync(path, "x");
			utimesSync(path, old, old);
		}
		writeFileSync(join(dir, "res", "fresh"), "x");
		utimesSync(join(dir, "res", "fresh"), fresh, fresh);
		mkdirSync(join(dir, "stage", "stale-skill"));
		utimesSync(join(dir, "stage", "stale-skill"), old, old);
		// A stale symlink is removed as a link, never followed.
		writeFileSync(join(root, "outside"), "keep");
		symlinkSync(join(root, "outside"), join(dir, "req", "stale-link"));
		now += 0;
		expect(reader.sweep()).toBe(3);
		expect(reader.sweep()).toBe(3);
		expect(reader.sweep()).toBe(0);
		expect(existsSync(join(dir, "res", "fresh"))).toBe(true);
		expect(existsSync(join(dir, "stage", "stale-skill"))).toBe(false);
		expect(readFileSync(join(root, "outside"), "utf8")).toBe("keep");
	});

	it("inspects a bounded number of entries in a flooded directory", () => {
		const reader = newReader({ staleAgeMs: 1, sweepMaxInspected: 10, sweepMaxRemovals: 1000 });
		const old = new Date(Date.now() - 60_000);
		for (let index = 0; index < 50; index++) {
			const path = join(dir, "res", `flood-${index}`);
			writeFileSync(path, "x");
			utimesSync(path, old, old);
		}
		expect(reader.sweep()).toBe(10);
		expect(readdirSync(join(dir, "res"))).toHaveLength(40);
	});
});

describe("the reader process never routes through the reader transport", () => {
	it("forces direct mode although its own environment names a reader directory", async () => {
		stub(`printf '%s' '[]'`);
		const unserviced = join(root, "unserviced");
		mkdirSync(unserviced);
		const env = { [READER_ENV_VAR]: unserviced };
		expect(openClawTransport(env)).toEqual({ mode: "reader", dir: unserviced });
		const controller = new AbortController();
		const running = runOpenClawReaderCommand(
			{ ...process.env, [READER_ENV_VAR]: dir },
			controller.signal,
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		send(ID, { op: "agents_list" });
		for (let attempt = 0; attempt < 50 && !existsSync(join(dir, "res", `${ID}.json`)); attempt++)
			await new Promise((resolve) => setTimeout(resolve, 100));
		controller.abort();
		await running;
		expect(openClawTransport(env)).toEqual({ mode: "direct" });
		expect(meta(ID)).toMatchObject({ status: "ok" });
		expect(calls()).toEqual(["agents list --json"]);
	});

	it("refuses to start without an absolute reader directory", async () => {
		await expect(runOpenClawReaderCommand({})).rejects.toThrow(/not set/);
		await expect(runOpenClawReaderCommand({ [READER_ENV_VAR]: "relative/dir" })).rejects.toThrow(
			/absolute/,
		);
	});
});
