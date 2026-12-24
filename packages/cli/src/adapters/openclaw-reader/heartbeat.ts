import { log } from "../../serve/log";
import { removeExchangeEntry, writeExchangeFileAtomic } from "./exchange-fs";

/**
 * The reader's liveness heartbeat, read by the container's own Docker health check.
 *
 * WHY. The reader container inherits the runtime image's HEALTHCHECK, which probes the gateway
 * through the shared network namespace. A hung or frozen reader therefore reads `healthy` to Docker
 * and to the hosted driver and is never recreated, while every daemon read fails closed. The driver
 * now gives the reader a health check of its own (`READER_HEALTH_CMD` in iforge-hosted
 * `app/compute/driver_real.py`), which passes while this file is fresh.
 *
 * WHAT IT PROVES, stated precisely. The file is refreshed by a timer on the reader's own event loop,
 * and only while BOTH hold: (1) the serving loop checked in within the bound it declared for what it
 * is doing (an idle poll, or one operation's deadline plus the kill grace, each plus
 * {@link READER_HEARTBEAT_SLACK_MS}), and (2) its last iteration did not throw. So a fresh file
 * means: the process is running, its event loop is turning, the request loop is iterating inside
 * its own deadlines and is not failing every tick. It stops being refreshed when:
 *
 *  - the process is frozen (SIGSTOP, `docker pause`) or its event loop is blocked: the timer cannot
 *    fire;
 *  - the loop is hung while the event loop still turns (a promise that never settles, an operation
 *    that outlived its own kill): the declared bound lapses and the timer refuses to refresh;
 *  - every tick throws (a broken or hostile exchange directory): nothing can be served.
 *
 * A reader busy with a legitimate read of up to the 120 s deadline is NOT flagged: the timer keeps
 * firing and the declared bound covers the whole operation.
 *
 * WHAT IT DOES NOT PROVE. That OpenClaw works or that the next read will succeed (a read can fail
 * with a closed reason and the loop is still alive), or that a read finishes faster than its
 * deadline: a read hung just inside its 60-120 s bound looks the same as a slow one until the bound
 * lapses.
 *
 * WHERE IT LIVES. On the reader container's own filesystem (`/tmp`, no mount, no second environment
 * variable), not in the exchange directory: that directory is in the runtime-state volume, which
 * the gateway writes, so a plain write there would mask a wedged reader. The residual risk is the
 * same as the rest of the reader's trust model and no larger: the reader shares the gateway's PID
 * namespace and uid, so a gateway-side process can already signal the reader (SIGSTOP, SIGKILL) and
 * can reach this file through `/proc/<reader pid>/root/tmp`. It can therefore keep a wedged reader
 * reading healthy. That costs availability only (the daemon's reads time out closed and a visible
 * sync error is raised), never the sync key, which the reader never holds and the gateway side
 * cannot reach (D-08).
 *
 * The file's modification time is what the probe reads; the content (a small JSON object naming the
 * pid and the phase) is for an operator reading it with `docker exec`.
 */

/** The contract with the driver: its health command reads this path. */
export const READER_HEARTBEAT_PATH = "/tmp/iforge-openclaw-reader.heartbeat";
/** The timer's period. Six beats fit inside the age the probe tolerates. */
export const READER_HEARTBEAT_INTERVAL_MS = 5_000;
/**
 * Added to every bound the loop declares: sync filesystem work, a garbage collection, the cgroup's
 * CPU throttle and a loaded host can delay a step. Larger than one beat.
 */
export const READER_HEARTBEAT_SLACK_MS = 10_000;
/** The file age the driver's health command tolerates. The driver holds the same number. */
export const READER_HEARTBEAT_MAX_AGE_SECONDS = 30;

const FORMAT_VERSION = 1;

export interface ReaderHeartbeatOptions {
	/** Where to write. Defaults to {@link READER_HEARTBEAT_PATH}. */
	path?: string;
	intervalMs?: number;
	slackMs?: number;
	/** Clock for the declared bounds; tests inject one. */
	now?: () => number;
	/** Replace the interval timer (tests). Returns the function that cancels it. */
	schedule?: (beat: () => void, intervalMs: number) => () => void;
}

function realSchedule(beat: () => void, intervalMs: number): () => void {
	const timer = setInterval(beat, intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

export class ReaderHeartbeat {
	private readonly path: string;
	private readonly intervalMs: number;
	private readonly slackMs: number;
	private readonly now: () => number;
	private readonly schedule: (beat: () => void, intervalMs: number) => () => void;
	private cancel: (() => void) | undefined;
	private stopped = false;
	private deadline = Number.NEGATIVE_INFINITY;
	private phase = "starting";
	private failedIteration = false;
	private withheld: string | undefined;

	constructor(options: ReaderHeartbeatOptions = {}) {
		this.path = options.path ?? READER_HEARTBEAT_PATH;
		this.intervalMs = options.intervalMs ?? READER_HEARTBEAT_INTERVAL_MS;
		this.slackMs = options.slackMs ?? READER_HEARTBEAT_SLACK_MS;
		this.now = options.now ?? Date.now;
		this.schedule = options.schedule ?? realSchedule;
	}

	/** Write the first beat now and start the timer. */
	start(): void {
		this.stopped = false;
		this.expect("starting", 0);
		this.beat();
		this.cancel = this.schedule(() => {
			this.beat();
		}, this.intervalMs);
	}

	/** Stop the timer and remove the file, so a stopped reader leaves nothing that reads as alive. */
	stop(): void {
		this.stopped = true;
		this.cancel?.();
		this.cancel = undefined;
		removeExchangeEntry(this.path);
	}

	/**
	 * The loop declares that it will check in again (call this again, or finish) within `withinMs`
	 * milliseconds. The slack is added here. Until then the timer keeps refreshing the file; past it
	 * the timer refuses, however alive the event loop is.
	 */
	expect(phase: string, withinMs: number): void {
		this.phase = phase;
		this.deadline = this.now() + withinMs + this.slackMs;
	}

	/** The last iteration of the serving loop completed. */
	iterationSucceeded(): void {
		this.failedIteration = false;
	}

	/** The last iteration of the serving loop threw: nothing was served. */
	iterationFailed(): void {
		this.failedIteration = true;
	}

	/** Refresh the file when the loop is within its declared bound. True when it was refreshed. */
	beat(): boolean {
		if (this.stopped) return false;
		const reason = this.failedIteration
			? "iteration_failed"
			: this.now() > this.deadline
				? "bound_lapsed"
				: undefined;
		if (reason !== undefined) {
			if (this.withheld !== reason) {
				this.withheld = reason;
				log.warn("openclaw_reader.heartbeat_withheld", { reason, phase: this.phase });
			}
			return false;
		}
		try {
			writeExchangeFileAtomic(
				this.path,
				JSON.stringify({
					v: FORMAT_VERSION,
					pid: process.pid,
					at: new Date(this.now()).toISOString(),
					phase: this.phase,
				}),
			);
		} catch {
			if (this.withheld !== "write_failed") {
				this.withheld = "write_failed";
				log.warn("openclaw_reader.heartbeat_withheld", {
					reason: "write_failed",
					phase: this.phase,
				});
			}
			return false;
		}
		if (this.withheld !== undefined) {
			this.withheld = undefined;
			log.info("openclaw_reader.heartbeat_resumed", { phase: this.phase });
		}
		return true;
	}
}
