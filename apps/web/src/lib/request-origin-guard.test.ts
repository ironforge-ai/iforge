import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import {
	ORIGIN_GUARD_HEADER,
	originGuardOptions,
	parseDashboardOrigins,
} from "@/lib/request-origin-guard";

// The framework's own decision function runs the options, so the matrix proves
// what the middleware does rather than a copy of its rules. `start-client-core`
// is a transitive dependency of `react-start`, so it is resolved from there.
const reactStart = Bun.resolveSync("@tanstack/react-start", import.meta.dir);
const core = (await import(
	Bun.resolveSync("@tanstack/start-client-core", dirname(reactStart))
)) as {
	isCsrfRequestAllowed: (opts: unknown, ctx: unknown) => Promise<boolean>;
};

const DASHBOARD = "https://cloud.example.test";

type Case = {
	method?: string;
	handlerType?: "serverFn" | "router";
	origin?: string;
	fetchSite?: string;
	referer?: string;
	url?: string;
};

// "guarded" is whether the filter validates the request; "allowed" is whether the
// request passes (a request the filter skips is allowed).
async function decide(allowlist: string[], c: Case) {
	const headers = new Headers();
	if (c.origin !== undefined) headers.set("Origin", c.origin);
	if (c.fetchSite !== undefined) headers.set("Sec-Fetch-Site", c.fetchSite);
	if (c.referer !== undefined) headers.set("Referer", c.referer);
	const ctx = {
		request: new Request(c.url ?? `${DASHBOARD}/agents`, { method: c.method ?? "POST", headers }),
		handlerType: c.handlerType ?? "router",
	};
	const opts = originGuardOptions(allowlist);
	const guarded = await opts.filter?.(ctx as never);
	const allowed = guarded ? await core.isCsrfRequestAllowed(opts, ctx) : true;
	return { guarded, allowed };
}

describe("parseDashboardOrigins", () => {
	test("keeps one exact origin", () => {
		expect(parseDashboardOrigins(DASHBOARD)).toEqual([DASHBOARD]);
	});

	test("keeps two comma-separated origins, trimmed", () => {
		expect(parseDashboardOrigins(`${DASHBOARD}, https://other.example.test`)).toEqual([
			DASHBOARD,
			"https://other.example.test",
		]);
	});

	test.each([
		"https://cloud.example.test/",
		"https://cloud.example.test/path",
		"https://*.example.test",
		"http://cloud.example.test",
		"example.test",
		".example.test",
		"https://cloud.example.test?x=1",
	])("drops %s", (entry) => {
		const errors: unknown[][] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			expect(parseDashboardOrigins(entry)).toEqual([]);
		} finally {
			console.error = original;
		}
		expect(errors).toHaveLength(1);
		// The log names the position, never the entry's value.
		expect(String(errors[0]?.[0])).not.toContain("example.test");
	});

	test("keeps loopback http", () => {
		expect(parseDashboardOrigins("http://localhost:3000")).toEqual(["http://localhost:3000"]);
		expect(parseDashboardOrigins("http://127.0.0.1:3000")).toEqual(["http://127.0.0.1:3000"]);
	});

	test("an unset or empty value gives an empty list", () => {
		expect(parseDashboardOrigins(undefined)).toEqual([]);
		expect(parseDashboardOrigins("")).toEqual([]);
	});

	test("a bad entry never widens the list", () => {
		const original = console.error;
		console.error = () => {};
		try {
			expect(parseDashboardOrigins(`https://*.example.test,${DASHBOARD}`)).toEqual([DASHBOARD]);
		} finally {
			console.error = original;
		}
	});
});

describe("originGuardOptions with the dashboard allowlist", () => {
	const allow = [DASHBOARD];

	test("a POST from the dashboard origin, same-origin, is allowed", async () => {
		expect(await decide(allow, { origin: DASHBOARD, fetchSite: "same-origin" })).toEqual({
			guarded: true,
			allowed: true,
		});
	});

	test("a POST from a runtime origin, same-site, is refused", async () => {
		const r = await decide(allow, {
			origin: "https://hdep-ab12.example.test",
			fetchSite: "same-site",
		});
		expect(r).toEqual({ guarded: true, allowed: false });
	});

	test("a POST from a runtime origin claiming same-origin is refused", async () => {
		const r = await decide(allow, {
			origin: "https://hdep-ab12.example.test",
			fetchSite: "same-origin",
		});
		expect(r.allowed).toBe(false);
	});

	test("the dashboard origin with same-site is refused", async () => {
		expect((await decide(allow, { origin: DASHBOARD, fetchSite: "same-site" })).allowed).toBe(
			false,
		);
	});

	test("cross-site is refused", async () => {
		expect((await decide(allow, { origin: DASHBOARD, fetchSite: "cross-site" })).allowed).toBe(
			false,
		);
	});

	test.each([
		["null", "null"],
		["a host that merely starts with the dashboard host", "https://cloud.example.test.evil.test"],
		["a host that merely ends with the dashboard host", "https://evilcloud.example.test"],
		["a different port", "https://cloud.example.test:8443"],
		["a different scheme", "http://cloud.example.test"],
		["a trailing slash", "https://cloud.example.test/"],
	])("Origin %s is refused, with and without Sec-Fetch-Site", async (_name, origin) => {
		expect((await decide(allow, { origin, fetchSite: "same-origin" })).allowed).toBe(false);
		expect((await decide(allow, { origin })).allowed).toBe(false);
	});

	test("a POST with neither Origin nor Sec-Fetch-Site is refused", async () => {
		expect(await decide(allow, {})).toEqual({ guarded: true, allowed: false });
	});

	test("a POST with only a runtime Referer is refused, a dashboard Referer allowed", async () => {
		expect((await decide(allow, { referer: "https://hdep-ab12.example.test/x" })).allowed).toBe(
			false,
		);
		expect((await decide(allow, { referer: `${DASHBOARD}/agents` })).allowed).toBe(true);
	});

	test("a server-function GET, same-origin with no Origin, is allowed", async () => {
		expect(
			await decide(allow, { method: "GET", handlerType: "serverFn", fetchSite: "same-origin" }),
		).toEqual({ guarded: true, allowed: true });
	});

	test("a server-function GET, same-site, is refused", async () => {
		expect(
			await decide(allow, { method: "GET", handlerType: "serverFn", fetchSite: "same-site" }),
		).toEqual({ guarded: true, allowed: false });
	});

	test("a router GET is not guarded, even cross-site", async () => {
		expect(
			await decide(allow, {
				method: "GET",
				origin: "https://hdep-ab12.example.test",
				fetchSite: "cross-site",
			}),
		).toEqual({ guarded: false, allowed: true });
	});

	test.each(["HEAD", "OPTIONS"])("a router %s is not guarded", async (method) => {
		expect((await decide(allow, { method, fetchSite: "cross-site" })).guarded).toBe(false);
	});

	test.each(["POST", "PUT", "PATCH", "DELETE"])("a router %s is guarded", async (method) => {
		expect((await decide(allow, { method, fetchSite: "same-site" })).guarded).toBe(true);
	});

	test("the refusal is a 403 with the guard header and no cache", async () => {
		const failure = originGuardOptions(allow).failureResponse as () => Response;
		const response = failure();
		expect(response.status).toBe(403);
		expect(response.headers.get(ORIGIN_GUARD_HEADER)).toBe("refused");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.text()).toBe("cross-origin request refused");
	});
});

describe("originGuardOptions with an empty allowlist", () => {
	test("the request's own origin is allowed", async () => {
		const r = await decide([], {
			url: "http://localhost:3000/agents",
			origin: "http://localhost:3000",
			fetchSite: "same-origin",
		});
		expect(r.allowed).toBe(true);
	});

	test("a runtime origin is refused", async () => {
		const r = await decide([], {
			url: "http://localhost:3000/agents",
			origin: "https://hdep-ab12.example.test",
			fetchSite: "same-origin",
		});
		expect(r.allowed).toBe(false);
	});
});

describe("originGuardOptions with a lazy allowlist", () => {
	test("reads the list when a request arrives", async () => {
		let list: string[] = [];
		const opts = originGuardOptions(() => list);
		const ctx = {
			request: new Request(`${DASHBOARD}/agents`, {
				method: "POST",
				headers: { Origin: DASHBOARD, "Sec-Fetch-Site": "same-origin" },
			}),
			handlerType: "router",
		};
		expect(await core.isCsrfRequestAllowed(opts, ctx)).toBe(true);
		list = ["https://elsewhere.example.test"];
		expect(await core.isCsrfRequestAllowed(opts, ctx)).toBe(false);
	});
});
