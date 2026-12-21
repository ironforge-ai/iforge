import { describe, expect, test } from "bun:test";
import {
	classifyDaemonStatus,
	daemonStatusTone,
	daemonStatusVisual,
	HOSTED_SYNC_BANNER_COPY,
	HOSTED_SYNC_BANNER_MAX_ROWS,
	hostedSyncBannerLines,
	hostedSyncStateLine,
} from "@iforge/shared/view";

function evidence(ageMs: number) {
	return {
		sync_enabled: true,
		last_sync_at: new Date(Date.now() - ageMs).toISOString(),
		last_sync_error: null,
	};
}

describe("daemon runtime observation freshness", () => {
	test("keeps a heartbeat live across two expected reporting intervals", () => {
		expect(daemonStatusVisual(evidence(120_000)).kind).toBe("live");
	});

	test("marks a heartbeat stale after the 150 second evidence window", () => {
		expect(daemonStatusVisual(evidence(151_000)).kind).toBe("paused");
	});
});

// D-04: the hosted sync line and the banner rows. Every case uses a fixed
// `now` and evidence built relative to it, so no test depends on the clock.
const NOW = new Date("2026-12-20T12:00:00.000Z");

function evidenceAt(
	ageMs: number,
	overrides: Partial<{
		sync_enabled: boolean;
		last_sync_at: string | null;
		last_sync_error: string | null;
	}> = {},
) {
	return {
		sync_enabled: true,
		last_sync_at: new Date(NOW.getTime() - ageMs).toISOString(),
		last_sync_error: null,
		...overrides,
	};
}

const NEVER_SYNCED =
	"Sync has not started yet. Sessions and memories appear here after the agent's first sync.";

describe("hostedSyncStateLine", () => {
	test("a missing agent record, disabled sync or no heartbeat is the never-synced line", () => {
		expect(hostedSyncStateLine(null, NOW)).toEqual({ kind: "set-up", text: NEVER_SYNCED });
		expect(hostedSyncStateLine(evidenceAt(1_000, { sync_enabled: false }), NOW)).toEqual({
			kind: "set-up",
			text: NEVER_SYNCED,
		});
		expect(hostedSyncStateLine(evidenceAt(1_000, { last_sync_at: null }), NOW)).toEqual({
			kind: "set-up",
			text: NEVER_SYNCED,
		});
	});

	test("a fresh heartbeat is live and names when it last synced", () => {
		expect(hostedSyncStateLine(evidenceAt(60_000), NOW)).toEqual({
			kind: "live",
			text: "Last synced 1m ago.",
		});
	});

	test("a fresh heartbeat with an error is errored and shows the error", () => {
		expect(
			hostedSyncStateLine(evidenceAt(30_000, { last_sync_error: "API error 500" }), NOW),
		).toEqual({ kind: "errored", text: "Sync error: API error 500. Last synced just now." });
	});

	test("a stale heartbeat is paused and says sync is not running", () => {
		expect(hostedSyncStateLine(evidenceAt(12 * 60_000), NOW)).toEqual({
			kind: "paused",
			text: "Sync not running (last check-in 12m ago).",
		});
	});

	test("the kind always equals classifyDaemonStatus at the same instant", () => {
		for (const age of [0, 60_000, 120_000, 150_000, 151_000, 600_000]) {
			const env = evidenceAt(age);
			expect(hostedSyncStateLine(env, NOW).kind).toBe(classifyDaemonStatus(env, NOW.getTime()));
		}
		expect(hostedSyncStateLine(evidenceAt(120_000), NOW).kind).toBe("live");
		expect(hostedSyncStateLine(evidenceAt(151_000), NOW).kind).toBe("paused");
	});
});

describe("hostedSyncBannerLines", () => {
	const env = (id: string, ageMs: number, error: string | null = null) =>
		({
			id,
			...evidenceAt(ageMs, { last_sync_error: error }),
		}) as never;

	const tile = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
		id,
		name,
		source: "on-clawdi",
		...extra,
	});

	test("keeps only hosted tiles that are not still being set up", () => {
		const { rows } = hostedSyncBannerLines(
			[
				tile("a", "Agent A", { env: env("env-a", 12 * 60_000) }),
				tile("b", "Agent B", { source: "self-managed", env: env("env-b", 12 * 60_000) }),
				tile("c", "Agent C", { setupInProgress: true, env: env("env-c", 12 * 60_000) }),
			],
			{ listEmpty: false, now: NOW },
		);
		expect(rows.map((r) => r.key)).toEqual(["a"]);
	});

	test("a hosted tile with no agent record is a set-up row without an agent id", () => {
		const { rows } = hostedSyncBannerLines([tile("a", "Agent A", { env: null })], {
			listEmpty: false,
			now: NOW,
		});
		expect(rows).toEqual([
			{
				key: "a",
				agentId: null,
				name: "Agent A",
				kind: "set-up",
				tone: "neutral",
				text: NEVER_SYNCED,
			},
		]);
	});

	test("listEmpty keeps live rows and a populated list drops them", () => {
		const tiles = [tile("a", "Agent A", { env: env("env-a", 60_000) })];
		expect(hostedSyncBannerLines(tiles, { listEmpty: true, now: NOW }).rows).toHaveLength(1);
		expect(hostedSyncBannerLines(tiles, { listEmpty: false, now: NOW }).rows).toHaveLength(0);
	});

	test("a row carries the env id, kind, tone and text", () => {
		const { rows, hiddenCount } = hostedSyncBannerLines(
			[tile("a", "Agent A", { env: env("env-a", 12 * 60_000) })],
			{ listEmpty: false, now: NOW },
		);
		expect(hiddenCount).toBe(0);
		expect(rows).toEqual([
			{
				key: "a",
				agentId: "env-a",
				name: "Agent A",
				kind: "paused",
				tone: "warning",
				text: "Sync not running (last check-in 12m ago).",
			},
		]);
	});

	test("an owner with no hosted tile gets no rows", () => {
		expect(hostedSyncBannerLines([], { listEmpty: true, now: NOW })).toEqual({
			rows: [],
			hiddenCount: 0,
		});
	});

	test("daemonStatusTone is the one tone table", () => {
		expect(daemonStatusTone("live")).toBe("success");
		expect(daemonStatusTone("set-up")).toBe("neutral");
		expect(daemonStatusTone("errored")).toBe("destructive");
		expect(daemonStatusTone("paused")).toBe("warning");
		expect(HOSTED_SYNC_BANNER_COPY.title).toBe("Sync status");
	});
});

describe("hostedSyncStateLine edge copy", () => {
	test("an error that outlived its heartbeat says sync is not running and stays errored", () => {
		expect(
			hostedSyncStateLine(evidenceAt(10 * 60_000, { last_sync_error: "API error 500" }), NOW),
		).toEqual({
			kind: "errored",
			text: "Sync error: API error 500. Sync not running (last check-in 10m ago).",
		});
	});

	test("an error already ending in a period is not given a second one", () => {
		expect(
			hostedSyncStateLine(evidenceAt(30_000, { last_sync_error: "Token rejected." }), NOW).text,
		).toBe("Sync error: Token rejected. Last synced just now.");
	});

	test("a clamped error ending in an ellipsis is followed by one space", () => {
		const { text } = hostedSyncStateLine(
			evidenceAt(30_000, { last_sync_error: "x".repeat(300) }),
			NOW,
		);
		expect(text).toBe(`Sync error: ${"x".repeat(240)}… Last synced just now.`);
	});

	test("trailing whitespace on the error never leaves doubled punctuation", () => {
		const { text } = hostedSyncStateLine(
			evidenceAt(30_000, { last_sync_error: "Token rejected.\n" }),
			NOW,
		);
		expect(text).toBe("Sync error: Token rejected. Last synced just now.");
		expect(text).not.toContain(". .");
		expect(text).not.toContain("..");
	});

	test("a timestamp inside the skew tolerance reads just now, never in <n>m", () => {
		const future = { last_sync_at: new Date(NOW.getTime() + 20_000).toISOString() };
		expect(hostedSyncStateLine(evidenceAt(0, future), NOW)).toEqual({
			kind: "live",
			text: "Last synced just now.",
		});
	});

	test("a timestamp far in the future renders no time", () => {
		const future = { last_sync_at: new Date(NOW.getTime() + 5 * 60_000).toISOString() };
		expect(hostedSyncStateLine(evidenceAt(0, future), NOW)).toEqual({
			kind: "paused",
			text: "Sync not running.",
		});
		expect(
			hostedSyncStateLine(evidenceAt(0, { ...future, last_sync_error: "API error 500" }), NOW),
		).toEqual({ kind: "errored", text: "Sync error: API error 500." });
	});

	test("a malformed timestamp renders no time and no dash", () => {
		expect(hostedSyncStateLine(evidenceAt(0, { last_sync_at: "not-a-date" }), NOW)).toEqual({
			kind: "paused",
			text: "Sync not running.",
		});
	});

	test("no line contains a dash placeholder or an in <n> future phrase", () => {
		const cases = [
			evidenceAt(0, { last_sync_at: "not-a-date" }),
			evidenceAt(0, { last_sync_at: new Date(NOW.getTime() + 20_000).toISOString() }),
			evidenceAt(0, { last_sync_at: new Date(NOW.getTime() + 600_000).toISOString() }),
			evidenceAt(30_000, { last_sync_error: "boom" }),
			evidenceAt(8 * 86_400_000),
		];
		for (const env of cases) {
			const { text } = hostedSyncStateLine(env, NOW);
			expect(text).not.toContain("—");
			expect(text).not.toMatch(/\bin \d/);
		}
	});

	test("a heartbeat older than seven days reads as an absolute date", () => {
		const { text } = hostedSyncStateLine(evidenceAt(8 * 86_400_000), NOW);
		expect(text.startsWith("Sync not running (last check-in ")).toBe(true);
		expect(text).not.toContain("ago");
		expect(text).not.toContain("—");
	});
});

describe("hostedSyncBannerLines sort and cap", () => {
	const mk = (id: string, name: string, ageMs: number | null, error: string | null = null) => ({
		id,
		name,
		source: "on-clawdi",
		env:
			ageMs === null
				? null
				: ({
						id: `env-${id}`,
						...evidenceAt(ageMs, { last_sync_error: error }),
					} as never),
	});
	const seven = [
		mk("1", "Live 1", 60_000),
		mk("2", "Setup 2", null),
		mk("3", "Errored B", 30_000, "boom"),
		mk("4", "Paused", 20 * 60_000),
		mk("5", "Errored A", 30_000, "boom"),
		mk("6", "Setup 1", null),
		mk("7", "Live 2", 60_000),
	];

	test("rows sort errored, paused, set-up, live then by name and cap at five", () => {
		expect(HOSTED_SYNC_BANNER_MAX_ROWS).toBe(5);
		const { rows, hiddenCount } = hostedSyncBannerLines(seven, { listEmpty: true, now: NOW });
		expect(rows.map((r) => r.name)).toEqual([
			"Errored A",
			"Errored B",
			"Paused",
			"Setup 1",
			"Setup 2",
		]);
		expect(hiddenCount).toBe(2);
	});

	test("six rows hide exactly one", () => {
		const { rows, hiddenCount } = hostedSyncBannerLines(seven.slice(0, 6), {
			listEmpty: true,
			now: NOW,
		});
		expect(rows).toHaveLength(5);
		expect(hiddenCount).toBe(1);
	});

	test("the overflow line is singular only for one hidden agent", () => {
		expect(HOSTED_SYNC_BANNER_COPY.overflow(1)).toBe("+1 more agent");
		expect(HOSTED_SYNC_BANNER_COPY.overflow(2)).toBe("+2 more agents");
	});

	test("only live tiles on a populated list leave no rows", () => {
		expect(
			hostedSyncBannerLines([mk("1", "Live 1", 60_000), mk("7", "Live 2", 60_000)], {
				listEmpty: false,
				now: NOW,
			}),
		).toEqual({ rows: [], hiddenCount: 0 });
	});
});

describe("daemonStatusVisual hosted copy", () => {
	const hosted = (env: Parameters<typeof daemonStatusVisual>[0]) =>
		daemonStatusVisual(env, "on-clawdi", NOW);

	test("never-synced reads Sync not started with the never-synced line as tooltip", () => {
		const visual = hosted(null);
		expect(visual.kind).toBe("set-up");
		expect(visual.label).toBe("Sync not started");
		expect(visual.badgeLabel).toBe("Sync not started");
		expect(visual.compactLabel).toBe("Not started");
		expect(visual.tooltip).toBe(NEVER_SYNCED);
	});

	test("errored reads Sync error with the banner line as tooltip", () => {
		const env = evidenceAt(30_000, { last_sync_error: "API error 500" });
		const visual = hosted(env);
		expect(visual.badgeLabel).toBe("Sync error");
		expect(visual.compactLabel).toBe("Error");
		expect(visual.tooltip).toBe(hostedSyncStateLine(env, NOW).text);
		const stale = hosted(evidenceAt(10 * 60_000, { last_sync_error: "API error 500" }));
		expect(stale.tooltip).toBe(
			"Sync error: API error 500. Sync not running (last check-in 10m ago).",
		);
	});

	test("paused reads Sync not running with the stale line as tooltip", () => {
		const visual = hosted(evidenceAt(12 * 60_000));
		expect(visual.badgeLabel).toBe("Sync not running");
		expect(visual.compactLabel).toBe("Paused");
		expect(visual.tooltip).toBe("Sync not running (last check-in 12m ago).");
	});

	test("live tooltip names the last sync", () => {
		expect(hosted(evidenceAt(60_000)).tooltip).toBe("Last synced 1m ago.");
	});

	test("a 300 character error clamps in the tooltip", () => {
		const visual = hosted(evidenceAt(30_000, { last_sync_error: "x".repeat(300) }));
		expect(visual.tooltip).toContain(`${"x".repeat(240)}…`);
		expect(visual.tooltip).not.toContain("x".repeat(241));
	});

	test("the self-managed copy is unchanged", () => {
		const visual = daemonStatusVisual(null);
		expect(visual.badgeLabel).toBe("Set up live sync");
		expect(visual.tooltip).toBe("Run setup to enable sync.");
		expect(daemonStatusVisual(evidenceAt(12 * 60_000)).badgeLabel).toBe("Sync paused");
	});
});
