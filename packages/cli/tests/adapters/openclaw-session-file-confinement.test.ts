import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionBatchScan, SessionScanBatch } from "../../src/adapters/base";
import { OpenClawAdapter } from "../../src/adapters/openclaw";
import {
	JsonlSessionSource,
	openConfinedRegularFile,
	SessionPathConfinementError,
} from "../../src/adapters/session-source";

/**
 * A session row's `sessionFile` (and a legacy row's `sessionId`) is data the gateway side
 * controls. The daemon holds the sync key in the same uid, so it must read a transcript only
 * when the path resolves (realpath: symlinks and `..` included) to a regular file inside that
 * agent's own sessions directory, and must open it without following a swapped-in symlink.
 */

const SECRET = "DUMMY-KEY-confinement-0001";
const SECRET_LINES = `${JSON.stringify({
	type: "message",
	timestamp: "2026-04-20T10:00:00.000Z",
	message: { role: "user", content: SECRET },
})}\n${JSON.stringify({
	type: "message",
	timestamp: "2026-04-20T10:00:01.000Z",
	message: { role: "assistant", content: "ok" },
})}\n`;
const LEGIT_LINES = `${JSON.stringify({
	type: "message",
	timestamp: "2026-04-20T10:00:00.000Z",
	message: { role: "user", content: "hello from inside" },
})}\n${JSON.stringify({
	type: "message",
	timestamp: "2026-04-20T10:00:01.000Z",
	message: { role: "assistant", content: "ok" },
})}\n`;

let root: string;
let home: string;
let sessionsDir: string;
let outside: string;
const saved = new Map<string, string | undefined>();

function writeInventory(row: Record<string, unknown>): void {
	writeFileSync(
		join(root, "inventory.json"),
		JSON.stringify({
			stores: [{ agentId: "main", path: join(home, ".openclaw", "agents", "main", "agent", "x") }],
			sessions: [
				{
					agentId: "main",
					key: "agent:main:forged",
					sessionId: "forged-1",
					updatedAt: Date.parse("2026-04-20T10:00:05Z"),
					...row,
				},
			],
		}),
	);
}

function installOfficialStub(): void {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	const path = join(bin, "openclaw");
	// The official transcript surfaces are unavailable, so the scan falls back to the row's file.
	writeFileSync(
		path,
		`#!/bin/sh
if [ "$1" = "sessions" ]; then cat '${join(root, "inventory.json")}'; exit 0; fi
exit 1
`,
	);
	chmodSync(path, 0o755);
	process.env.PATH = `${bin}:/usr/bin:/bin`;
}

async function scan(adapter = new OpenClawAdapter()) {
	const result: SessionBatchScan = await adapter.sessions.scan({ kind: "complete" }, new Map(), {
		signal: new AbortController().signal,
		userActivityObservedAt: Date.parse("2026-04-20T10:30:00Z"),
		materializeUserActivity: true,
	});
	const batches: SessionScanBatch[] = [];
	for await (const batch of result.batches) batches.push(batch);
	return {
		coverage: result.coverage,
		userActivity: result.userActivity,
		sessions: batches.flatMap((batch) => batch.sessions),
		issues: batches.flatMap((batch) => batch.scanIssues ?? []),
		text: JSON.stringify(batches),
	};
}

beforeEach(() => {
	for (const key of ["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_ID"])
		saved.set(key, process.env[key]);
	delete process.env.OPENCLAW_STATE_DIR;
	delete process.env.OPENCLAW_AGENT_ID;
	root = mkdtempSync(join(tmpdir(), "iforge-confinement-"));
	home = join(root, "home");
	sessionsDir = join(home, ".openclaw", "agents", "main", "sessions");
	outside = join(root, "outside");
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(join(home, ".openclaw", "agents", "main", "agent"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.jsonl"), SECRET_LINES);
	writeFileSync(join(outside, "auth-token"), `${SECRET}\n`);
	process.env.HOME = home;
	process.env.PATH = "/usr/bin:/bin";
});

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	rmSync(root, { recursive: true, force: true });
});

function expectRefused(result: Awaited<ReturnType<typeof scan>>): void {
	// Nothing uploaded, the outside content never entered the scan, the refusal is an error the
	// daemon reports, and the activity claim is unknown rather than "no user input".
	expect(result.sessions).toEqual([]);
	expect(result.text).not.toContain(SECRET);
	expect(result.issues.length).toBeGreaterThan(0);
	expect(result.issues.map((issue) => issue.reason).join(" ")).toMatch(/sessions directory/);
	expect(result.userActivity?.complete).toBe(false);
	expect(result.userActivity?.recentUserInputCount).toBeNull();
}

describe("official inventory sessionFile confinement", () => {
	it("uploads a transcript that lives inside the agent's sessions directory (control)", async () => {
		writeFileSync(join(sessionsDir, "forged-1.jsonl"), LEGIT_LINES);
		writeInventory({ sessionFile: "forged-1.jsonl" });
		installOfficialStub();
		const result = await scan();
		expect(result.sessions.map((session) => session.localSessionId)).toEqual(["forged-1"]);
		expect(result.text).toContain("hello from inside");
	});

	it("accepts an absolute path that is inside the sessions directory", async () => {
		writeFileSync(join(sessionsDir, "forged-1.jsonl"), LEGIT_LINES);
		writeInventory({ sessionFile: join(sessionsDir, "forged-1.jsonl") });
		installOfficialStub();
		expect((await scan()).sessions).toHaveLength(1);
	});

	it("accepts a symlink that stays inside the sessions directory", async () => {
		writeFileSync(join(sessionsDir, "real.jsonl"), LEGIT_LINES);
		symlinkSync("real.jsonl", join(sessionsDir, "alias.jsonl"));
		writeInventory({ sessionFile: "alias.jsonl" });
		installOfficialStub();
		expect((await scan()).sessions).toHaveLength(1);
	});

	it.each([
		["a .. escape", () => "../../../../../outside/secret.jsonl"],
		["an absolute path outside", () => join(outside, "secret.jsonl")],
		["a .. segment that returns inside", () => "../sessions/../../../../../outside/secret.jsonl"],
	])("refuses %s", async (_name, sessionFile) => {
		writeInventory({ sessionFile: sessionFile() });
		installOfficialStub();
		expectRefused(await scan());
	});

	it("refuses a symlink that points outside", async () => {
		symlinkSync(join(outside, "secret.jsonl"), join(sessionsDir, "forged-1.jsonl"));
		writeInventory({ sessionFile: "forged-1.jsonl" });
		installOfficialStub();
		expectRefused(await scan());
	});

	it("refuses a symlink to a file that is not a transcript (the sync key stand-in)", async () => {
		symlinkSync(join(outside, "auth-token"), join(sessionsDir, "forged-1.jsonl"));
		writeInventory({ sessionFile: "forged-1.jsonl" });
		installOfficialStub();
		expectRefused(await scan());
	});

	it("refuses a symlinked directory component", async () => {
		symlinkSync(outside, join(sessionsDir, "sub"));
		writeInventory({ sessionFile: "sub/secret.jsonl" });
		installOfficialStub();
		expectRefused(await scan());
	});

	it("refuses a non-canonical agent id that would climb out of agents/", async () => {
		mkdirSync(join(root, "elsewhere", "sessions"), { recursive: true });
		writeFileSync(join(root, "elsewhere", "sessions", "forged-1.jsonl"), SECRET_LINES);
		writeInventory({ agentId: "../../../../elsewhere", sessionFile: "forged-1.jsonl" });
		installOfficialStub();
		const result = await scan();
		expect(result.sessions).toEqual([]);
		expect(result.text).not.toContain(SECRET);
		expect(result.userActivity?.complete).toBe(false);
	});
});

describe("legacy sessions.json confinement", () => {
	function writeLegacyIndex(entry: Record<string, unknown>, key = "agent:main:forged"): void {
		writeFileSync(
			join(sessionsDir, "sessions.json"),
			JSON.stringify({ [key]: { updatedAt: Date.parse("2026-04-20T10:00:05Z"), ...entry } }),
		);
	}

	it("reads a transcript inside the sessions directory (control)", async () => {
		writeFileSync(join(sessionsDir, "forged-1.jsonl"), LEGIT_LINES);
		writeLegacyIndex({ sessionId: "forged-1", sessionFile: "forged-1.jsonl" });
		const result = await scan();
		expect(result.sessions.map((session) => session.localSessionId)).toEqual(["forged-1"]);
	});

	it.each([
		[
			"a .. sessionFile",
			{ sessionId: "forged-1", sessionFile: "../../../../outside/secret.jsonl" },
		],
		["an absolute sessionFile", { sessionId: "forged-1", sessionFile: "ABSOLUTE" }],
		["a sessionId that climbs out of the directory", { sessionId: "../../../../outside/secret" }],
	])("refuses %s", async (_name, entry) => {
		writeLegacyIndex(
			entry.sessionFile === "ABSOLUTE"
				? { ...entry, sessionFile: join(outside, "secret.jsonl") }
				: entry,
		);
		expectRefused(await scan());
	});

	it("refuses a symlink to outside and a symlinked directory component", async () => {
		symlinkSync(join(outside, "secret.jsonl"), join(sessionsDir, "forged-1.jsonl"));
		writeLegacyIndex({ sessionId: "forged-1", sessionFile: "forged-1.jsonl" });
		expectRefused(await scan());
		rmSync(join(sessionsDir, "forged-1.jsonl"));
		symlinkSync(outside, join(sessionsDir, "sub"));
		writeLegacyIndex({ sessionId: "forged-1", sessionFile: "sub/secret.jsonl" });
		expectRefused(await scan());
	});
});

describe("canonical activity transcripts", () => {
	it("ignores a symlink in the sessions directory that points outside", async () => {
		writeFileSync(
			join(sessionsDir, "sessions.json"),
			JSON.stringify({ "agent:main:x": { sessionId: "swapped", updatedAt: 1776247205000 } }),
		);
		symlinkSync(join(outside, "secret.jsonl"), join(sessionsDir, "swapped.jsonl"));
		const result = await scan();
		expect(result.text).not.toContain(SECRET);
		expect(result.userActivity?.lastUserInputAt).toBeNull();
	});
});

describe("confined opens never follow the final component", () => {
	it("refuses a path outside the root and a symlink to outside", async () => {
		writeFileSync(join(sessionsDir, "ok.jsonl"), LEGIT_LINES);
		symlinkSync(join(outside, "secret.jsonl"), join(sessionsDir, "link.jsonl"));
		const handle = await openConfinedRegularFile(sessionsDir, join(sessionsDir, "ok.jsonl"));
		await handle.file.close();
		await expect(
			openConfinedRegularFile(sessionsDir, join(sessionsDir, "link.jsonl")),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
		await expect(
			openConfinedRegularFile(sessionsDir, join(outside, "secret.jsonl")),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
		await expect(
			openConfinedRegularFile(sessionsDir, join(sessionsDir, "..", "..", "x")),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
	});

	it("refuses a directory, a FIFO (without blocking) and the root itself", async () => {
		execFileSync("mkfifo", [join(sessionsDir, "fifo.jsonl")]);
		await expect(
			openConfinedRegularFile(sessionsDir, join(sessionsDir, "fifo.jsonl")),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
		mkdirSync(join(sessionsDir, "dir.jsonl"));
		await expect(
			openConfinedRegularFile(sessionsDir, join(sessionsDir, "dir.jsonl")),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
		await expect(openConfinedRegularFile(sessionsDir, sessionsDir)).rejects.toBeInstanceOf(
			SessionPathConfinementError,
		);
	});

	it("refuses a file swapped for a symlink between the check and the open", async () => {
		const path = join(sessionsDir, "race.jsonl");
		writeFileSync(path, LEGIT_LINES);
		await expect(
			openConfinedRegularFile(sessionsDir, path, {
				afterResolve: () => {
					rmSync(path);
					symlinkSync(join(outside, "secret.jsonl"), path);
				},
			}),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
	});

	it("refuses a directory component swapped for a symlink between the check and the open", async () => {
		mkdirSync(join(sessionsDir, "sub"));
		writeFileSync(join(sessionsDir, "sub", "race.jsonl"), LEGIT_LINES);
		await expect(
			openConfinedRegularFile(sessionsDir, join(sessionsDir, "sub", "race.jsonl"), {
				afterResolve: () => {
					renameSync(join(sessionsDir, "sub"), join(sessionsDir, "sub.moved"));
					symlinkSync(outside, join(sessionsDir, "sub"));
					writeFileSync(join(outside, "race.jsonl"), SECRET_LINES);
				},
			}),
		).rejects.toBeInstanceOf(SessionPathConfinementError);
	});

	it("never yields outside content when a pinned source file is later swapped for a symlink", async () => {
		const path = join(sessionsDir, "pinned.jsonl");
		writeFileSync(path, LEGIT_LINES);
		const source = await JsonlSessionSource.open(path, undefined, { confineTo: sessionsDir });
		rmSync(path);
		symlinkSync(join(outside, "secret.jsonl"), path);
		const seen: string[] = [];
		await expect(
			(async () => {
				for await (const record of source.records()) seen.push(JSON.stringify(record.data));
			})(),
		).rejects.toThrow();
		expect(seen.join("")).not.toContain(SECRET);
	});
});
