import type { SessionScanIssue } from "../adapters/base";
import { RECENT_USER_INPUT_WINDOW_MS } from "./session-activity";

/**
 * What the daemon remembers between scan passes about transcripts it has already read, so that a pass over
 * sessions that have not changed costs no transcript read.
 *
 * A transcript read is a whole CLI process (through the hosted keyless reader about five seconds of its one
 * CPU), and the revision check that skips an unchanged session only knows sessions that were UPLOADED. Two
 * kinds of session never get a revision that way, and both used to be read again on every pass:
 *
 * - a session the daemon cannot read at all (a record over the 8 MiB limit, a transcript over the reader's
 *   output cap, a read that keeps failing). It keeps the runtime's user-activity state `unknown`, and an
 *   `unknown` state turns every complete pass into a "baseline" pass that reads every session again;
 * - a session that was read but is not uploaded yet (a long first sync) or is never uploaded (it has no
 *   messages).
 *
 * Everything here is keyed by the session AND its source revision (`p<projection>:<id>:<updatedAt>`), the
 * same identity the upload bookkeeping trusts: a session that changed has a new revision, matches nothing
 * here and is read at once. The memo lives in the daemon process only. A restart reads once and rebuilds it.
 */

/** First retry delay of a read that cannot succeed (a record over the limit) or has failed twice. */
export const READ_BACKOFF_BASE_MS = 5 * 60_000;
/** A failing session is retried at least this often, whatever its failure count. */
export const READ_BACKOFF_MAX_MS = 60 * 60_000;
/**
 * How long the listing a scan made may answer an upload's own lookup of its one session. The transcript is
 * always read afresh; the listing supplies the session's metadata (token counts, label, model), which the
 * upload's content hash does not cover, so the adapter checks that the content it just read is the content
 * the scan read (`RememberedUserActivity.content`) and lists afresh when it is not. 15 s covers a run of
 * uploads at the speed a long-lived SDK process reads them, and is far inside the five-minute reconcile.
 */
export const INVENTORY_REUSE_MS = 15_000;
/** A transcript with more human inputs than this is not remembered (its count is read again instead). */
export const MAX_REMEMBERED_INPUTS = 4096;

/** What one finished read of an unchanged transcript contributes to the runtime's user-activity state. */
export interface RememberedUserActivity {
	lastUserInputAt: string | null;
	/** Epoch milliseconds of every human input found: the seven-day count is recomputed from these. */
	inputTimes: readonly number[];
	/** False when a human input had no usable timestamp: the count is then unavailable. */
	complete: boolean;
	/** Why the activity is incomplete, replayed into the pass's reasons. */
	reasons: readonly string[];
	/**
	 * The read found no messages, so the session is never uploaded and needs no revision-based skip. Trusted
	 * for one base backoff window only: an empty read can be a transcript that was not written yet, and
	 * updatedAt need not move when it is.
	 */
	empty?: boolean;
	/** Identifies the content that was read (its record count and digest), to tell an unchanged session. */
	content?: string;
}

/**
 * A read that failed because of the one session, never because of the reader, the gateway or the host
 * (those are retried by every pass and never remembered).
 */
export type RememberedReadFailure =
	/** The transcript exceeds a size limit: reported as a permanent scan issue. */
	| { kind: "blocked"; issue: SessionScanIssue }
	/** The one session's read keeps failing, the same way: reported as a scan issue on every pass. */
	| { kind: "failed"; issue: SessionScanIssue };

interface FailureEntry {
	revision: string;
	failures: number;
	retryAt: number;
	failure: RememberedReadFailure;
}

/** Elapsed time since `from`, a clock that stepped back counting as a very long time. */
function elapsedSince(now: number, from: number): number {
	const elapsed = now - from;
	return elapsed < 0 ? Number.POSITIVE_INFINITY : elapsed;
}

export class SessionReadMemo {
	private readonly activities = new Map<
		string,
		{ revision: string; at: number; value: RememberedUserActivity }
	>();
	private readonly failures = new Map<string, FailureEntry>();
	private listing: { at: number; value: unknown } | undefined;

	/** `now` is a monotonic clock in milliseconds: the windows below are intervals, not wall times. */
	constructor(
		private readonly now: () => number = () => performance.now(),
		private readonly baseMs = READ_BACKOFF_BASE_MS,
		private readonly maxMs = READ_BACKOFF_MAX_MS,
		private readonly listingReuseMs = INVENTORY_REUSE_MS,
	) {}

	/** The most recent session listing, if it is young enough for an upload's lookup to use. */
	recentListing<T>(): T | undefined {
		if (!this.listing || elapsedSince(this.now(), this.listing.at) >= this.listingReuseMs)
			return undefined;
		return this.listing.value as T;
	}

	rememberListing(value: unknown): void {
		this.listing = { at: this.now(), value };
	}

	/** The activity this exact revision was read to have, if it was read in this process. */
	activity(key: string, revision: string): RememberedUserActivity | undefined {
		const entry = this.activities.get(key);
		if (entry?.revision !== revision) return undefined;
		if (entry.value.empty && elapsedSince(this.now(), entry.at) >= this.baseMs) {
			this.activities.delete(key);
			return undefined;
		}
		return entry.value;
	}

	rememberActivity(key: string, revision: string, value: RememberedUserActivity): void {
		if (value.inputTimes.length > MAX_REMEMBERED_INPUTS) {
			this.activities.delete(key);
			return;
		}
		this.activities.set(key, { revision, at: this.now(), value });
	}

	/** The failure of this exact revision while its backoff has not run out; undefined means "read it". */
	failure(key: string, revision: string): RememberedReadFailure | undefined {
		const entry = this.failures.get(key);
		if (!entry || entry.revision !== revision) return undefined;
		// A retry time more than the largest backoff away can only come from a clock that stepped back.
		const wait = entry.retryAt - this.now();
		if (wait <= 0 || wait > this.maxMs) return undefined;
		return entry.failure;
	}

	/**
	 * A read of this revision failed. Returns how long the session is left alone.
	 *
	 * `permanent` failures (a record over the limit) back off from the first one. Others (a read that may
	 * simply have raced a writer) are retried at the next pass once, and back off from the second failure in
	 * a row. The delay doubles with every failure of the same revision up to the cap; a new revision starts
	 * again from zero.
	 */
	recordFailure(
		key: string,
		revision: string,
		failure: RememberedReadFailure,
		permanent: boolean,
	): number {
		const previous = this.failures.get(key);
		const failures = previous?.revision === revision ? previous.failures + 1 : 1;
		const steps = permanent ? failures - 1 : failures - 2;
		const delay = steps < 0 ? 0 : Math.min(this.baseMs * 2 ** steps, this.maxMs);
		this.failures.set(key, { revision, failures, retryAt: this.now() + delay, failure });
		this.activities.delete(key);
		return delay;
	}

	/** How many reads of this exact revision failed in a row (zero once it changed or a read succeeded). */
	consecutiveFailures(key: string, revision: string): number {
		const entry = this.failures.get(key);
		return entry?.revision === revision ? entry.failures : 0;
	}

	/** A read succeeded: forget an earlier failure. */
	clearFailure(key: string): void {
		this.failures.delete(key);
	}

	/** Forget sessions of one agent that the inventory no longer lists. */
	retainAgentSessions(agentId: string, present: ReadonlySet<string>): void {
		const prefix = `${agentId}\u0000`;
		for (const map of [this.activities, this.failures]) {
			for (const key of map.keys()) {
				if (key.startsWith(prefix) && !present.has(key)) map.delete(key);
			}
		}
	}
}

export function sessionReadMemoKey(agentId: string, sessionId: string): string {
	return `${agentId}\u0000${sessionId}`;
}

/** The activity of a remembered read as of `observedAt`, exactly what reading the transcript then would give. */
export function rememberedUserActivityAt(
	remembered: RememberedUserActivity,
	observedAt: number,
): { lastUserInputAt: string | null; recentUserInputCount: number | null; complete: boolean } {
	const cutoff = observedAt - RECENT_USER_INPUT_WINDOW_MS;
	return {
		lastUserInputAt: remembered.lastUserInputAt,
		recentUserInputCount: remembered.complete
			? remembered.inputTimes.filter((at) => at >= cutoff && at <= observedAt).length
			: null,
		complete: remembered.complete,
	};
}
