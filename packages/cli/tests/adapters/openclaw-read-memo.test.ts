import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type SessionBatchScan,
	type SessionScanIssue,
	type SyncReadContext,
	scanSessionModule,
} from "../../src/adapters/base";
import { OpenClawAdapter } from "../../src/adapters/openclaw";
import { overrideReaderLimitsForTests } from "../../src/adapters/openclaw-reader/client";
import {
	ensureExchangeDirectories,
	writeExchangeFileAtomic,
} from "../../src/adapters/openclaw-reader/exchange-fs";
import {
	EMPTY_SHA256,
	encodeResponseMeta,
	parseReaderRequest,
	READER_ENV_VAR,
	READER_PROTOCOL_VERSION,
	type ReaderFailureReason,
} from "../../src/adapters/openclaw-reader/protocol";
import { resetOpenClawTransportForTests } from "../../src/adapters/openclaw-reader/transport";
import { SESSION_PROJECTION_REVISION } from "../../src/adapters/rich-event-mapping";
import { SESSION_RECORD_MAX_BYTES } from "../../src/adapters/session-source";
import { openClawUserActivityRefresh } from "../../src/lib/session-activity";
import {
	READ_BACKOFF_BASE_MS,
	READ_BACKOFF_MAX_MS,
	SessionReadMemo,
} from "../../src/lib/session-read-memo";

/**
 * The OpenClaw adapter, given a daemon memo, does not read a transcript twice for the same revision.
 * Every read here is one run of the SDK helper, which logs the session it read.
 */

const T0 = Date.parse("2026-08-14T10:00:00Z");
const OBSERVED = Date.parse("2026-08-19T00:00:00Z");

let home: string;
let reads: () => string[];
const saved = new Map<string, string | undefined>();

interface Row {
	agentId: string;
	key: string;
	sessionId: string;
	updatedAt: number;
	inputTokens?: number;
}

function writeSdk(root: string, log: string): void {
	const packageRoot = join(root, ".local", "lib", "node_modules", "openclaw");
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
		`import { appendFileSync, readFileSync } from "node:fs";
export async function readVisibleSessionTranscriptMessageEntries({ sessionId }) {
  appendFileSync(${JSON.stringify(log)}, sessionId + "\\n");
  const file = ${JSON.stringify(join(root, ".openclaw", "transcripts"))} + "/" + sessionId + ".json";
  return JSON.parse(readFileSync(file, "utf8")).messages.map((message) => ({ message }));
}
`,
	);
}

function transcript(root: string, sessionId: string, messages: unknown[]): void {
	writeFileSync(
		join(root, ".openclaw", "transcripts", `${sessionId}.json`),
		JSON.stringify({ messages }),
	);
}

const chat = (userAt: string, text = "hello") => [
	{ role: "user", content: text, timestamp: userAt },
	{ role: "assistant", content: "hi", timestamp: userAt },
];

class Fixture {
	rows: Row[] = [];
	constructor(
		readonly root: string,
		readonly adapter: OpenClawAdapter,
		private readonly inventory: { rows: Row[] },
	) {}

	add(sessionId: string, messages: unknown[], updatedAt = T0): void {
		transcript(this.root, sessionId, messages);
		this.inventory.rows.push({
			agentId: "main",
			key: `agent:main:${sessionId}`,
			sessionId,
			updatedAt,
		});
	}

	touch(sessionId: string, updatedAt: number): void {
		const row = this.inventory.rows.find((candidate) => candidate.sessionId === sessionId);
		if (row) row.updatedAt = updatedAt;
	}

	setInputTokens(sessionId: string, inputTokens: number): void {
		const row = this.inventory.rows.find((candidate) => candidate.sessionId === sessionId);
		if (row) row.inputTokens = inputTokens;
	}

	remove(sessionId: string): void {
		this.inventory.rows = this.inventory.rows.filter((row) => row.sessionId !== sessionId);
	}
}

function makeFixture(): Fixture {
	const stateRoot = join(home, ".openclaw");
	mkdirSync(join(stateRoot, "transcripts"), { recursive: true });
	mkdirSync(join(stateRoot, "agents", "main", "agent"), { recursive: true });
	const log = join(home, "sdk-reads.log");
	writeFileSync(log, "");
	writeSdk(home, log);
	reads = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
	const inventory = { rows: [] as Row[] };
	const adapter = new OpenClawAdapter(undefined, stateRoot, async () => ({
		complete: true,
		entries: [...inventory.rows],
		storePaths: new Map(),
	}));
	const fixture = new Fixture(home, adapter, inventory);
	Object.defineProperty(fixture, "rows", { get: () => inventory.rows });
	return fixture;
}

const revisionOf = (id: string, updatedAt = T0) =>
	`p${SESSION_PROJECTION_REVISION}:${id}:${updatedAt}`;

async function scan(
	adapter: OpenClawAdapter,
	revisions: ReadonlyMap<string, string>,
	context: Partial<SyncReadContext> & { readMemo?: SessionReadMemo },
	observedAt = OBSERVED,
) {
	const result: SessionBatchScan = await scanSessionModule(
		adapter.sessions,
		{ kind: "complete" },
		revisions,
		{ signal: new AbortController().signal, userActivityObservedAt: observedAt, ...context },
	);
	const sessions: string[] = [];
	const issues: SessionScanIssue[] = [];
	for await (const batch of result.batches) {
		sessions.push(...batch.sessions.map((session) => session.localSessionId));
		issues.push(...(batch.scanIssues ?? []));
	}
	return { sessions, issues, activity: result.userActivity, coverage: result.coverage };
}

beforeEach(() => {
	for (const key of ["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_ID", READER_ENV_VAR])
		saved.set(key, process.env[key]);
	home = mkdtempSync(join(tmpdir(), "iforge-read-memo-"));
	process.env.HOME = home;
	process.env.PATH = `${join(home, "bin")}:/usr/bin:/bin`;
	delete process.env.OPENCLAW_STATE_DIR;
	delete process.env.OPENCLAW_AGENT_ID;
	delete process.env[READER_ENV_VAR];
});

afterEach(() => {
	resetOpenClawTransportForTests();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	rmSync(home, { recursive: true, force: true });
});

describe("an unchanged session costs no transcript read", () => {
	it("during a baseline pass, with the activity the first read found", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("beta", chat("2026-08-17T10:00:00Z"));
		const memo = new SessionReadMemo();
		const first = await scan(fixture.adapter, new Map(), {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(first.sessions.sort()).toEqual(["alpha", "beta"]);
		expect(reads().length).toBe(2); // one read per session
		const afterFirst = reads().length;
		const revisions = new Map([
			["alpha", revisionOf("alpha")],
			["beta", revisionOf("beta")],
		]);
		const second = await scan(fixture.adapter, revisions, {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(reads().length).toBe(afterFirst);
		expect(second.sessions).toEqual([]);
		expect(second.activity).toEqual(first.activity);
		expect(first.activity).toEqual({
			lastUserInputAt: "2026-08-17T10:00:00.000Z",
			recentUserInputCount: 2,
			complete: true,
		});
	});

	it("without a memo the baseline pass reads every session, as it always did", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		const revisions = new Map([["alpha", revisionOf("alpha")]]);
		await scan(fixture.adapter, revisions, { materializeUserActivity: true });
		await scan(fixture.adapter, revisions, { materializeUserActivity: true });
		expect(reads()).toEqual(["alpha", "alpha"]);
	});

	it("counts the seven-day window of the later pass, not of the pass that read it", async () => {
		const fixture = makeFixture();
		// One input six days before the first pass, one the day before it.
		fixture.add("alpha", [
			...chat("2026-08-13T00:00:00Z", "old"),
			...chat("2026-08-18T00:00:00Z", "new"),
		]);
		const memo = new SessionReadMemo();
		const revisions = new Map([["alpha", revisionOf("alpha")]]);
		const first = await scan(fixture.adapter, new Map(), {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(first.activity?.recentUserInputCount).toBe(2);
		const reread = reads().length;
		// Three days on, the older input is outside the window.
		const later = await scan(
			fixture.adapter,
			revisions,
			{ materializeUserActivity: true, readMemo: memo },
			OBSERVED + 3 * 24 * 60 * 60 * 1000,
		);
		expect(reads().length).toBe(reread);
		expect(later.activity).toEqual({
			lastUserInputAt: "2026-08-18T00:00:00.000Z",
			recentUserInputCount: 1,
			complete: true,
		});
	});

	it("during the hosted activity refresh, without spending any of its read budget", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("beta", chat("2026-08-17T10:00:00Z"));
		const memo = new SessionReadMemo();
		const revisions = new Map([
			["alpha", revisionOf("alpha")],
			["beta", revisionOf("beta")],
		]);
		// This process has not read them yet: the refresh reads them (and claims its budget) once.
		const claims: number[] = [];
		const refresh = () => {
			const budget = openClawUserActivityRefresh(new AbortController().signal);
			return {
				claimTranscript: () => {
					claims.push(1);
					return budget.claimTranscript();
				},
			};
		};
		const warm = await scan(fixture.adapter, revisions, {
			materializeUserActivity: true,
			userActivityRefresh: refresh(),
			readMemo: memo,
		});
		expect(reads().sort()).toEqual(["alpha", "beta"]);
		expect(claims.length).toBe(2);
		const again = await scan(fixture.adapter, revisions, {
			materializeUserActivity: true,
			userActivityRefresh: refresh(),
			readMemo: memo,
		});
		expect(reads().length).toBe(2);
		expect(claims.length).toBe(2);
		expect(again.activity).toEqual(warm.activity);
	});

	it("reads a session whose revision moved on, and only that one", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("beta", chat("2026-08-17T10:00:00Z"));
		const memo = new SessionReadMemo();
		await scan(fixture.adapter, new Map(), { materializeUserActivity: true, readMemo: memo });
		const before = reads().length;
		const revisions = new Map([
			["alpha", revisionOf("alpha")],
			["beta", revisionOf("beta")],
		]);
		fixture.touch("beta", T0 + 60_000);
		transcript(home, "beta", [
			...chat("2026-08-17T10:00:00Z"),
			...chat("2026-08-18T10:00:00Z", "more"),
		]);
		const changed = await scan(fixture.adapter, revisions, {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(
			reads()
				.slice(before)
				.every((id) => id === "beta"),
		).toBe(true);
		expect(reads().slice(before).length).toBeGreaterThan(0);
		expect(changed.sessions).toEqual(["beta"]);
		expect(changed.activity).toMatchObject({
			lastUserInputAt: "2026-08-18T10:00:00.000Z",
			complete: true,
		});
	});

	it("is never taken for a session no upload has confirmed: it is read again so it can be sent", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		const memo = new SessionReadMemo();
		await scan(fixture.adapter, new Map(), { readMemo: memo });
		const before = reads().length;
		const again = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(reads().length).toBeGreaterThan(before);
		expect(again.sessions).toEqual(["alpha"]);
	});

	it("is read once and then skipped when the session is empty, which is never uploaded", async () => {
		const fixture = makeFixture();
		fixture.add("empty", []);
		const memo = new SessionReadMemo();
		const first = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(first.sessions).toEqual([]);
		const before = reads().length;
		expect(before).toBeGreaterThan(0);
		await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(reads().length).toBe(before);
		// An empty session that gains a message is a new revision and is read.
		fixture.touch("empty", T0 + 1000);
		transcript(home, "empty", chat("2026-08-16T10:00:00Z"));
		const grown = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(grown.sessions).toEqual(["empty"]);
	});

	it("reads an empty session again after a while, even when its updatedAt never moved", async () => {
		// The transcript was not written yet (or briefly missing) when the session was first read.
		const fixture = makeFixture();
		fixture.add("late", []);
		const clock = { now: 30_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		const first = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(first.sessions).toEqual([]);
		const before = reads().length;
		clock.now += READ_BACKOFF_BASE_MS - 1000;
		transcript(home, "late", chat("2026-08-16T10:00:00Z"));
		const early = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(early.sessions).toEqual([]);
		expect(reads().length).toBe(before);
		// updatedAt is the same: only the memo's own window decides.
		clock.now += 2000;
		const later = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(later.sessions).toEqual(["late"]);
		expect(reads().length).toBeGreaterThan(before);
	});

	it("forgets a session that left the inventory", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("beta", chat("2026-08-17T10:00:00Z"));
		const memo = new SessionReadMemo();
		await scan(fixture.adapter, new Map(), { materializeUserActivity: true, readMemo: memo });
		const key = (id: string) => `main\u0000${id}`;
		expect(memo.activity(key("beta"), revisionOf("beta"))).toBeDefined();
		fixture.remove("beta");
		await scan(fixture.adapter, new Map([["alpha", revisionOf("alpha")]]), {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(memo.activity(key("alpha"), revisionOf("alpha"))).toBeDefined();
		expect(memo.activity(key("beta"), revisionOf("beta"))).toBeUndefined();
	});
});

describe("a session that cannot be read backs off", () => {
	const huge = [
		{
			role: "user",
			content: "x".repeat(SESSION_RECORD_MAX_BYTES),
			timestamp: "2026-08-16T10:00:00Z",
		},
	];

	function clockedMemo() {
		const clock = { now: 10_000_000 };
		return { clock, memo: new SessionReadMemo(() => clock.now) };
	}

	it("is read once, then left alone while still reported and still keeping the activity incomplete", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("huge", huge);
		const { clock, memo } = clockedMemo();
		const revisions = new Map([["alpha", revisionOf("alpha")]]);
		const first = await scan(fixture.adapter, revisions, {
			materializeUserActivity: true,
			readMemo: memo,
		});
		expect(reads().filter((id) => id === "huge")).toHaveLength(1);
		expect(first.issues).toEqual([
			expect.objectContaining({
				reason: expect.stringContaining("exceeds"),
				kind: "permanent_skip",
			}),
		]);
		expect(first.activity?.complete).toBe(false);
		for (let pass = 0; pass < 3; pass++) {
			clock.now += 60_000;
			const again = await scan(fixture.adapter, revisions, {
				materializeUserActivity: true,
				readMemo: memo,
			});
			expect(again.issues).toEqual(first.issues);
			expect(again.activity?.complete).toBe(false);
			expect(again.activity?.recentUserInputCount).toBeNull();
			expect(again.sessions).toEqual([]);
		}
		expect(reads().filter((id) => id === "huge")).toHaveLength(1);
		// Read once (its activity was not known yet), then remembered.
		expect(reads().filter((id) => id === "alpha")).toHaveLength(1);
	});

	it("is tried again when its window runs out, with a longer window each time, up to a cap", async () => {
		const fixture = makeFixture();
		fixture.add("huge", huge);
		const { clock, memo } = clockedMemo();
		const hugeReads = () => reads().filter((id) => id === "huge").length;
		const windows: number[] = [];
		await scan(fixture.adapter, new Map(), { readMemo: memo });
		for (let attempt = 0; attempt < 7; attempt++) {
			const start = hugeReads();
			let waited = 0;
			// Step through time one minute at a time until the session is read again.
			while (hugeReads() === start && waited < 3 * 60 * 60_000) {
				clock.now += 60_000;
				waited += 60_000;
				await scan(fixture.adapter, new Map(), { readMemo: memo });
			}
			windows.push(waited);
		}
		expect(windows).toEqual([5, 10, 20, 40, 60, 60, 60].map((minutes) => minutes * 60_000));
		expect(windows[0]).toBe(READ_BACKOFF_BASE_MS);
		expect(Math.max(...windows)).toBe(READ_BACKOFF_MAX_MS);
	}, 120_000);

	it("is read at once when it changes", async () => {
		const fixture = makeFixture();
		fixture.add("huge", huge);
		const { clock, memo } = clockedMemo();
		await scan(fixture.adapter, new Map(), { readMemo: memo });
		clock.now += 60_000;
		await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(reads()).toEqual(["huge"]);
		// Trimmed to something readable: a new revision, read straight away, and now uploadable.
		fixture.touch("huge", T0 + 5000);
		transcript(home, "huge", chat("2026-08-16T10:00:00Z"));
		const fixed = await scan(fixture.adapter, new Map(), { readMemo: memo });
		expect(fixed.sessions).toEqual(["huge"]);
		expect(fixed.issues).toEqual([]);
	});

	it("without a memo is read on every pass, as it always was", async () => {
		const fixture = makeFixture();
		fixture.add("huge", huge);
		await scan(fixture.adapter, new Map(), {});
		await scan(fixture.adapter, new Map(), {});
		expect(reads()).toEqual(["huge", "huge"]);
	});

	it("fails the scan for the first two failures, then isolates a read that keeps failing on its own account", async () => {
		const fixture = makeFixture();
		// A model name over the metadata bound fails this one session's read, the same way every time.
		// It comes first in the inventory: every session behind it used to wait for it for good.
		fixture.add("odd", [{ ...chat("2026-08-16T10:00:00Z")[1], model: "m".repeat(8193) }]);
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		const { clock, memo } = clockedMemo();
		const message = /model metadata exceeds supported bounds/;
		const options = { materializeUserActivity: true, readMemo: memo };
		// Two failures in a row fail the whole scan, as they always did (a read that raced a writer works
		// the next time); the second one also starts the session's backoff.
		await expect(scan(fixture.adapter, new Map(), options)).rejects.toThrow(message);
		clock.now += 1000;
		await expect(scan(fixture.adapter, new Map(), options)).rejects.toThrow(message);
		const readsAfterTwo = reads().filter((id) => id === "odd").length;
		// From then on it is the session's own failure: reported and left alone, and the others go on.
		clock.now += 1000;
		const third = await scan(fixture.adapter, new Map(), options);
		expect(third.sessions).toEqual(["alpha"]);
		expect(third.issues).toEqual([
			expect.objectContaining({ reason: expect.stringMatching(message) }),
		]);
		expect(third.activity?.complete).toBe(false);
		expect(third.activity?.recentUserInputCount).toBeNull();
		for (let pass = 0; pass < 3; pass++) {
			clock.now += 1000;
			const again = await scan(fixture.adapter, new Map(), options);
			expect(again.sessions).toEqual(["alpha"]);
			expect(again.issues).toEqual(third.issues);
			expect(again.activity?.complete).toBe(false);
		}
		expect(reads().filter((id) => id === "odd")).toHaveLength(readsAfterTwo);
		// After the window it is read once more, still fails, and still does not stop the others.
		clock.now += READ_BACKOFF_BASE_MS;
		const later = await scan(fixture.adapter, new Map(), options);
		expect(reads().filter((id) => id === "odd")).toHaveLength(readsAfterTwo + 1);
		expect(later.sessions).toEqual(["alpha"]);
		expect(later.issues).toHaveLength(1);
	});

	it("does not take an unreadable inventory for a quiet one", async () => {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		const memo = new SessionReadMemo();
		const revisions = new Map([["alpha", revisionOf("alpha")]]);
		await scan(fixture.adapter, new Map(), { materializeUserActivity: true, readMemo: memo });
		const failing = new OpenClawAdapter(undefined, join(home, ".openclaw"), async () => {
			throw new Error("OpenClaw session inventory could not be read");
		});
		await expect(
			scan(failing, revisions, { materializeUserActivity: true, readMemo: memo }),
		).rejects.toThrow(/inventory could not be read/);
	});
});

describe("a transcript no source can deliver (no SDK, no gateway) is tried again on every pass", () => {
	// No source answering is an outage of the install (a gateway that is down, an OpenClaw without the SDK),
	// not a property of the session: it is never remembered, and the first pass after the outage reads.
	it("is read on every pass while nothing answers, and at once when something does", async () => {
		const stateRoot = join(home, ".openclaw");
		mkdirSync(join(stateRoot, "agents", "main", "agent"), { recursive: true });
		mkdirSync(join(home, "bin"), { recursive: true });
		const log = join(home, "gateway-calls.log");
		writeFileSync(log, "");
		// No SDK package at all: the read falls back to the gateway history, which this CLI refuses.
		writeFileSync(
			join(home, "bin", "openclaw"),
			`#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 1\n`,
		);
		chmodSync(join(home, "bin", "openclaw"), 0o755);
		const adapter = new OpenClawAdapter(undefined, stateRoot, async () => ({
			complete: true,
			entries: [{ agentId: "main", key: "agent:main:ghost", sessionId: "ghost", updatedAt: T0 }],
			storePaths: new Map(),
		}));
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const clock = { now: 20_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		const calls = () =>
			readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("gateway call")).length;
		try {
			// Past the first backoff window and well beyond it: nothing about an outage is remembered.
			for (let pass = 1; pass <= 4; pass++) {
				clock.now += pass === 4 ? READ_BACKOFF_BASE_MS : 1000;
				const result = await scan(adapter, new Map(), {
					materializeUserActivity: true,
					readMemo: memo,
				});
				expect(result.activity?.complete).toBe(false);
				expect(result.sessions).toEqual([]);
				expect(calls()).toBe(pass);
			}
			// The source comes back (the SDK is installed): the very next pass reads and delivers the session.
			mkdirSync(join(stateRoot, "transcripts"), { recursive: true });
			transcript(home, "ghost", chat("2026-08-16T10:00:00Z"));
			writeSdk(home, join(home, "sdk-reads.log"));
			clock.now += 1000;
			const recovered = await scan(adapter, new Map(), {
				materializeUserActivity: true,
				readMemo: memo,
			});
			expect(recovered.sessions).toEqual(["ghost"]);
			expect(recovered.activity?.complete).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});
});

/**
 * A reader that answers transcript requests from the test process (the daemon's own wait is asynchronous,
 * so a timer here serves it): `answer` decides each reply.
 */
type FakeAnswer =
	| { status: "ok"; messages: unknown[] }
	| { status: "error"; reason: ReaderFailureReason; code: number | null };

function startFakeReader(answer: (sessionId: string) => FakeAnswer) {
	const dir = join(home, "xchg");
	ensureExchangeDirectories(dir, true);
	process.env[READER_ENV_VAR] = dir;
	overrideReaderLimitsForTests({ clientPollIntervalMs: 10 });
	const served: string[] = [];
	const seen = new Set<string>();
	const timer = setInterval(() => {
		for (const name of readdirSync(join(dir, "req"))) {
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -".json".length);
			if (seen.has(id)) continue;
			seen.add(id);
			const request = parseReaderRequest(id, readFileSync(join(dir, "req", name), "utf8"));
			if (request.op !== "transcript") continue;
			served.push(request.sessionId);
			const reply = answer(request.sessionId);
			const meta = { v: READER_PROTOCOL_VERSION, id, op: "transcript" as const };
			if (reply.status === "ok") {
				const body = Buffer.from(JSON.stringify(reply.messages.map((message) => ({ message }))));
				writeExchangeFileAtomic(join(dir, "res", `${id}.out`), body);
				writeExchangeFileAtomic(
					join(dir, "res", `${id}.json`),
					encodeResponseMeta({
						...meta,
						status: "ok",
						code: 0,
						reason: null,
						bytes: body.length,
						sha256: createHash("sha256").update(body).digest("hex"),
					}),
				);
			} else {
				writeExchangeFileAtomic(
					join(dir, "res", `${id}.json`),
					encodeResponseMeta({
						...meta,
						status: "error",
						code: reply.code,
						reason: reply.reason,
						bytes: 0,
						sha256: EMPTY_SHA256,
					}),
				);
			}
		}
	}, 10);
	return {
		served,
		stop() {
			clearInterval(timer);
			overrideReaderLimitsForTests();
		},
	};
}

describe("a transcript read through the reader", () => {
	const clockedMemo = () => {
		const clock = { now: 40_000_000 };
		return { clock, memo: new SessionReadMemo(() => clock.now) };
	};

	// Every one of these is the reader's or the host's trouble, not the session's: the next pass tries again.
	const infrastructure: Array<[string, { reason: ReaderFailureReason; code: number | null }]> = [
		["a worker killed by a signal (the memory limit's OOM kill)", { reason: "exit", code: null }],
		["a worker without the SDK export (exit 2)", { reason: "exit", code: 2 }],
		["a worker that exited 137", { reason: "exit", code: 137 }],
		["a worker the reader could not start", { reason: "spawn_failed", code: null }],
		["a response the reader could not write", { reason: "internal", code: null }],
	];
	for (const [label, failure] of infrastructure) {
		it(`tries again on every pass after ${label}, and never remembers it`, async () => {
			const fixture = makeFixture();
			fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
			const reader = startFakeReader(() => ({ status: "error", ...failure }));
			const { clock, memo } = clockedMemo();
			try {
				for (let pass = 1; pass <= 4; pass++) {
					clock.now += pass === 4 ? READ_BACKOFF_MAX_MS : 1000;
					await expect(scan(fixture.adapter, new Map(), { readMemo: memo })).rejects.toThrow(
						/OpenClaw reader could not run transcript/,
					);
					expect(reader.served).toHaveLength(pass);
				}
			} finally {
				reader.stop();
			}
		});
	}

	it("backs a read that threw in the worker (exit 1) off from the second failure, and isolates it from the third", async () => {
		const fixture = makeFixture();
		fixture.add("bad", chat("2026-08-16T10:00:00Z"));
		fixture.add("good", chat("2026-08-17T10:00:00Z"));
		const reader = startFakeReader((sessionId) =>
			sessionId === "bad"
				? { status: "error", reason: "exit", code: 1 }
				: { status: "ok", messages: chat("2026-08-17T10:00:00Z") },
		);
		const { clock, memo } = clockedMemo();
		const options = { materializeUserActivity: true, readMemo: memo };
		const badReads = () => reader.served.filter((id) => id === "bad").length;
		try {
			// Two failures in a row fail the scan (as before); the second starts the backoff.
			await expect(scan(fixture.adapter, new Map(), options)).rejects.toThrow(/exit 1/);
			clock.now += 1000;
			await expect(scan(fixture.adapter, new Map(), options)).rejects.toThrow(/exit 1/);
			expect(badReads()).toBe(2);
			// Then it is the session's own: reported, left alone without a read, the others go on.
			clock.now += 1000;
			const third = await scan(fixture.adapter, new Map(), options);
			expect(third.sessions).toEqual(["good"]);
			expect(third.issues).toHaveLength(1);
			expect(third.activity?.complete).toBe(false);
			expect(third.activity?.recentUserInputCount).toBeNull();
			expect(badReads()).toBe(2);
			for (let pass = 0; pass < 3; pass++) {
				clock.now += 1000;
				const again = await scan(fixture.adapter, new Map(), options);
				expect(again.sessions).toEqual(["good"]);
				expect(again.issues).toEqual(third.issues);
				expect(again.activity?.complete).toBe(false);
			}
			expect(badReads()).toBe(2);
			clock.now += READ_BACKOFF_BASE_MS;
			const later = await scan(fixture.adapter, new Map(), options);
			expect(badReads()).toBe(3);
			expect(later.sessions).toEqual(["good"]);
		} finally {
			reader.stop();
		}
	});
});

describe("an upload's resolve reuses a recent inventory instead of listing every session again", () => {
	function counted() {
		const fixture = makeFixture();
		fixture.add("alpha", chat("2026-08-16T10:00:00Z"));
		fixture.add("beta", chat("2026-08-17T10:00:00Z"));
		let listings = 0;
		const rows = (fixture as unknown as { inventory: { rows: Row[] } }).inventory;
		const adapter = new OpenClawAdapter(undefined, join(home, ".openclaw"), async () => {
			listings++;
			// A listing is a snapshot: later changes to a row must not reach a listing that was already made.
			return {
				complete: true,
				entries: rows.rows.map((row) => ({ ...row })),
				storePaths: new Map(),
			};
		});
		return { fixture, adapter, listings: () => listings };
	}
	const clockedMemo = () => {
		const clock = { now: 50_000_000 };
		return { clock, memo: new SessionReadMemo(() => clock.now) };
	};
	const ctx = (memo: SessionReadMemo) => ({
		signal: new AbortController().signal,
		streaming: true,
		readMemo: memo,
	});

	it("lists once for several resolves inside the reuse window, and again after it", async () => {
		const { adapter, listings } = counted();
		const { clock, memo } = clockedMemo();
		for (const id of ["alpha", "beta", "alpha"]) {
			const session = await adapter.sessions.resolve(id, ctx(memo));
			expect(session?.localSessionId).toBe(id);
		}
		expect(listings()).toBe(1);
		clock.now += 60_000;
		await adapter.sessions.resolve("beta", ctx(memo));
		expect(listings()).toBe(2);
	});

	it("serves a resolve from the listing a scan just made", async () => {
		const { adapter, listings } = counted();
		const { memo } = clockedMemo();
		await scan(adapter, new Map(), { readMemo: memo });
		expect(listings()).toBe(1);
		await adapter.sessions.resolve("alpha", ctx(memo));
		expect(listings()).toBe(1);
	});

	it("lists afresh when the session changed after the scan read it, so what is uploaded agrees with itself", async () => {
		const { fixture, adapter, listings } = counted();
		const { memo } = clockedMemo();
		await scan(adapter, new Map(), { readMemo: memo });
		expect(listings()).toBe(1);
		// A turn lands between the scan and the upload: a new message, a newer updatedAt, more tokens. The
		// upload's content hash covers the messages only, so a stale count would never be corrected later.
		transcript(home, "alpha", [
			...chat("2026-08-16T10:00:00Z"),
			...chat("2026-08-18T10:00:00Z", "again"),
		]);
		fixture.touch("alpha", T0 + 5000);
		fixture.setInputTokens("alpha", 99);
		const session = await adapter.sessions.resolve("alpha", ctx(memo));
		expect(session?.messageCount).toBe(4);
		expect(session?.inputTokens).toBe(99);
		expect(session?.sourceRevision).toBe(revisionOf("alpha", T0 + 5000));
		expect(listings()).toBe(2);
		// That listing is the fresh one now: the next lookup of the settled session reuses it.
		await adapter.sessions.resolve("alpha", ctx(memo));
		expect(listings()).toBe(2);
	});

	it("never serves a scan from it: a scan always lists afresh", async () => {
		const { adapter, listings } = counted();
		const { memo } = clockedMemo();
		await scan(adapter, new Map(), { readMemo: memo });
		await scan(adapter, new Map(), { readMemo: memo });
		expect(listings()).toBe(2);
	});

	it("still reads the transcript afresh: content that changed since the listing is what gets uploaded", async () => {
		const { fixture, adapter } = counted();
		const { memo } = clockedMemo();
		const before = await adapter.sessions.resolve("alpha", ctx(memo));
		expect(before?.messageCount).toBe(2);
		transcript(home, "alpha", [
			...chat("2026-08-16T10:00:00Z"),
			...chat("2026-08-18T10:00:00Z", "again"),
		]);
		const after = await adapter.sessions.resolve("alpha", ctx(memo));
		expect(after?.messageCount).toBe(4);
		expect(fixture.rows.length).toBe(2);
	});

	it("without a memo every resolve lists, as before", async () => {
		const { adapter, listings } = counted();
		await adapter.sessions.resolve("alpha", {
			signal: new AbortController().signal,
			streaming: true,
		});
		await adapter.sessions.resolve("beta", {
			signal: new AbortController().signal,
			streaming: true,
		});
		expect(listings()).toBe(2);
	});
});
