import { describe, expect, test } from "bun:test";
import {
	clientUatScrubLines,
	duplicatedClerkCookies,
	hasScrubMarker,
	hostOnlyScrubLines,
	matchingCookiePaths,
	parentDomains,
} from "@/lib/clerk-cookie-guard";

describe("duplicatedClerkCookies", () => {
	test("flags a duplicated __session as host-only", () => {
		expect(duplicatedClerkCookies("__session=a; __session=b")).toEqual({
			hostOnly: ["__session"],
			clientUat: [],
		});
	});

	test("flags a duplicated suffixed session and clerk_active_context", () => {
		expect(duplicatedClerkCookies("__session_AbC1=a; __session_AbC1=b").hostOnly).toEqual([
			"__session_AbC1",
		]);
		expect(
			duplicatedClerkCookies("clerk_active_context=a; clerk_active_context=b").hostOnly,
		).toEqual(["clerk_active_context"]);
	});

	test("flags a duplicated __client_uat as a client_uat duplicate, not host-only", () => {
		expect(duplicatedClerkCookies("__client_uat=1; __client_uat=2")).toEqual({
			hostOnly: [],
			clientUat: ["__client_uat"],
		});
		expect(duplicatedClerkCookies("__client_uat_AbC1=1; __client_uat_AbC1=2").clientUat).toEqual([
			"__client_uat_AbC1",
		]);
	});

	test("a suffix is base64url: it can hold a hyphen or an underscore", () => {
		for (const suffix of ["-bC1dE2f", "aB-1cD2e", "_b_1cD2-"]) {
			const session = `__session_${suffix}`;
			const clientUat = `__client_uat_${suffix}`;
			expect(
				duplicatedClerkCookies(`${session}=a; ${session}=b; ${clientUat}=1; ${clientUat}=2`),
			).toEqual({ hostOnly: [session], clientUat: [clientUat] });
		}
	});

	test("different names are not duplicates", () => {
		expect(duplicatedClerkCookies("__session=a; __session_AbC1=b")).toEqual({
			hostOnly: [],
			clientUat: [],
		});
	});

	test("a name that is not Clerk's is ignored", () => {
		expect(duplicatedClerkCookies("sidebar_state=true; sidebar_state=false")).toEqual({
			hostOnly: [],
			clientUat: [],
		});
		expect(duplicatedClerkCookies("x__session=a; x__session=b").hostOnly).toEqual([]);
	});

	test("tolerates malformed segments, spaces and an empty header", () => {
		expect(duplicatedClerkCookies(";; ; =x; junk;  __session = a ;__session=b;")).toEqual({
			hostOnly: ["__session"],
			clientUat: [],
		});
		expect(duplicatedClerkCookies("")).toEqual({ hostOnly: [], clientUat: [] });
		expect(duplicatedClerkCookies(null)).toEqual({ hostOnly: [], clientUat: [] });
	});

	test("a single copy of each Clerk cookie is clean", () => {
		expect(duplicatedClerkCookies("__session=a; __client_uat=1; __clerk_db_jwt=z")).toEqual({
			hostOnly: [],
			clientUat: [],
		});
	});
});

describe("hasScrubMarker", () => {
	test("detects the loop marker by name only", () => {
		expect(hasScrubMarker("a=1; iforge_cookie_scrub=1")).toBe(true);
		expect(hasScrubMarker("a=1; x_iforge_cookie_scrub=1")).toBe(false);
		expect(hasScrubMarker(null)).toBe(false);
	});
});

describe("parentDomains", () => {
	test("a dashboard host one label below the registrable domain gives that domain", () => {
		expect(parentDomains(["https://cloud.example.test"], "http://x/")).toEqual(["example.test"]);
	});

	test("a deeper host gives every ancestor down to the last two labels", () => {
		expect(parentDomains(["https://a.b.example.test"], "http://x/")).toEqual([
			"b.example.test",
			"example.test",
		]);
	});

	test("loopback gives none", () => {
		expect(parentDomains(["http://localhost:3000"], "http://x/")).toEqual([]);
		expect(parentDomains([], "http://localhost:3000/agents")).toEqual([]);
		expect(parentDomains([], "http://127.0.0.1:3000/agents")).toEqual([]);
	});

	test("an empty allowlist uses the request host", () => {
		expect(parentDomains([], "https://cloud.example.test/agents")).toEqual(["example.test"]);
	});

	test("two allowed hosts do not repeat a shared parent", () => {
		expect(
			parentDomains(["https://cloud.example.test", "https://app.example.test"], "http://x/"),
		).toEqual(["example.test"]);
	});
});

describe("matchingCookiePaths", () => {
	test("a nested path matches / and each prefix, with and without a trailing slash", () => {
		expect([...matchingCookiePaths("/agents/x")].sort()).toEqual(
			["/", "/agents", "/agents/", "/agents/x"].sort(),
		);
	});

	test("the root path is only /", () => {
		expect(matchingCookiePaths("/")).toEqual(["/"]);
	});

	test("a trailing slash on the request path adds the slash form of the last segment", () => {
		expect([...matchingCookiePaths("/agents/")].sort()).toEqual(
			["/", "/agents", "/agents/"].sort(),
		);
	});

	test("a very deep path is bounded", () => {
		const deep = `/${Array.from({ length: 40 }, (_, i) => `s${i}`).join("/")}`;
		expect(matchingCookiePaths(deep).length).toBeLessThanOrEqual(2 * 12 + 1);
	});
});

describe("scrub lines", () => {
	const domains = ["example.test"];

	test("host-only names are expired on every parent domain and path, plain and partitioned", () => {
		const lines = hostOnlyScrubLines(["__session"], domains, "/agents");
		expect(lines).toContain(
			"__session=; Domain=example.test; Path=/; Max-Age=0; Secure; SameSite=Lax",
		);
		expect(lines).toContain(
			"__session=; Domain=example.test; Path=/agents; Max-Age=0; Secure; SameSite=Lax; Partitioned",
		);
		expect(lines.every((line) => line.startsWith("__session=;"))).toBe(true);
		expect(lines.every((line) => line.includes("Domain=example.test"))).toBe(true);
	});

	test("the host-only scrub never carries a host-only (no Domain) deletion", () => {
		const lines = hostOnlyScrubLines(["__session"], domains, "/agents");
		expect(lines.some((line) => !line.includes("Domain="))).toBe(false);
	});

	test("the client_uat scrub never emits a Domain deletion for path /", () => {
		const lines = clientUatScrubLines(["__client_uat"], domains, "/agents/x");
		expect(lines.some((line) => line.includes("Domain=") && line.includes("Path=/;"))).toBe(false);
	});

	test("the client_uat scrub expires host-only copies at every path, including /", () => {
		const lines = clientUatScrubLines(["__client_uat"], domains, "/agents");
		expect(lines).toContain("__client_uat=; Path=/; Max-Age=0; Secure; SameSite=Lax");
		expect(lines).toContain("__client_uat=; Path=/agents; Max-Age=0; Secure; SameSite=Lax");
		expect(lines).toContain(
			"__client_uat=; Domain=example.test; Path=/agents; Max-Age=0; Secure; SameSite=Lax",
		);
	});

	test("a name outside the cookie-name grammar is never turned into a header line", () => {
		expect(hostOnlyScrubLines(["a=b; Path=/x"], domains, "/")).toEqual([]);
		expect(clientUatScrubLines(["a\r\nSet-Cookie: x"], domains, "/")).toEqual([]);
	});

	test("no scrub line carries a value", () => {
		const all = [
			...hostOnlyScrubLines(["__session", "__session_AbC1"], domains, "/agents/x"),
			...clientUatScrubLines(["__client_uat"], domains, "/agents/x"),
		];
		for (const line of all) expect(line).toMatch(/^[A-Za-z0-9_-]+=;/);
	});
});
