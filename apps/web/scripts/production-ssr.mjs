import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { after, mock, test } from "node:test";
import { AGENT_FILES } from "../src/lib/agent-files.ts";

// Exercise the deployed bundle graph with real Clerk middleware and providers.
// These syntactically valid fixture keys do not belong to a Clerk tenant.
for (const key of Object.keys(process.env)) {
	if (/^(VITE_|CLERK_|SENTRY_|VERCEL(?:_|$)|CLAWDI_APPLE_|CLAWDI_ANDROID_CERT_)/.test(key)) {
		delete process.env[key];
	}
}
Object.assign(process.env, {
	NODE_ENV: "production",
	CI: "1",
	VERCEL: "1",
	VERCEL_ENV: "production",
	NITRO_PRESET: "vercel",
	VITE_IFORGE_HOSTED: "true",
	VITE_DEV_AUTH_BYPASS: "false",
	VITE_CLERK_PUBLISHABLE_KEY: "pk_test_c3NyLmNsZXJrLmFjY291bnRzLmRldiQ=",
	// iforge (06.4.3-25, D-26 M1): the one origin a state-changing request may come from.
	IFORGE_DASHBOARD_ORIGINS: "https://cloud.example.test",
});

execFileSync("bun", ["run", "build"], {
	cwd: new URL("../", import.meta.url),
	stdio: "pipe",
	timeout: 120_000,
	maxBuffer: 10 * 1024 * 1024,
});

process.env.CLERK_SECRET_KEY = "sk_test_ssr_fixture";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.CLERK_JWT_KEY = publicKey.export({ type: "spki", format: "pem" });
process.env.CLERK_TELEMETRY_DISABLED = "1";
// iforge (06.1-13): signed-in dashboard SSR runs the fork's access gate, which
// asks the cloud API for GET /v1/access/status before the dashboard renders.
// Answer that one call as provisioned; any other request still fails the run.
const ACCESS_STATUS_PATH = "/v1/access/status";
const requestPath = (input) => new URL(String(input?.url ?? input)).pathname;
const network = mock.method(globalThis, "fetch", async (input) => {
	if (requestPath(input) === ACCESS_STATUS_PATH) return Response.json({ state: "provisioned" });
	throw new Error("Public signed-out SSR must not need an external service");
});
const { default: server } = await import("../.vercel/output/functions/__server.func/index.mjs");

after(() => {
	const external = network.mock.calls.filter(
		(call) => requestPath(call.arguments[0]) !== ACCESS_STATUS_PATH,
	);
	assert.equal(external.length, 0, "SSR attempted an external request");
});

function request(path) {
	return new Request(`http://localhost:3100${path}`, {
		headers: { "user-agent": "Mozilla/5.0" },
	});
}

function authenticatedRequest(path) {
	const now = Math.floor(Date.now() / 1000);
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encode({
		alg: "RS256",
		typ: "JWT",
		kid: "ssr-fixture",
		cat: "cl_B7d4PD111AAA",
	});
	const payload = `${header}.${encode({
		iss: "https://ssr.clerk.accounts.dev",
		sub: "user_ssr_fixture",
		sid: "sess_ssr_fixture",
		iat: now,
		nbf: now - 5,
		exp: now + 60,
		v: 2,
		sts: "active",
	})}`;
	const token = `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
	const authenticated = request(path);
	authenticated.headers.set("authorization", `Bearer ${token}`);
	return authenticated;
}

for (const [path, envKey, value] of [
	["/.well-known/apple-app-site-association", "IFORGE_APPLE_TEAM_ID", "ABCDE12345"],
	["/.well-known/assetlinks.json", "IFORGE_ANDROID_CERT_SHA256", Array(32).fill("AB").join(":")],
]) {
	for (const method of ["GET", "HEAD"]) {
		for (const configured of [false, true]) {
			test(`production ${method} ${path} bypasses auth (${configured ? "configured" : "unset"})`, async () => {
				try {
					if (configured) process.env[envKey] = value;
					else delete process.env[envKey];
					const input = new Request(request(path), { method });
					// A stale credential must not start Clerk's authentication/handshake flow.
					input.headers.set("authorization", "Bearer expired-session");
					input.headers.set("cookie", "__session=expired-session");
					const response = await server.fetch(input);
					assert.equal(response.status, configured ? 200 : 404);
					assert.equal(response.headers.get("location"), null);
					assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
					assert.equal(response.headers.get("content-security-policy"), null);
					assert.equal(response.headers.get("set-cookie"), null);
					assert.equal(response.headers.get("x-clerk-auth-status"), null);
					assert.equal(
						response.headers.get("cache-control"),
						configured
							? "public, max-age=300, s-maxage=300, stale-while-revalidate=86400"
							: "no-store",
					);
					if (configured && method === "GET") {
						assert.match(await response.text(), /dev\.iforge\.app/);
					} else assert.equal(await response.text(), "");
				} finally {
					delete process.env[envKey];
				}
			});
		}
	}
}

test("production documents use fresh CSP nonces on every executable script", async () => {
	const nonces = new Set();
	for (let i = 0; i < 2; i++) {
		const response = await server.fetch(request("/sign-in"));
		assert.equal(response.status, 200);
		const csp = response.headers.get("content-security-policy") ?? "";
		const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
		assert.ok(nonce);
		assert.match(csp, /'strict-dynamic'/);
		assert.doesNotMatch(csp, /script-src[^;]*(?:'unsafe-inline'|'unsafe-eval')/);
		assert.match(response.headers.get("cache-control") ?? "", /no-store/);
		assert.equal(response.headers.get("x-content-type-options"), "nosniff");
		assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
		nonces.add(nonce);
		const html = await response.text();
		for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
			if (/type="(?:application\/json|application\/ld\+json)"/.test(tag)) continue;
			assert.ok(tag.includes(`nonce="${nonce}"`), `Script without matching nonce: ${tag}`);
		}
		assert.ok(html.includes(`<meta name="csp-nonce" content="${nonce}"`));
	}
	assert.equal(nonces.size, 2);
});

for (const file of Object.values(AGENT_FILES)) {
	for (const method of ["GET", "HEAD"]) {
		test(`production ${method} ${file.path} stays publicly cacheable without a document nonce`, async () => {
			const response = await server.fetch(new Request(request(file.path), { method }));
			assert.equal(response.status, file.path === AGENT_FILES.legacyGuide.path ? 301 : 200);
			assert.equal(
				response.headers.get("cache-control"),
				"public, max-age=300, s-maxage=300, stale-while-revalidate=86400",
			);
			assert.equal(response.headers.get("content-security-policy"), null);
			assert.equal(response.headers.get("content-type"), `${file.contentType}; charset=utf-8`);
			assert.equal(response.headers.get("x-content-type-options"), "nosniff");
			assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
			if (file.path === AGENT_FILES.legacyGuide.path) {
				assert.equal(response.headers.get("location"), "https://iforge.dev/get-started.md");
			}
		});
	}
}

for (const [path, title] of [
	["/sign-in", "Sign in"],
	["/sign-in/factor-one", "Sign in"],
	["/sign-up", "Sign up"],
	["/sign-up/verify-email-address", "Sign up"],
]) {
	test(`production SSR renders ${path} with Clerk`, async () => {
		const response = await server.fetch(request(path));
		const html = await response.text();
		assert.equal(response.status, 200, html);
		assert.match(response.headers.get("content-type"), /text\/html/);
		assert.ok(html.includes(`<title>${title} · iforge</title>`));
		assert.match(html, /window\.__clerk_init_state = /);
		assert.match(html, /"isAuthenticated":false/);
		assert.match(html, /<\/body><\/html>$/);
	});
}

for (const path of ["/", "/agents"]) {
	test(`production SSR renders signed-in ${path} without a session loading replacement`, async (t) => {
		// Disabled dashboard queries still schedule cache GC; keep those timers
		// scoped to this SSR request instead of retaining them in the test worker.
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const response = await server.fetch(authenticatedRequest(path));
		const html = await response.text();
		assert.equal(response.status, 200, html);
		assert.equal(response.headers.get("location"), null);
		assert.match(html, /data-testid="dashboard-page-content"/);
		assert.doesNotMatch(html, /Loading session/);
	});
}

test("production SSR redirects the signed-out hosted homepage to the marketing root", async () => {
	const response = await server.fetch(request("/"));
	assert.equal(response.status, 307);
	assert.equal(response.headers.get("location"), "https://iforge.dev/");
	assert.equal(response.headers.get("cache-control"), "private, no-store");
	assert.equal(await response.text(), "");
});

for (const path of [
	"/dashboard",
	"/dashboard?deploy_profile=sui&settings=billing-wallet",
	"/agents",
	"/?settings=billing-wallet",
	"/oauth/codex/callback?code=opaque&state=state",
]) {
	test(`production SSR protects ${path} without auth bypass`, async () => {
		const response = await server.fetch(request(path));
		assert.equal(response.status, 307);
		assert.equal(
			response.headers.get("location"),
			`/sign-in?redirect_url=${encodeURIComponent(path)}`,
		);
		assert.equal(response.headers.get("cache-control"), "private, no-store");
		assert.equal(await response.text(), "");
	});
}

test("only association files bypass Clerk while consecutive dashboard requests retain authentication", async () => {
	try {
		process.env.IFORGE_APPLE_TEAM_ID = "ABCDE12345";
		for (const path of [
			"/.well-known/apple-app-site-association",
			"/dashboard",
			"/.well-known/apple-app-site-association",
			"/dashboard",
		]) {
			const response = await server.fetch(authenticatedRequest(path));
			if (path === "/dashboard") {
				// Only Clerk's authenticated context can admit the protected alias.
				assert.equal(response.status, 200);
				assert.equal(response.headers.get("location"), null);
				assert.match(await response.text(), /data-testid="dashboard-page-content"/);
			} else {
				assert.equal(response.status, 200);
				assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
				assert.equal(response.headers.get("location"), null);
				assert.equal(response.headers.get("set-cookie"), null);
				assert.equal(response.headers.get("x-clerk-auth-status"), null);
				assert.equal(response.headers.get("content-security-policy"), null);
				assert.match(await response.text(), /ABCDE12345\.dev\.iforge\.app/);
			}
		}
	} finally {
		delete process.env.IFORGE_APPLE_TEAM_ID;
	}
});

test("agent-skills discovery retains Clerk and main's public-file nonce exemption", async () => {
	const response = await server.fetch(request("/.well-known/agent-skills/index.json"));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("x-clerk-auth-status"), "signed-out");
	assert.equal(response.headers.get("content-security-policy"), null);
	assert.ok((await response.json()).skills.length > 0);
});

for (const path of ["/.well-known/unknown", "/.well-known/assetlinks.json/extra"]) {
	test(`unknown association path ${path} retains Clerk and a document nonce`, async () => {
		const response = await server.fetch(request(path));
		assert.equal(response.status, 404);
		assert.equal(response.headers.get("x-clerk-auth-status"), "signed-out");
		assert.match(response.headers.get("content-type") ?? "", /text\/html/);
		// Start's unmatched-route 404 drops contextual response headers, as on main.
		// The rendered nonce proves security middleware still ran for this request.
		const html = await response.text();
		const nonce = html.match(/<meta name="csp-nonce" content="([^"]+)"/)?.[1];
		assert.ok(nonce);
		for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
			if (/type="(?:application\/json|application\/ld\+json)"/.test(tag)) continue;
			assert.ok(tag.includes(`nonce="${nonce}"`), `Script without matching nonce: ${tag}`);
		}
	});
}

for (const search of ["", "?deploy_profile=sui&settings=billing-wallet"]) {
	test(`production SSR renders dashboard alias ${search} as the overview`, async () => {
		const response = await server.fetch(authenticatedRequest(`/dashboard${search}`));
		const html = await response.text();
		assert.equal(response.status, 200, html);
		assert.equal(response.headers.get("location"), null);
		assert.match(html, /data-testid="dashboard-page-content"/);
		assert.doesNotMatch(html, /Loading session/);
		// The product name is iforge (APP_TITLE, 03.1-07); upstream #1811 asserts its own brand here.
		assert.match(html, /<title>Overview · iforge<\/title>/);
	});
}

// iforge (06.4.3-25, D-26 M1): runtime pages are same-site with the dashboard, so the
// dashboard server refuses any state-changing request or server-function call whose
// Origin is not exactly the dashboard origin.
const RUNTIME_ORIGIN = "https://hdep-m1probe.example.test";
const DASHBOARD_ORIGIN = "https://cloud.example.test";
const GUARD_HEADER = "x-iforge-origin-guard";

function guarded(path, { method, origin, fetchSite }) {
	const headers = { "user-agent": "Mozilla/5.0" };
	if (origin) headers.origin = origin;
	if (fetchSite) headers["sec-fetch-site"] = fetchSite;
	return server.fetch(new Request(`http://localhost:3100${path}`, { method, headers }));
}

test("origin guard: refuses a runtime-origin server-function POST", async () => {
	const response = await guarded("/_serverFn/m1-probe", {
		method: "POST",
		origin: RUNTIME_ORIGIN,
		fetchSite: "same-site",
	});
	assert.equal(response.status, 403);
	assert.equal(response.headers.get(GUARD_HEADER), "refused");
});

test("origin guard: refuses a runtime-origin page POST", async () => {
	const response = await guarded("/agents", {
		method: "POST",
		origin: RUNTIME_ORIGIN,
		fetchSite: "same-site",
	});
	assert.equal(response.status, 403);
	assert.equal(response.headers.get(GUARD_HEADER), "refused");
});

test("origin guard: refuses a same-site server-function GET", async () => {
	const response = await guarded("/_serverFn/m1-probe", {
		method: "GET",
		fetchSite: "same-site",
	});
	assert.equal(response.status, 403);
	assert.equal(response.headers.get(GUARD_HEADER), "refused");
});

test("origin guard: lets the dashboard origin through", async () => {
	const response = await guarded("/_serverFn/m1-probe", {
		method: "POST",
		origin: DASHBOARD_ORIGIN,
		fetchSite: "same-origin",
	});
	assert.equal(response.headers.get(GUARD_HEADER), null);
	await response.text();
});

test("origin guard: a cross-site navigation still renders", async () => {
	const response = await guarded("/sign-in", {
		method: "GET",
		origin: RUNTIME_ORIGIN,
		fetchSite: "same-site",
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get(GUARD_HEADER), null);
	// Drain the stream so its lifetime timer does not hold the process open.
	await response.text();
});

// iforge (06.4.3-26, D-26 M2): a tenant page can plant `Domain=<registrable domain>` cookies named
// like Clerk's. A browser then sends both copies, and Clerk's backend keeps the first. The
// dashboard server must never render, or run a server function, on a duplicated Clerk
// session cookie.
const GUARD_COOKIE_HEADER = "x-iforge-cookie-guard";
// The fixture publishable key is a development instance, which needs a dev browser cookie.
const DEV_BROWSER_COOKIE = "__clerk_db_jwt=dvb_fixture";

// A real Clerk session token carries the session-token category in its header. Since
// @clerk/backend 3.34 (upstream #1960, merge step 5) a cookie token without it is signed
// out as `token-type-mismatch`, so the fixture must carry it, as `authenticatedRequest` does.
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

function fixtureToken(sub, iat) {
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encode({
		alg: "RS256",
		typ: "JWT",
		kid: "ssr-fixture",
		cat: SESSION_TOKEN_CATEGORY,
	});
	const payload = `${header}.${encode({
		iss: "https://ssr.clerk.accounts.dev",
		sub,
		sid: `sess_${sub}`,
		iat,
		nbf: iat - 5,
		exp: iat + 60,
		v: 2,
		sts: "active",
	})}`;
	return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
}

function cookieRequest(path, { method = "GET", cookie, origin, fetchSite }) {
	const headers = { "user-agent": "Mozilla/5.0", cookie };
	if (origin) headers.origin = origin;
	if (fetchSite) headers["sec-fetch-site"] = fetchSite;
	return server.fetch(new Request(`http://localhost:3100${path}`, { method, headers }));
}

function duplicatedSessionCookie(iat) {
	const planted = fixtureToken("user_planted", iat);
	const real = fixtureToken("user_ssr_fixture", iat);
	// A browser sends the longer-path or older cookie first: the planted copy leads.
	return `${DEV_BROWSER_COOKIE}; __session=${planted}; __session=${real}; __client_uat=${iat}`;
}

test("cookie guard: a single session cookie renders signed in", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const iat = Math.floor(Date.now() / 1000);
	const response = await cookieRequest("/agents", {
		cookie: `${DEV_BROWSER_COOKIE}; __client_uat=${iat}; __session=${fixtureToken("user_ssr_fixture", iat)}`,
	});
	const html = await response.text();
	assert.equal(response.status, 200, html);
	assert.equal(response.headers.get(GUARD_COOKIE_HEADER), null);
	assert.match(html, /data-testid="dashboard-page-content"/);
});

test("cookie guard: a duplicated __session never renders the planted identity", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const iat = Math.floor(Date.now() / 1000);
	const response = await cookieRequest("/agents", { cookie: duplicatedSessionCookie(iat) });
	const body = await response.text();
	assert.equal(response.status, 307);
	assert.equal(response.headers.get("location"), "/agents");
	assert.equal(response.headers.get(GUARD_COOKIE_HEADER), "scrubbed");
	const setCookies = response.headers.getSetCookie();
	for (const path of ["/", "/agents"]) {
		assert.ok(
			setCookies.some(
				(line) =>
					line.startsWith("__session=;") &&
					line.includes("Domain=example.test") &&
					line.includes(`Path=${path};`) &&
					line.includes("Max-Age=0"),
			),
			`no parent-domain __session expiry for ${path}`,
		);
	}
	const marker = setCookies.find((line) => line.startsWith("iforge_cookie_scrub="));
	assert.ok(marker, "no loop marker");
	assert.doesNotMatch(marker, /Domain=/i);
	assert.ok(!body.includes("user_planted"));
	assert.ok(!setCookies.join("\n").includes("eyJ"), "a cookie value was echoed");
});

test("cookie guard: a duplicate that survives the scrub stops at a 400", async () => {
	const iat = Math.floor(Date.now() / 1000);
	const response = await cookieRequest("/agents", {
		cookie: `${duplicatedSessionCookie(iat)}; iforge_cookie_scrub=1`,
	});
	const body = await response.text();
	assert.equal(response.status, 400);
	assert.equal(response.headers.get(GUARD_COOKIE_HEADER), "refused");
	assert.equal(response.headers.get("location"), null);
	assert.ok(!body.includes("user_planted"));
});

test("cookie guard: a duplicated __session on a server function is refused", async () => {
	const iat = Math.floor(Date.now() / 1000);
	const response = await cookieRequest("/_serverFn/m2-probe", {
		method: "POST",
		cookie: duplicatedSessionCookie(iat),
		origin: DASHBOARD_ORIGIN,
		fetchSite: "same-origin",
	});
	await response.text();
	assert.equal(response.status, 409);
	assert.equal(response.headers.get(GUARD_COOKIE_HEADER), "scrubbed");
	assert.ok(
		response.headers
			.getSetCookie()
			.some((line) => line.startsWith("__session=;") && line.includes("Domain=example.test")),
	);
});
