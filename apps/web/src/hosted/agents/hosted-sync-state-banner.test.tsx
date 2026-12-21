import { beforeAll, describe, expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type BannerModule = typeof import("@/hosted/agents/hosted-sync-state-banner");
let banner: BannerModule;

beforeAll(async () => {
	process.env.VITE_IFORGE_API_URL = "http://localhost:8000";
	process.env.VITE_IFORGE_DEPLOY_API_URL = "http://localhost:50021";
	process.env.VITE_CLERK_PUBLISHABLE_KEY = "pk_test_dummy";
	banner = await import("@/hosted/agents/hosted-sync-state-banner");
});

const NOW = new Date("2026-12-20T12:00:00.000Z");

function render(children: ReactNode) {
	const root = createRootRoute();
	const agent = createRoute({ getParentRoute: () => root, path: "/agents/$id" });
	const router = createRouter({
		routeTree: root.addChildren([agent]),
		history: createMemoryHistory(),
	});
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>{children}</RouterContextProvider>,
	);
}

function env(id: string, ageMs: number, error: string | null = null) {
	return {
		id,
		sync_enabled: true,
		last_sync_at: new Date(NOW.getTime() - ageMs).toISOString(),
		last_sync_error: error,
	} as never;
}

function tile(id: string, name: string, extra: Record<string, unknown> = {}) {
	return { id, name, source: "on-clawdi", ...extra } as never;
}

function view(props: {
	agentsStatus: "pending" | "error" | "success";
	tiles: never[];
	listEmpty: boolean;
}) {
	const View = banner.HostedSyncStateBannerView;
	return render(<View {...props} now={NOW} />);
}

const strip = (html: string) => html.replace(/<[^>]*>/g, "");

describe("HostedSyncStateBannerView", () => {
	test("a paused agent renders a warning alert naming the agent and the last check-in", () => {
		const html = view({
			agentsStatus: "success",
			tiles: [tile("a", "Agent A", { env: env("env-a", 12 * 60_000) })],
			listEmpty: false,
		});
		expect(html).toContain('data-variant="warning"');
		expect(html).toContain('role="alert"');
		expect(html).toContain("Sync status");
		expect(html).toContain('data-status="warning"');
		expect(strip(html)).toContain("Agent A: Sync not running (last check-in 12m ago).");
	});

	test("live and set-up rows render the default variant with role status", () => {
		const html = view({
			agentsStatus: "success",
			tiles: [
				tile("a", "Agent A", { env: env("env-a", 60_000) }),
				tile("b", "Agent B", { env: null }),
			],
			listEmpty: true,
		});
		expect(html).toContain('data-variant="default"');
		expect(html).toContain('role="status"');
	});

	test("an errored row renders the destructive variant with role alert", () => {
		const html = view({
			agentsStatus: "success",
			tiles: [tile("a", "Agent A", { env: env("env-a", 30_000, "API error 500") })],
			listEmpty: false,
		});
		expect(html).toContain('data-variant="destructive"');
		expect(html).toContain('role="alert"');
	});

	test("a pending agents query renders nothing, never a never-synced line", () => {
		expect(
			view({
				agentsStatus: "pending",
				tiles: [tile("a", "Agent A", { env: null })],
				listEmpty: true,
			}),
		).toBe("");
	});

	test("a failed agents query renders nothing, never a never-synced line", () => {
		expect(
			view({
				agentsStatus: "error",
				tiles: [tile("a", "Agent A", { env: null })],
				listEmpty: true,
			}),
		).toBe("");
	});

	test("a settled query with no rows renders nothing", () => {
		expect(view({ agentsStatus: "success", tiles: [], listEmpty: true })).toBe("");
	});
});

describe("HostedSyncStateBannerView links, cap and escaping", () => {
	const seven = [
		tile("1", "Live 1", { env: env("e1", 60_000) }),
		tile("2", "Setup 2", { env: null }),
		tile("3", "Errored B", { env: env("e3", 30_000, "boom") }),
		tile("4", "Paused", { env: env("e4", 20 * 60_000) }),
		tile("5", "Errored A", { env: env("e5", 30_000, "boom") }),
		tile("6", "Setup 1", { env: null }),
		tile("7", "Live 2", { env: env("e7", 60_000) }),
	];

	test("two hidden rows add a plural overflow line", () => {
		const html = view({ agentsStatus: "success", tiles: seven, listEmpty: true });
		expect(html.match(/<li[ >]/g)).toHaveLength(5);
		expect(html).toMatch(/<p class="[^"]*text-xs text-muted-foreground[^"]*">\+2 more agents<\/p>/);
	});

	test("one hidden row adds the singular overflow line", () => {
		const html = view({ agentsStatus: "success", tiles: seven.slice(0, 6), listEmpty: true });
		expect(html.match(/<li[ >]/g)).toHaveLength(5);
		expect(html).toMatch(/text-xs text-muted-foreground[^>]*>\+1 more agent</);
		expect(html).not.toContain("more agents");
	});

	test("a registered agent's name links to its page and nothing else is focusable", () => {
		const html = view({
			agentsStatus: "success",
			tiles: [
				tile("a", "Agent A", { env: env("env-a", 12 * 60_000) }),
				tile("b", "Agent B", { env: null }),
			],
			listEmpty: false,
		});
		expect(html).toContain('href="/agents/env-a"');
		for (const cls of [
			"font-semibold",
			"underline-offset-4",
			"hover:underline",
			"focus-visible:ring-3",
		]) {
			expect(html).toContain(cls);
		}
		expect(html.match(/<a /g)).toHaveLength(1);
		expect(html).not.toContain("tabindex");
		// the unregistered agent keeps its never-synced line and a plain name
		expect(strip(html)).toContain("Agent B: Sync has not started yet.");
	});

	test("a daemon-supplied error is escaped", () => {
		const html = view({
			agentsStatus: "success",
			tiles: [tile("a", "Agent A", { env: env("env-a", 30_000, "<b>x</b>") })],
			listEmpty: false,
		});
		expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
		expect(html).not.toContain("<b>x</b>");
	});

	test("identical inputs render identical markup", () => {
		const props = {
			agentsStatus: "success" as const,
			tiles: seven,
			listEmpty: true,
		};
		expect(view(props)).toBe(view(props));
	});
});

describe("hosted sync refresh", () => {
	test("the banner's agents query refetches every minute and never in the background", () => {
		expect(banner.HOSTED_SYNC_AGENTS_QUERY_OPTIONS).toEqual({
			refetchInterval: 60_000,
			refetchIntervalInBackground: false,
		});
	});

	function fakeClock() {
		const listeners = new Map<string, () => void>();
		const doc = {
			visibilityState: "visible" as "visible" | "hidden",
			addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
			removeEventListener: (type: string, fn: () => void) => {
				if (listeners.get(type) === fn) listeners.delete(type);
			},
		};
		const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
		return {
			doc,
			listeners,
			timers,
			setIntervalFn: ((fn: () => void, ms: number) => {
				timers.push({ fn, ms, cleared: false });
				return timers.length - 1;
			}) as never,
			clearIntervalFn: ((id: number) => {
				timers[id].cleared = true;
			}) as never,
		};
	}

	test("ticks once a minute only while the tab is visible and once on becoming visible", () => {
		const c = fakeClock();
		let ticks = 0;
		const stop = banner.startVisibleMinuteClock({
			onTick: () => {
				ticks += 1;
			},
			doc: c.doc,
			setIntervalFn: c.setIntervalFn,
			clearIntervalFn: c.clearIntervalFn,
		});
		expect(c.timers).toHaveLength(1);
		expect(c.timers[0].ms).toBe(60_000);
		c.timers[0].fn();
		expect(ticks).toBe(1);
		c.doc.visibilityState = "hidden";
		c.timers[0].fn();
		expect(ticks).toBe(1);
		c.listeners.get("visibilitychange")?.();
		expect(ticks).toBe(1);
		c.doc.visibilityState = "visible";
		c.listeners.get("visibilitychange")?.();
		expect(ticks).toBe(2);
		stop();
		expect(c.timers[0].cleared).toBe(true);
		expect(c.listeners.has("visibilitychange")).toBe(false);
	});
});
