import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

// Prove the Nitro routeRules behave from the built bun server, the server the
// hosted image runs. These syntactically valid fixture keys do not belong to a
// Clerk tenant. PostHog is replaced by a preloaded fetch stub.
for (const key of Object.keys(process.env)) {
	if (/^(VITE_|CLERK_|SENTRY_|VERCEL(?:_|$))/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
	NODE_ENV: "production",
	CI: "1",
	NITRO_PRESET: "bun",
	VITE_IFORGE_HOSTED: "true",
	VITE_DEV_AUTH_BYPASS: "false",
	VITE_CLERK_PUBLISHABLE_KEY: "pk_test_c3NyLmNsZXJrLmFjY291bnRzLmRldiQ=",
});

const APP_DIR = new URL("../", import.meta.url);
const POSTHOG_HOSTS = ["us.i.posthog.com", "us-assets.i.posthog.com"];

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

let child;
let base;
let stubLog;
let stderr = "";

function stubRecords() {
	if (!existsSync(stubLog)) return [];
	return readFileSync(stubLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function rawGet(path) {
	// fetch() normalizes the path, so a base-escape attempt needs a raw request.
	const { port } = new URL(base);
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode));
		});
		req.on("error", reject);
		req.end();
	});
}

before(async () => {
	execFileSync("bun", ["run", "build"], {
		cwd: APP_DIR,
		stdio: "pipe",
		timeout: 240_000,
		maxBuffer: 10 * 1024 * 1024,
	});
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	stubLog = join(mkdtempSync(join(tmpdir(), "route-rules-parity-")), "stub.log");
	child = spawn(
		"bun",
		["--preload", "./scripts/fixtures/posthog-fetch-stub.mjs", ".output/server/index.mjs"],
		{
			cwd: APP_DIR,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				PORT: String(port),
				NITRO_PORT: String(port),
				HOST: "127.0.0.1",
				NITRO_HOST: "127.0.0.1",
				CLERK_SECRET_KEY: "sk_test_parity_fixture",
				CLERK_TELEMETRY_DISABLED: "1",
				PARITY_STUB_LOG: stubLog,
			},
		},
	);
	child.stdout.on("data", () => {});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const deadline = Date.now() + 60_000;
	for (;;) {
		try {
			const res = await fetch(`${base}/sign-in`, {
				headers: { "user-agent": "Mozilla/5.0" },
				redirect: "manual",
			});
			await res.arrayBuffer();
			if (res.status === 200) break;
		} catch {
			// not listening yet
		}
		if (Date.now() > deadline)
			throw new Error(`bun server never answered /sign-in 200:\n${stderr}`);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
});

after(() => {
	child?.kill();
});

const get = (path, init = {}) =>
	fetch(`${base}${path}`, {
		redirect: "manual",
		...init,
		headers: { "user-agent": "Mozilla/5.0", ...(init.headers ?? {}) },
	});

for (const [source, target] of [
	["/wallet", "/?settings=billing-wallet"],
	["/subscription", "/?settings=billing-plan"],
	["/pricing", "/?settings=billing-plan"],
	["/settings/billing/pricing", "/?settings=billing-plan"],
]) {
	test(`${source} answers 307 to ${target}`, async () => {
		const res = await get(source);
		await res.arrayBuffer();
		assert.equal(res.status, 307);
		assert.equal(res.headers.get("location"), target);
	});
}

test("PostHog static assets proxy to the assets host without the cookie", async () => {
	const res = await get("/_cdi/px/static/array.js?v=1", {
		headers: { cookie: "__session=parity-fixture" },
	});
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("x-parity-stub"), "posthog");
	const echo = await res.json();
	assert.equal(echo.url, "https://us-assets.i.posthog.com/static/array.js?v=1");
	assert.equal(echo.method, "GET");
	assert.equal(echo.headers.cookie, undefined);
});

test("PostHog ingest proxies to the ingest host with its method, query and body, without the cookie", async () => {
	const body = JSON.stringify({ event: "parity", properties: { distinct_id: "fixture" } });
	const res = await get("/_cdi/px/e/?ip=0", {
		method: "POST",
		headers: { cookie: "__session=parity-fixture", "content-type": "application/json" },
		body,
	});
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("x-parity-stub"), "posthog");
	const echo = await res.json();
	assert.equal(echo.url, "https://us.i.posthog.com/e/?ip=0");
	assert.equal(echo.method, "POST");
	assert.equal(echo.bodyLength, Buffer.byteLength(body));
	assert.equal(echo.headers.cookie, undefined);
});

test("PostHog remote config under /array proxies to the assets host", async () => {
	const res = await get("/_cdi/px/array/phc_parity/config.js");
	assert.equal(res.headers.get("x-parity-stub"), "posthog");
	const echo = await res.json();
	assert.equal(echo.url, "https://us-assets.i.posthog.com/array/phc_parity/config.js");
});

test("a path that escapes the proxy base is refused and reaches no upstream", async () => {
	const path = "/_cdi/px/..%2f..%2fwallet";
	const status = await rawGet(path);
	assert.ok(status >= 400 && status < 500, `expected a 4xx, got ${status}`);
	if (status !== 400) console.log(`# escape answered ${status}, not 400`);
	const hit = stubRecords().filter((r) => r.url.includes("wallet"));
	assert.deepEqual(hit, []);
});

test("the proxy reaches only the two PostHog hosts", () => {
	const records = stubRecords();
	assert.ok(records.length > 0, "the stub saw no upstream request");
	for (const record of records) {
		assert.ok(
			POSTHOG_HOSTS.includes(new URL(record.url).host),
			`upstream request to ${record.url}`,
		);
	}
});

test("signed-out /sign-in answers 200 with a CSP nonce and no-store (the Kamal healthcheck)", async () => {
	const res = await get("/sign-in");
	await res.arrayBuffer();
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-security-policy") ?? "", /'nonce-/);
	assert.match(res.headers.get("cache-control") ?? "", /no-store/);
});
