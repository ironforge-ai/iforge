import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	READER_HEARTBEAT_INTERVAL_MS,
	READER_HEARTBEAT_MAX_AGE_SECONDS,
	READER_HEARTBEAT_PATH,
	READER_HEARTBEAT_SLACK_MS,
	ReaderHeartbeat,
} from "./heartbeat";
import { READER_ENV_VAR, READER_LIMITS } from "./protocol";
import {
	OpenClawReader,
	type ReaderExecutionResult,
	type ReaderExecutors,
	runOpenClawReaderCommand,
} from "./service";

/**
 * The reader's liveness heartbeat. What it claims, and what these tests pin:
 *
 * - it is refreshed by a timer on the reader's own event loop, so a process that is frozen
 *   (SIGSTOP, `docker pause`) or whose event loop is blocked stops refreshing it;
 * - the serving loop declares, before each step, how long that step may take (an idle poll, or an
 *   operation's whole deadline plus the kill grace). The timer refreshes the file only while that
 *   declared bound holds and the last iteration succeeded, so a loop that is HUNG while the event
 *   loop still turns also goes stale, but a legitimate long read never does;
 * - it proves nothing about OpenClaw itself or about whether the next read will succeed.
 *
 * The clock and the timer are injected wherever a test needs a deterministic answer; only the two
 * real-process tests (a stopped process, a blocked event loop) use real time.
 */

const KILL_GRACE_MS = 2_000;
const HEARTBEAT_TEST_PATH = "heartbeat";

let root: string;
let path: string;
let clock: number;
let timerBeat: (() => void) | undefined;
let timerCancelled: boolean;
let timerIntervalMs: number | undefined;

const now = () => clock;

function newHeartbeat(extra: ConstructorParameters<typeof ReaderHeartbeat>[0] = {}) {
	return new ReaderHeartbeat({
		path,
		now,
		schedule: (beat, intervalMs) => {
			timerBeat = beat;
			timerIntervalMs = intervalMs;
			timerCancelled = false;
			return () => {
				timerCancelled = true;
			};
		},
		...extra,
	});
}

/** Put the file's mtime far in the past so a later refresh is unmistakable. */
function age(file = path): number {
	const old = new Date("2000-01-01T00:00:00Z");
	utimesSync(file, old, old);
	return statSync(file).mtimeMs;
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "iforge-heartbeat-"));
	path = join(root, HEARTBEAT_TEST_PATH);
	clock = 1_000_000;
	timerBeat = undefined;
	timerCancelled = false;
	timerIntervalMs = undefined;
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("the constants the driver's health command is written against", () => {
	it("keeps the contract path on the reader container's own filesystem, not in the shared volume", () => {
		expect(READER_HEARTBEAT_PATH).toBe("/tmp/iforge-openclaw-reader.heartbeat");
		expect(READER_HEARTBEAT_PATH.startsWith("/home/node/.openclaw")).toBe(false);
	});

	it("beats at least six times inside the age the probe tolerates", () => {
		expect(READER_HEARTBEAT_MAX_AGE_SECONDS).toBe(30);
		expect(READER_HEARTBEAT_INTERVAL_MS * 6).toBeLessThanOrEqual(
			READER_HEARTBEAT_MAX_AGE_SECONDS * 1_000,
		);
	});

	it("allows a step to overrun its declared bound by more than one beat", () => {
		expect(READER_HEARTBEAT_SLACK_MS).toBeGreaterThan(READER_HEARTBEAT_INTERVAL_MS);
	});
});

describe("ReaderHeartbeat", () => {
	it("writes a private regular file naming the process and the phase", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		expect(heartbeat.beat()).toBe(true);
		const stat = lstatSync(path);
		expect(stat.isFile()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			v: 1,
			pid: process.pid,
			phase: "idle",
		});
		heartbeat.stop();
	});

	it("writes at once on start and then on the timer at the heartbeat interval", () => {
		const heartbeat = newHeartbeat();
		expect(existsSync(path)).toBe(false);
		heartbeat.start();
		expect(existsSync(path)).toBe(true);
		expect(timerIntervalMs).toBe(READER_HEARTBEAT_INTERVAL_MS);
		const first = age();
		timerBeat?.();
		expect(statSync(path).mtimeMs).toBeGreaterThan(first);
		heartbeat.stop();
	});

	it("keeps refreshing while the declared bound holds", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		clock += 200 + READER_HEARTBEAT_SLACK_MS; // exactly at the bound
		const before = age();
		expect(heartbeat.beat()).toBe(true);
		expect(statSync(path).mtimeMs).toBeGreaterThan(before);
		heartbeat.stop();
	});

	it("stops refreshing once the loop overran what it declared, however alive the event loop is", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		clock += 200 + READER_HEARTBEAT_SLACK_MS + 1;
		const before = age();
		expect(heartbeat.beat()).toBe(false);
		expect(statSync(path).mtimeMs).toBe(before);
		// The timer itself keeps firing; it just refuses.
		timerBeat?.();
		expect(statSync(path).mtimeMs).toBe(before);
		heartbeat.stop();
	});

	it("renews the bound each time the loop checks in", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		for (let step = 0; step < 50; step++) {
			heartbeat.expect("idle", 200);
			clock += READER_HEARTBEAT_INTERVAL_MS;
			expect(heartbeat.beat()).toBe(true);
		}
		heartbeat.stop();
	});

	it("keeps refreshing for the whole of a legitimate 120 s read and goes stale only after it overruns", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		const deadlineMs = READER_LIMITS.operationTimeoutMs.transcript;
		heartbeat.expect("transcript", deadlineMs + KILL_GRACE_MS);
		for (let elapsed = 0; elapsed < deadlineMs; elapsed += READER_HEARTBEAT_INTERVAL_MS) {
			clock += READER_HEARTBEAT_INTERVAL_MS;
			expect(heartbeat.beat()).toBe(true);
		}
		// The executor's own kill and grace have run; the loop is given the slack after that, then not.
		clock = 1_000_000 + deadlineMs + KILL_GRACE_MS + READER_HEARTBEAT_SLACK_MS;
		expect(heartbeat.beat()).toBe(true);
		clock += 1;
		expect(heartbeat.beat()).toBe(false);
		heartbeat.stop();
	});

	it("withholds after a failed iteration and resumes after a successful one", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		heartbeat.iterationFailed();
		const before = age();
		expect(heartbeat.beat()).toBe(false);
		expect(statSync(path).mtimeMs).toBe(before);
		heartbeat.iterationSucceeded();
		expect(heartbeat.beat()).toBe(true);
		expect(statSync(path).mtimeMs).toBeGreaterThan(before);
		heartbeat.stop();
	});

	it("never throws when the file cannot be written, and counts that as not beating", () => {
		const heartbeat = newHeartbeat({ path: join(root, "missing-dir", "heartbeat") });
		expect(() => heartbeat.start()).not.toThrow();
		heartbeat.expect("idle", 200);
		expect(heartbeat.beat()).toBe(false);
		heartbeat.stop();
	});

	it("replaces a link planted at the heartbeat path and never writes through it", () => {
		const target = join(root, "target");
		writeFileSync(target, "untouched");
		symlinkSync(target, path);
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		expect(heartbeat.beat()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("untouched");
		expect(lstatSync(path).isSymbolicLink()).toBe(false);
		expect(lstatSync(path).isFile()).toBe(true);
		heartbeat.stop();
	});

	it("stop cancels the timer, removes the file and beats no more", () => {
		const heartbeat = newHeartbeat();
		heartbeat.start();
		heartbeat.expect("idle", 200);
		heartbeat.stop();
		expect(timerCancelled).toBe(true);
		expect(existsSync(path)).toBe(false);
		expect(heartbeat.beat()).toBe(false);
		expect(existsSync(path)).toBe(false);
		heartbeat.stop(); // idempotent
	});
});

// A reader whose executor we control. `release()` lets a held operation finish.
function heldExecutors(): {
	executors: ReaderExecutors;
	started: () => boolean;
	release: () => void;
} {
	let began = false;
	let release: (result: ReaderExecutionResult) => void = () => {};
	const held = new Promise<ReaderExecutionResult>((resolve) => {
		release = resolve;
	});
	return {
		executors: {
			cli: async () => {
				began = true;
				return held;
			},
			transcript: async () => {
				began = true;
				return held;
			},
		},
		started: () => began,
		release: () => release({ outcome: "timeout", code: null }),
	};
}

function sendRequest(dir: string, id: string, body: Record<string, unknown>): void {
	const requestPath = join(dir, "req", `${id}.json`);
	writeFileSync(`${requestPath}.tmp`, JSON.stringify({ v: 1, id, ...body }), { mode: 0o600 });
	renameSync(`${requestPath}.tmp`, requestPath);
}

const ID = "0123456789abcdef0123456789abcdef";

describe("the heartbeat inside the serving loop", () => {
	it("beats while the reader idles and is written by the loop that serves", async () => {
		const dir = join(root, "xchg");
		const heartbeat = newHeartbeat();
		const reader = new OpenClawReader({
			dir,
			limits: { pollIntervalMs: 10 },
			heartbeat,
		});
		const controller = new AbortController();
		const running = reader.run(controller.signal);
		await waitFor(() => existsSync(path), "the first heartbeat");
		age();
		expect(heartbeat.beat()).toBe(true);
		controller.abort();
		await running;
		// A stopped reader leaves no file that could read as alive.
		expect(existsSync(path)).toBe(false);
	});

	it("keeps beating through a read that is still inside its deadline, and catches one that outlived it", async () => {
		const dir = join(root, "xchg");
		const { executors, started, release } = heldExecutors();
		const heartbeat = newHeartbeat();
		const reader = new OpenClawReader({
			dir,
			limits: { pollIntervalMs: 10 },
			executors,
			heartbeat,
		});
		const controller = new AbortController();
		const running = reader.run(controller.signal);
		await waitFor(() => existsSync(join(dir, "req")), "the exchange directories");
		sendRequest(dir, ID, { op: "agents_list" });
		await waitFor(started, "the read to start");
		// The event loop is alive and the read is in flight: inside the 60 s deadline plus the kill
		// grace plus the slack, the heartbeat keeps beating, the whole way.
		const deadline = READER_LIMITS.operationTimeoutMs.agents_list;
		const begun = clock;
		for (let elapsed = 0; elapsed <= deadline; elapsed += READER_HEARTBEAT_INTERVAL_MS) {
			clock = begun + elapsed;
			expect(heartbeat.beat()).toBe(true);
		}
		clock = begun + deadline + KILL_GRACE_MS + READER_HEARTBEAT_SLACK_MS;
		expect(heartbeat.beat()).toBe(true);
		// The executor never answered although its own deadline and kill have long passed: the loop
		// is hung with a live event loop, and the heartbeat says so.
		clock += 1;
		const before = age();
		expect(heartbeat.beat()).toBe(false);
		expect(statSync(path).mtimeMs).toBe(before);
		release();
		controller.abort();
		await running;
	});

	it("serves the next request and resumes beating once the held read finishes", async () => {
		const dir = join(root, "xchg");
		const { executors, started, release } = heldExecutors();
		const heartbeat = newHeartbeat();
		const reader = new OpenClawReader({
			dir,
			limits: { pollIntervalMs: 10 },
			executors,
			heartbeat,
		});
		const controller = new AbortController();
		const running = reader.run(controller.signal);
		await waitFor(() => existsSync(join(dir, "req")), "the exchange directories");
		sendRequest(dir, ID, { op: "agents_list" });
		await waitFor(started, "the read to start");
		clock += 1_000_000; // far past the declared bound
		expect(heartbeat.beat()).toBe(false);
		release();
		await waitFor(
			() => existsSync(join(dir, "res", `${ID}.json`)),
			"the response of the finished read",
		);
		await waitFor(() => heartbeat.beat(), "the heartbeat to resume");
		controller.abort();
		await running;
	});

	it("withholds the beat while every tick fails and resumes when ticks succeed again", async () => {
		const dir = join(root, "xchg");
		const heartbeat = newHeartbeat();
		const reader = new OpenClawReader({ dir, limits: { pollIntervalMs: 10 }, heartbeat });
		const controller = new AbortController();
		const running = reader.run(controller.signal);
		await waitFor(() => existsSync(join(dir, "req")), "the exchange directories");
		await waitFor(() => heartbeat.beat(), "a successful iteration");
		// A hostile or broken exchange directory: every tick now throws before it can serve.
		const real = join(dir, "req");
		const moved = join(root, "req-moved");
		renameSync(real, moved);
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), real);
		await waitFor(() => !heartbeat.beat(), "the heartbeat to be withheld");
		rmSync(real);
		renameSync(moved, real);
		await waitFor(() => heartbeat.beat(), "the heartbeat to resume");
		controller.abort();
		await running;
	});

	it("is written by the service entry point when one is passed, and not at all when told none", async () => {
		const dir = join(root, "xchg");
		const controller = new AbortController();
		const heartbeat = newHeartbeat();
		const running = runOpenClawReaderCommand({ [READER_ENV_VAR]: dir }, controller.signal, {
			heartbeat,
		});
		await waitFor(() => existsSync(path), "the service's heartbeat");
		controller.abort();
		await running;
		expect(existsSync(path)).toBe(false);

		const quiet = new AbortController();
		const none = runOpenClawReaderCommand({ [READER_ENV_VAR]: dir }, quiet.signal, {
			heartbeat: null,
		});
		await waitFor(() => existsSync(join(dir, "req")), "the reader to run");
		quiet.abort();
		await none;
		expect(existsSync(path)).toBe(false);
	});
});

// A real process: the harness runs the real ReaderHeartbeat on a real timer, and the test freezes
// it the way a `docker pause`, a SIGSTOP from the gateway's side, or a blocked event loop would.
const HARNESS = `
import { ReaderHeartbeat } from ${JSON.stringify(join(import.meta.dir, "heartbeat"))};
const [path, spin] = process.argv.slice(2);
const heartbeat = new ReaderHeartbeat({ path, intervalMs: 40, slackMs: 3_600_000 });
heartbeat.start();
// A lease that never lapses: only a process that cannot run can stop the refreshes.
heartbeat.expect("idle", 3_600_000);
setInterval(() => {}, 1_000);
if (spin === "spin") setTimeout(() => { for (;;); }, 400);
`;

describe("a frozen process", () => {
	let child: ChildProcess | undefined;

	afterEach(() => {
		child?.kill("SIGKILL");
		child = undefined;
	});

	function launch(mode: "run" | "spin"): ChildProcess {
		const script = join(root, "harness.ts");
		writeFileSync(script, HARNESS);
		child = spawn(process.execPath, ["run", script, path, mode], { stdio: "ignore" });
		return child;
	}

	const mtime = () => statSync(path).mtimeMs;

	it("stops refreshing the file when SIGSTOPped and resumes after SIGCONT", async () => {
		const proc = launch("run");
		await waitFor(() => existsSync(path), "the harness's first heartbeat", 15_000);
		const seen = mtime();
		await waitFor(() => mtime() > seen, "the heartbeat to advance while running");
		proc.kill("SIGSTOP");
		await new Promise((resolve) => setTimeout(resolve, 300));
		const frozen = mtime();
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(mtime()).toBe(frozen);
		proc.kill("SIGCONT");
		await waitFor(() => mtime() > frozen, "the heartbeat to resume after SIGCONT");
	});

	it("stops refreshing the file when the event loop is blocked while the process lives", async () => {
		const proc = launch("spin");
		await waitFor(() => existsSync(path), "the harness's first heartbeat", 15_000);
		const started = mtime();
		await waitFor(() => mtime() > started, "the heartbeat to advance before the spin");
		// The spin starts 400 ms in; wait for the file to stop changing.
		let last = mtime();
		let stableSince = Date.now();
		await waitFor(
			() => {
				const current = mtime();
				if (current !== last) {
					last = current;
					stableSince = Date.now();
				}
				return Date.now() - stableSince > 700;
			},
			"the heartbeat to stop",
			15_000,
		);
		expect(proc.exitCode).toBeNull(); // alive, and not heartbeating
		expect(proc.signalCode).toBeNull();
	});
});
