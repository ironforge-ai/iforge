import { describe, expect, it, setSystemTime } from "bun:test";
import { RECENT_USER_INPUT_WINDOW_MS } from "./session-activity";
import {
	INVENTORY_REUSE_MS,
	MAX_REMEMBERED_INPUTS,
	READ_BACKOFF_BASE_MS,
	READ_BACKOFF_MAX_MS,
	type RememberedReadFailure,
	type RememberedUserActivity,
	rememberedUserActivityAt,
	SessionReadMemo,
	sessionReadMemoKey,
} from "./session-read-memo";

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const KEY = sessionReadMemoKey("main", "session-1");
const REVISION = "p1:session-1:1000";
const BLOCKED: RememberedReadFailure = {
	kind: "blocked",
	issue: { path: "/store#session-1", reason: "too large", kind: "permanent_skip" },
};
const FAILED: RememberedReadFailure = {
	kind: "failed",
	issue: { path: "/store#session-1", reason: "the read keeps failing" },
};

function activity(overrides: Partial<RememberedUserActivity> = {}): RememberedUserActivity {
	return { lastUserInputAt: null, inputTimes: [], complete: true, reasons: [], ...overrides };
}

describe("SessionReadMemo activity", () => {
	it("answers only for the revision that was read", () => {
		const memo = new SessionReadMemo();
		memo.rememberActivity(KEY, REVISION, activity({ lastUserInputAt: "2026-01-01T00:00:00.000Z" }));
		expect(memo.activity(KEY, REVISION)?.lastUserInputAt).toBe("2026-01-01T00:00:00.000Z");
		expect(memo.activity(KEY, "p1:session-1:2000")).toBeUndefined();
		expect(memo.activity(sessionReadMemoKey("other", "session-1"), REVISION)).toBeUndefined();
	});

	it("does not keep a transcript with more human inputs than it can recount", () => {
		const memo = new SessionReadMemo();
		memo.rememberActivity(
			KEY,
			REVISION,
			activity({ inputTimes: Array.from({ length: MAX_REMEMBERED_INPUTS + 1 }, (_, i) => i) }),
		);
		expect(memo.activity(KEY, REVISION)).toBeUndefined();
	});

	it("recounts the seven-day window as of the pass that uses it, as a read would", () => {
		const observedAt = Date.parse("2026-06-10T12:00:00Z");
		const remembered = activity({
			lastUserInputAt: new Date(observedAt - DAY).toISOString(),
			inputTimes: [observedAt - 8 * DAY, observedAt - 6 * DAY, observedAt - DAY],
		});
		expect(rememberedUserActivityAt(remembered, observedAt)).toEqual({
			lastUserInputAt: new Date(observedAt - DAY).toISOString(),
			recentUserInputCount: 2,
			complete: true,
		});
		// Three days later the oldest remembered input has slid out of the window; the last input is unchanged.
		const later = observedAt + 3 * DAY;
		expect(rememberedUserActivityAt(remembered, later).recentUserInputCount).toBe(1);
		expect(rememberedUserActivityAt(remembered, later).lastUserInputAt).toBe(
			remembered.lastUserInputAt,
		);
		// An input stamped after the pass is not counted yet (the classifier's own rule).
		const future = activity({ inputTimes: [observedAt + 1] });
		expect(rememberedUserActivityAt(future, observedAt).recentUserInputCount).toBe(0);
		expect(
			rememberedUserActivityAt(
				activity({ inputTimes: [observedAt - RECENT_USER_INPUT_WINDOW_MS] }),
				observedAt,
			).recentUserInputCount,
		).toBe(1);
	});

	it("keeps an incomplete activity incomplete and its count unavailable", () => {
		const remembered = activity({
			complete: false,
			inputTimes: [1],
			reasons: ["user_timestamp_invalid"],
		});
		expect(rememberedUserActivityAt(remembered, Date.now())).toMatchObject({
			recentUserInputCount: null,
			complete: false,
		});
	});
});

describe("SessionReadMemo failures", () => {
	function memoWithClock() {
		const clock = { now: 1_000_000 };
		return { clock, memo: new SessionReadMemo(() => clock.now) };
	}

	it("backs a permanent failure off from the first one, doubling to the cap", () => {
		const { clock, memo } = memoWithClock();
		const delays: number[] = [];
		for (let attempt = 0; attempt < 7; attempt++) {
			delays.push(memo.recordFailure(KEY, REVISION, BLOCKED, true));
			expect(memo.failure(KEY, REVISION)).toBe(BLOCKED);
			clock.now += delays.at(-1) ?? 0;
			expect(memo.failure(KEY, REVISION)).toBeUndefined();
		}
		expect(delays).toEqual([5, 10, 20, 40, 60, 60, 60].map((minutes) => minutes * MINUTE));
		expect(delays[0]).toBe(READ_BACKOFF_BASE_MS);
		expect(Math.max(...delays)).toBe(READ_BACKOFF_MAX_MS);
	});

	it("retries a first transient failure at once and backs off from the second in a row", () => {
		const { clock, memo } = memoWithClock();
		expect(memo.recordFailure(KEY, REVISION, FAILED, false)).toBe(0);
		expect(memo.failure(KEY, REVISION)).toBeUndefined();
		const second = memo.recordFailure(KEY, REVISION, FAILED, false);
		expect(second).toBe(READ_BACKOFF_BASE_MS);
		expect(memo.failure(KEY, REVISION)).toBe(FAILED);
		clock.now += second;
		expect(memo.recordFailure(KEY, REVISION, FAILED, false)).toBe(2 * READ_BACKOFF_BASE_MS);
	});

	it("counts the failures in a row of the one revision, from one again for a changed session", () => {
		const { memo } = memoWithClock();
		expect(memo.consecutiveFailures(KEY, REVISION)).toBe(0);
		memo.recordFailure(KEY, REVISION, FAILED, false);
		memo.recordFailure(KEY, REVISION, FAILED, false);
		expect(memo.consecutiveFailures(KEY, REVISION)).toBe(2);
		expect(memo.consecutiveFailures(KEY, "p1:session-1:2000")).toBe(0);
		memo.clearFailure(KEY);
		expect(memo.consecutiveFailures(KEY, REVISION)).toBe(0);
	});

	it("starts again when the session changed, and stops on a successful read", () => {
		const { memo } = memoWithClock();
		memo.recordFailure(KEY, REVISION, BLOCKED, true);
		memo.recordFailure(KEY, REVISION, BLOCKED, true);
		expect(memo.failure(KEY, "p1:session-1:2000")).toBeUndefined();
		expect(memo.recordFailure(KEY, "p1:session-1:2000", BLOCKED, true)).toBe(READ_BACKOFF_BASE_MS);
		memo.clearFailure(KEY);
		expect(memo.failure(KEY, "p1:session-1:2000")).toBeUndefined();
	});

	it("forgets what it remembered of a session whose read failed", () => {
		const { memo } = memoWithClock();
		memo.rememberActivity(KEY, REVISION, activity());
		memo.recordFailure(KEY, REVISION, BLOCKED, true);
		expect(memo.activity(KEY, REVISION)).toBeUndefined();
	});
});

describe("SessionReadMemo listing", () => {
	it("hands out the latest listing only while it is young, and the newest replaces the older", () => {
		const clock = { now: 1_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		expect(memo.recentListing()).toBeUndefined();
		memo.rememberListing({ entries: ["a"] });
		clock.now += INVENTORY_REUSE_MS - 1;
		expect(memo.recentListing()).toEqual({ entries: ["a"] });
		memo.rememberListing({ entries: ["b"] });
		clock.now += INVENTORY_REUSE_MS - 1;
		expect(memo.recentListing()).toEqual({ entries: ["b"] });
		clock.now += 1;
		expect(memo.recentListing()).toBeUndefined();
	});
});

describe("SessionReadMemo empty reads", () => {
	// A read that found no messages can be a transcript that was not written yet: it is trusted for a
	// short while only, never for as long as the session's updatedAt stays the same.
	it("trusts an empty read for one base backoff window, then reads the session again", () => {
		const clock = { now: 1_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		memo.rememberActivity(KEY, REVISION, activity({ empty: true }));
		clock.now += READ_BACKOFF_BASE_MS - 1;
		expect(memo.activity(KEY, REVISION)?.empty).toBe(true);
		clock.now += 1;
		expect(memo.activity(KEY, REVISION)).toBeUndefined();
	});

	it("keeps what a read that found messages remembered, however old", () => {
		const clock = { now: 1_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		memo.rememberActivity(KEY, REVISION, activity({ lastUserInputAt: "2026-01-01T00:00:00.000Z" }));
		clock.now += 24 * 60 * MINUTE;
		expect(memo.activity(KEY, REVISION)?.lastUserInputAt).toBe("2026-01-01T00:00:00.000Z");
	});
});

describe("SessionReadMemo clock", () => {
	it("takes a listing for expired when the clock went backwards since it was made", () => {
		const clock = { now: 10_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		memo.rememberListing({ entries: ["a"] });
		clock.now -= 60 * MINUTE;
		expect(memo.recentListing()).toBeUndefined();
	});

	it("never leaves a failed read waiting longer than the largest backoff, whatever the clock does", () => {
		const clock = { now: 10_000_000 };
		const memo = new SessionReadMemo(() => clock.now);
		const delay = memo.recordFailure(KEY, REVISION, BLOCKED, true);
		expect(delay).toBe(READ_BACKOFF_BASE_MS);
		// The wall clock is set back three hours: a stored retry time would sit three hours ahead.
		clock.now -= 3 * 60 * MINUTE;
		expect(memo.failure(KEY, REVISION)).toBeUndefined();
		// A small step back only ever lengthens the wait by that step, never past the cap.
		clock.now = 20_000_000;
		memo.recordFailure(KEY, REVISION, BLOCKED, true);
		clock.now -= MINUTE;
		expect(memo.failure(KEY, REVISION)).toBe(BLOCKED);
	});

	it("does not cut a backoff short when the wall clock is set forward", () => {
		const memo = new SessionReadMemo();
		try {
			memo.recordFailure(KEY, REVISION, BLOCKED, true);
			setSystemTime(new Date(Date.now() + 120 * MINUTE));
			expect(memo.failure(KEY, REVISION)).toBe(BLOCKED);
		} finally {
			setSystemTime();
		}
	});

	it("measures with a clock a change of the wall time cannot move", async () => {
		const memo = new SessionReadMemo(undefined, undefined, undefined, 50);
		try {
			memo.rememberListing({ entries: ["a"] });
			setSystemTime(new Date(Date.now() - 60 * MINUTE));
			await new Promise((resolve) => setTimeout(resolve, 120));
			expect(memo.recentListing()).toBeUndefined();
		} finally {
			setSystemTime();
		}
	});
});

describe("SessionReadMemo retention", () => {
	it("drops sessions of one agent that the inventory no longer lists, and no other agent's", () => {
		const memo = new SessionReadMemo();
		const kept = sessionReadMemoKey("main", "kept");
		const gone = sessionReadMemoKey("main", "gone");
		const elsewhere = sessionReadMemoKey("work", "gone");
		for (const key of [kept, gone, elsewhere]) memo.rememberActivity(key, REVISION, activity());
		memo.recordFailure(gone, REVISION, BLOCKED, true);
		memo.retainAgentSessions("main", new Set([kept]));
		expect(memo.activity(kept, REVISION)).toBeDefined();
		expect(memo.activity(elsewhere, REVISION)).toBeDefined();
		expect(memo.activity(gone, REVISION)).toBeUndefined();
		expect(memo.failure(gone, REVISION)).toBeUndefined();
	});
});
