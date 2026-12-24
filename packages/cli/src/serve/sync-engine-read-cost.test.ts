import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentType } from "../adapters/agent-types";
import type { SessionModule } from "../adapters/base";
import { OpenClawAdapter } from "../adapters/openclaw";
import { SESSION_PROJECTION_REVISION } from "../adapters/rich-event-mapping";
import { SESSION_RECORD_MAX_BYTES } from "../adapters/session-source";
import { canonicalApiOrigin } from "../lib/api-origin";
import { setAuth, setConfig } from "../lib/config";
import { readSessionsLock } from "../lib/sessions-lock";
import {
	readRuntimeUserActivityState,
	runtimeUserActivityStatePath,
} from "../runtime/user-activity-state";
import { type QueueItem, RetryQueue } from "./queue";
import * as sessionsWatcher from "./sessions-watcher";
import { queuedSessionRevisions, runSyncEngine } from "./sync-engine";

/**
 * What a daemon scan pass costs in OpenClaw transcript reads (each one is a CLI process: through the hosted
 * keyless reader about 5 s of its CPU).
 *
 * A pass over unchanged sessions must be free. It used to be free only while the runtime's user-activity
 * state was KNOWN: one session the daemon cannot read (a record over the 8 MiB limit, or a transcript over
 * the reader's output cap) keeps the state `unknown` for good, `unknown` makes every complete pass a
 * "baseline" pass, and a baseline pass reads every session again whatever its revision says. The blocked
 * session itself had no revision to match, so it was read in full on every pass as well.
 */

interface Fixture {
	root: string;
	/** Session ids read through the OpenClaw SDK helper, in order. */
	reads(): string[];
	/** How many times the CLI was asked to list every session. */
	listings(): number;
	writeInventory(sessions: Record<string, number>): void;
	writeTranscript(sessionId: string, messages: Array<Record<string, unknown>>): void;
}

function createFixture(root: string): Fixture {
	const stateRoot = join(root, ".openclaw");
	const bin = join(root, "bin");
	const log = join(root, "sdk-reads.log");
	mkdirSync(join(stateRoot, "agents", "main", "sessions"), { recursive: true });
	mkdirSync(bin);
	writeFileSync(log, "");
	writeFileSync(
		join(bin, "openclaw"),
		`#!/bin/sh
if [ "$1" = "sessions" ]; then echo listed >> "${log}.listings"; cat "$HOME/.openclaw/inventory.json"; exit; fi
if [ "$1 $2" = "agents list" ]; then printf '[{"id":"main","workspace":"%s"}]' "$HOME"; exit; fi
exit 1
`,
		{ mode: 0o755 },
	);
	const sdkRoot = join(root, ".local", "lib", "node_modules", "openclaw");
	mkdirSync(sdkRoot, { recursive: true });
	writeFileSync(
		join(sdkRoot, "package.json"),
		JSON.stringify({
			name: "openclaw",
			exports: { "./plugin-sdk/session-transcript-runtime": "./transcript.mjs" },
		}),
	);
	writeFileSync(
		join(sdkRoot, "transcript.mjs"),
		`import { appendFileSync, readFileSync } from "node:fs";
export function readVisibleSessionTranscriptMessageEntries({ sessionId }) {
  appendFileSync(${JSON.stringify(log)}, sessionId + "\\n");
  const file = new URL("../../../../.openclaw/" + sessionId + ".json", import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")).messages.map((message) => ({ message }));
}
`,
	);
	return {
		root,
		reads: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
		listings: () =>
			existsSync(`${log}.listings`)
				? readFileSync(`${log}.listings`, "utf8").split("\n").filter(Boolean).length
				: 0,
		writeInventory(sessions) {
			writeFileSync(
				join(stateRoot, "inventory.json"),
				JSON.stringify({
					sessions: Object.entries(sessions).map(([sessionId, updatedAt]) => ({
						sessionId,
						agentId: "main",
						key: `agent:main:${sessionId}`,
						updatedAt,
					})),
				}),
			);
		},
		writeTranscript(sessionId, messages) {
			writeFileSync(join(stateRoot, `${sessionId}.json`), JSON.stringify({ messages }));
		},
	};
}

async function until(
	label: string,
	condition: () => boolean,
	timeoutMs = 20_000,
	describeState: () => string = () => "",
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline)
			throw new Error(`timed out waiting for ${label}: ${describeState()}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

interface EngineRun {
	requests: string[];
	uploaded: string[];
	batchSessions: string[];
	heartbeatErrors: Array<string | null>;
	logs: string[];
}

/**
 * Run the real engine over a stub OpenClaw (its CLI inventory and SDK transcript helper) with the session
 * watcher replaced by `script`, which decides when each further complete pass happens.
 */
async function withEngine(
	script: (control: {
		fixture: Fixture;
		run: EngineRun;
		pass(): Promise<void>;
		healthy: string[];
	}) => Promise<void>,
	options: {
		healthy: string[];
		blocked: string[];
		holdUploads?: Promise<void>;
		/** Runs after the daemon's config and state are in place and before the engine starts. */
		prepare?: () => Promise<void> | void;
		/** Receives the source revisions every scan was handed (a copy per scan). */
		knownRevisions?: Array<ReadonlyMap<string, string>>;
		/** Run a session-less stub of this adapter type instead of OpenClaw. */
		stubAgentType?: "codex";
	},
): Promise<EngineRun> {
	const root = mkdtempSync(join(tmpdir(), "iforge-read-cost-"));
	const env = new Map(
		["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_ID"].map((key) => [
			key,
			process.env[key],
		]),
	);
	const originalFetch = globalThis.fetch;
	const originalStderrWrite = process.stderr.write;
	const originalExitCode = process.exitCode;
	const run: EngineRun = {
		requests: [],
		uploaded: [],
		batchSessions: [],
		heartbeatErrors: [],
		logs: [],
	};
	const abortController = new AbortController();
	const watcher = spyOn(sessionsWatcher, "watchSessions");
	let scanSpy: { mockRestore(): void } | undefined;
	try {
		const fixture = createFixture(root);
		const updatedAt = Date.parse("2026-04-20T10:00:00Z");
		const inventory: Record<string, number> = {};
		for (const id of options.healthy) {
			inventory[id] = updatedAt;
			fixture.writeTranscript(id, [
				{ role: "user", timestamp: "2026-04-20T10:00:00Z", content: `hello ${id}` },
				{ role: "assistant", timestamp: "2026-04-20T10:00:05Z", content: "hi" },
			]);
		}
		for (const id of options.blocked) {
			inventory[id] = updatedAt;
			fixture.writeTranscript(id, [
				{
					role: "user",
					timestamp: "2026-04-20T10:00:00Z",
					content: "x".repeat(SESSION_RECORD_MAX_BYTES),
				},
			]);
		}
		fixture.writeInventory(inventory);

		process.env.HOME = root;
		process.env.PATH = `${join(root, "bin")}:${process.env.PATH ?? ""}`;
		process.env.OPENCLAW_STATE_DIR = join(root, ".openclaw");
		delete process.env.OPENCLAW_AGENT_ID;
		// The daemon's state root is under HOME: credentials and the API origin are stored there.
		setConfig({ apiUrl: "https://cloud.example.test" });
		setAuth({
			apiKey: "iforge_test_token",
			userId: "test-user",
			endpointBinding: { version: 1, cloudApiOrigin: "https://cloud.example.test" },
		});
		process.exitCode = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = input instanceof Request ? input : new Request(input, init);
			const path = new URL(request.url).pathname;
			run.requests.push(`${request.method} ${path}`);
			if (path === "/v1/agents/agent-openclaw")
				return Response.json({ id: "agent-openclaw", default_project_id: "project-1" });
			if (path === "/v1/agents/agent-openclaw/profiles")
				return Response.json(request.method === "GET" ? [] : {});
			if (path === "/v1/sessions/upload-capabilities") return new Response(null, { status: 404 });
			if (path === "/v1/sessions/batch") {
				await options.holdUploads;
				const body = (await request.json()) as { sessions: Array<{ local_session_id: string }> };
				for (const session of body.sessions) run.batchSessions.push(session.local_session_id);
				return Response.json({ needs_content: body.sessions.map((s) => s.local_session_id) });
			}
			if (path.startsWith("/v1/sessions/") && path.endsWith("/upload")) {
				const contentHash = (await request.formData()).get("expected_content_hash");
				if (typeof contentHash !== "string") return new Response(null, { status: 400 });
				run.uploaded.push(path.split("/")[3] ?? path);
				return Response.json({ status: "uploaded", content_hash: contentHash });
			}
			if (path === "/v1/agents/agent-openclaw/sync-heartbeat") {
				const body = (await request.json()) as { last_sync_error: string | null };
				run.heartbeatErrors.push(body.last_sync_error);
				return new Response(null, { status: 204 });
			}
			return new Response(`Unexpected request: ${path}`, { status: 500 });
		}) as typeof fetch;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			run.logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		}) as typeof process.stderr.write;

		const finished = Promise.withResolvers<void>();
		watcher.mockImplementation(async ({ onPathStable }) => {
			try {
				await script({
					fixture,
					run,
					healthy: options.healthy,
					pass: async () => {
						await onPathStable({ kind: "rescan" });
					},
				});
				finished.resolve();
			} catch (error) {
				finished.reject(error);
			}
		});
		await options.prepare?.();
		const deadline = setTimeout(() => abortController.abort(), 60_000);
		const openclaw = new OpenClawAdapter();
		const known = options.knownRevisions;
		const sessions: SessionModule = options.stubAgentType
			? {
					contentProtocol: async () => "snapshot-v1",
					collect: async () => ({ sessions: [], coverage: "complete", dedupedCount: 0 }),
					scan: async (_request, revisions) => {
						known?.push(new Map(revisions));
						return { coverage: "complete", batches: (async function* () {})() };
					},
					resolve: async () => null,
					watchPaths: () => [],
				}
			: openclaw.sessions;
		// OpenClaw's scans run in the readers of its profiles (separate adapters), so the spy sits on the class.
		if (known && !options.stubAgentType) {
			const prototype = OpenClawAdapter.prototype as unknown as {
				scanSessions: (...args: unknown[]) => unknown;
			};
			const original = prototype.scanSessions;
			scanSpy = spyOn(prototype, "scanSessions").mockImplementation(function (
				this: unknown,
				...args: unknown[]
			) {
				known.push(new Map(args[1] as ReadonlyMap<string, string>));
				return Reflect.apply(original, this, args);
			});
		}
		const running = runSyncEngine({
			environmentId: "agent-openclaw",
			adapter: {
				agentType: options.stubAgentType ?? openclaw.agentType,
				detect: () => openclaw.detect(),
				getVersion: () => openclaw.getVersion(),
				sessions,
			},
			abort: abortController.signal,
			abortController,
			heartbeatIntervalMs: 10,
		});
		try {
			await Promise.race([running, finished.promise]);
			await finished.promise;
		} finally {
			clearTimeout(deadline);
			abortController.abort();
			await running;
		}
		return run;
	} finally {
		watcher.mockRestore();
		scanSpy?.mockRestore();
		globalThis.fetch = originalFetch;
		process.stderr.write = originalStderrWrite;
		process.exitCode = originalExitCode ?? 0;
		for (const [key, value] of env) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	}
}

/** Every healthy session uploaded once and its source revision stored: nothing is in flight. */
function settled(run: EngineRun, healthy: string[]): boolean {
	const entries = Object.values(readSessionsLock().sessions);
	return (
		healthy.every((id) => run.uploaded.includes(id)) &&
		healthy.every((id) =>
			entries.some((entry) => entry.source_session_key === id && entry.source_revision),
		)
	);
}

describe("OpenClaw scan passes over unchanged sessions", () => {
	it("cost no transcript read while a blocked session keeps the activity state unknown", async () => {
		let afterSettling = 0;
		let readsAfterSettling: string[] = [];
		let state: ReturnType<typeof readRuntimeUserActivityState> = null;
		const run = await withEngine(
			async ({ fixture, run, pass, healthy }) => {
				await until(
					"the first uploads",
					() => settled(run, healthy),
					20_000,
					() =>
						JSON.stringify({
							requests: run.requests,
							reads: fixture.reads(),
							batch: run.batchSessions,
							uploaded: run.uploaded,
							lock: readSessionsLock().sessions,
							logs: run.logs.map((l) => l.slice(0, 220)),
						}),
				);
				// Flush: whatever was still pending after the uploads is read now, once.
				await pass();
				afterSettling = fixture.reads().length;
				for (let index = 0; index < 3; index++) await pass();
				readsAfterSettling = fixture.reads().slice(afterSettling);
				state = readRuntimeUserActivityState(runtimeUserActivityStatePath("openclaw"));
			},
			{ healthy: ["alpha", "beta", "gamma"], blocked: ["huge"] },
		);
		// Three further complete passes over four unchanged sessions: no healthy session is read again and the
		// blocked one is not retried straight away either.
		expect(readsAfterSettling).toEqual([]);
		// The blocked session stays visible (a skipped-source warning) and the activity state stays unknown.
		expect(
			run.logs.filter((line) => line.includes('"event":"engine.session_source_skipped"')),
		).toHaveLength(1);
		expect(state).toMatchObject({ classification: "unknown", recentUserInputCount: null });
	}, 90_000);

	it("still read and upload a session that changed, and only that one", async () => {
		let readsAfterChange: string[] = [];
		const run = await withEngine(
			async ({ fixture, run, pass, healthy }) => {
				await until("the first uploads", () => settled(run, healthy));
				await pass();
				await pass();
				const quiet = fixture.reads().length;
				const before = run.batchSessions.length;
				// "beta" moves on: new message, newer updatedAt.
				fixture.writeTranscript("beta", [
					{ role: "user", timestamp: "2026-04-20T10:00:00Z", content: "hello beta" },
					{ role: "assistant", timestamp: "2026-04-20T10:00:05Z", content: "hi" },
					{ role: "user", timestamp: "2026-04-20T11:00:00Z", content: "and again" },
				]);
				fixture.writeInventory({
					alpha: Date.parse("2026-04-20T10:00:00Z"),
					beta: Date.parse("2026-04-20T11:00:00Z"),
					gamma: Date.parse("2026-04-20T10:00:00Z"),
					huge: Date.parse("2026-04-20T10:00:00Z"),
				});
				await pass();
				await until(
					"the changed session reaches the backend",
					() => run.batchSessions.length > before,
				);
				readsAfterChange = fixture.reads().slice(quiet);
			},
			{ healthy: ["alpha", "beta", "gamma"], blocked: ["huge"] },
		);
		expect(run.batchSessions.at(-1)).toBe("beta");
		// Alpha, gamma and the blocked session are not read for the sake of beta's change.
		expect(readsAfterChange.filter((id) => id !== "beta")).toEqual([]);
		expect(readsAfterChange).toContain("beta");
	}, 90_000);

	it("cost no transcript read for a session that is already waiting in the upload queue", async () => {
		const release = Promise.withResolvers<void>();
		let quiet = 0;
		let readsWhileQueued: string[] = [];
		const run = await withEngine(
			async ({ fixture, run, pass, healthy }) => {
				// The first upload is held at the backend: the other sessions wait in the queue behind it.
				await until("the scan to read every session", () =>
					healthy.every((id) => fixture.reads().includes(id)),
				);
				// The reads have stopped when none has happened for a while (each one is a process of its own).
				let size = -1;
				let since = Date.now();
				await until(
					"the reads to stop",
					() => {
						const now = fixture.reads().length;
						if (now !== size) {
							size = now;
							since = Date.now();
						}
						return Date.now() - since >= 1_500;
					},
					20_000,
					() => String(size),
				);
				quiet = fixture.reads().length;
				await pass();
				await pass();
				readsWhileQueued = fixture.reads().slice(quiet);
				release.resolve();
				await until("every upload", () => healthy.every((id) => run.uploaded.includes(id)));
			},
			{ healthy: ["alpha", "beta", "gamma"], blocked: [], holdUploads: release.promise },
		);
		// Two further passes while all three sessions are queued or in flight: nothing to read, nothing to send twice.
		expect(readsWhileQueued).toEqual([]);
		expect(run.uploaded.sort()).toEqual(["alpha", "beta", "gamma"]);
	}, 90_000);
});

describe("uploading sessions", () => {
	it("lists the sessions once for several uploads, not once per upload", async () => {
		let listings = 0;
		const run = await withEngine(
			async ({ fixture, run, healthy }) => {
				await until("the uploads", () => healthy.every((id) => run.uploaded.includes(id)));
				listings = fixture.listings();
			},
			{ healthy: ["alpha", "beta", "gamma", "delta"], blocked: [] },
		);
		expect(run.uploaded.sort()).toEqual(["alpha", "beta", "delta", "gamma"]);
		// The scan lists them; each upload's own lookup used to list them all again (five listings here).
		expect(listings).toBeLessThanOrEqual(2);
	}, 90_000);
});

describe("queuedSessionRevisions", () => {
	const base = { enqueued_at: "2026-01-01T00:00:00Z", attempts: 0, version: 1 };
	const fence: { apiOrigin: string; environmentId: string; adapter: AgentType } = {
		apiOrigin: "https://cloud.example.test",
		environmentId: "agent-1",
		adapter: "openclaw",
	};
	const ours = {
		api_origin: fence.apiOrigin,
		environment_id: fence.environmentId,
		adapter: fence.adapter,
	};

	it("names the revision of every queued session of this fence by its source key, and nothing else", () => {
		const items: QueueItem[] = [
			{
				...base,
				...ours,
				kind: "session_push",
				local_session_id: "a",
				content_hash: "h",
				source_session_key: "a",
				source_revision: "p1:a:1",
			},
			// An item queued before revisions were recorded, and one queued under a profile key.
			{ ...base, ...ours, kind: "session_push", local_session_id: "b", content_hash: "h" },
			{
				...base,
				...ours,
				kind: "session_push",
				local_session_id: "c",
				content_hash: "h",
				source_session_key: "profile/c",
				source_revision: "p1:c:3",
			},
			{ ...base, kind: "skill_delete", skill_key: "x", agent_id: "agent", project_id: "project" },
		];
		expect([...queuedSessionRevisions(items, fence)]).toEqual([
			["a", "p1:a:1"],
			["profile/c", "p1:c:3"],
		]);
	});

	it("leaves out an item of another API origin, another agent, another adapter, or without a fence", () => {
		const item = (
			key: string,
			fenced: Partial<typeof ours> | null,
		): Extract<QueueItem, { kind: "session_push" }> => ({
			...base,
			...(fenced === null ? {} : { ...ours, ...fenced }),
			kind: "session_push",
			local_session_id: key,
			content_hash: "h",
			source_session_key: key,
			source_revision: `p1:${key}:1`,
		});
		const items: QueueItem[] = [
			item("mine", {}),
			item("other-origin", { api_origin: "https://other.example.test" }),
			item("other-agent", { environment_id: "agent-2" }),
			item("other-adapter", { adapter: "codex" }),
			item("legacy", null),
		];
		expect([...queuedSessionRevisions(items, fence).keys()]).toEqual(["mine"]);
	});
});

describe("what a scan is told about the sessions waiting in the queue", () => {
	const updatedAt = Date.parse("2026-04-20T10:00:00Z");
	const waiting = (
		agentType: "openclaw" | "codex",
		entries: Array<{ key: string; origin?: string; environmentId?: string }>,
	) => {
		return async () => {
			const queue = new RetryQueue({ agentType });
			for (const entry of entries)
				queue.enqueue({
					kind: "session_push",
					local_session_id: entry.key,
					content_hash: "hash",
					api_origin: canonicalApiOrigin(entry.origin ?? "https://cloud.example.test"),
					environment_id: entry.environmentId ?? "agent-openclaw",
					adapter: agentType,
					source_session_key: entry.key,
					source_revision: `p${SESSION_PROJECTION_REVISION}:${entry.key}:${updatedAt}`,
					enqueued_at: new Date().toISOString(),
					attempts: 0,
				});
			await queue.flushPersist();
		};
	};

	it("names only the sessions queued for this agent at this API origin", async () => {
		const known: Array<ReadonlyMap<string, string>> = [];
		await withEngine(
			async ({ pass }) => {
				await pass();
			},
			{
				healthy: [],
				blocked: [],
				knownRevisions: known,
				prepare: waiting("openclaw", [
					{ key: "mine" },
					{ key: "elsewhere-agent", environmentId: "agent-other" },
					{ key: "elsewhere-origin", origin: "https://other.example.test" },
				]),
			},
		);
		expect(known.length).toBeGreaterThan(0);
		// A leftover item of another origin or agent must not hide this agent's session from its scan.
		expect([...(known[0]?.keys() ?? [])]).toEqual(["mine"]);
	}, 90_000);

	it("names none for an adapter whose scans were never told about the queue", async () => {
		const known: Array<ReadonlyMap<string, string>> = [];
		await withEngine(
			async ({ pass }) => {
				await pass();
			},
			{
				healthy: [],
				blocked: [],
				knownRevisions: known,
				stubAgentType: "codex",
				prepare: waiting("codex", [{ key: "mine" }]),
			},
		);
		expect(known.length).toBeGreaterThan(0);
		expect([...(known[0]?.keys() ?? [])]).toEqual([]);
	}, 90_000);
});
