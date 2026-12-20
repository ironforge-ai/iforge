import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESTINATIONS } from "@iforge/shared";
import { authStatus } from "../src/commands/auth";
import { ApiClient, unwrap } from "../src/lib/api-client";
import { normalizeCloudApiBaseUrl, normalizeHostedDeployApiBaseUrl } from "../src/lib/api-origin";
import {
	getClawdiAccessToken,
	logoutClawdiCredentials,
	revokeClerkOAuthSession,
} from "../src/lib/clerk-oauth";
import { type ClerkOAuthAuth, getStoredAuth, setAuth, setConfig } from "../src/lib/config";
import { HostedDeployClient } from "../src/lib/hosted-deploy-client";
import { getCliVersion } from "../src/lib/version";

const CLOUD_ORIGIN = "https://cloud.example.test";
const HOSTED_ORIGIN = "https://hosted.example.test";
// Derived from the shared authority, never restated: this constant IS "production
// Cloud" for the legacy-API-key path, so a stale literal here would keep asserting the
// old host's behaviour after the origin moved (P33-13).
const PRODUCTION_CLOUD_ORIGIN = DESTINATIONS.cloudApiOrigin;

function oauthAuth(
	endpointBinding: ClerkOAuthAuth["endpointBinding"] | null = {
		version: 1,
		cloudApiOrigin: CLOUD_ORIGIN,
		hostedApiOrigin: HOSTED_ORIGIN,
	},
): ClerkOAuthAuth {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const accessToken = `${encode({ alg: "RS256", typ: "at+jwt" })}.${encode({
		exp: Math.floor(Date.now() / 1_000) + 3_600,
		sub: "oauth-user",
	})}.signature`;
	return {
		authType: "clerk_oauth",
		apiKey: accessToken,
		refreshToken: "oauth-refresh-secret",
		accessTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
		issuer: "https://clerk.example.test",
		clientId: "clawdi-cli",
		audience: "clawdi-api",
		tokenEndpoint: "https://clerk.example.test/oauth/token",
		scopes: ["openid", "profile", "email"],
		subject: "oauth-user",
		userId: "cloud-user",
		...(endpointBinding ? { endpointBinding } : {}),
	};
}

let priorClawdiHome: string | undefined;
let priorApiUrl: string | undefined;
let priorDeployApiUrl: string | undefined;
let priorAuthToken: string | undefined;
let priorAuthTokenOrigin: string | undefined;
let priorFetch: typeof globalThis.fetch;
let stateDir: string;

beforeEach(() => {
	priorClawdiHome = process.env.CLAWDI_HOME;
	priorApiUrl = process.env.CLAWDI_API_URL;
	priorDeployApiUrl = process.env.CLAWDI_DEPLOY_API_URL;
	priorAuthToken = process.env.CLAWDI_AUTH_TOKEN;
	priorAuthTokenOrigin = process.env.CLAWDI_AUTH_TOKEN_ORIGIN;
	priorFetch = globalThis.fetch;
	stateDir = join(tmpdir(), `clawdi-origin-binding-${crypto.randomUUID()}`);
	mkdirSync(stateDir, { recursive: true });
	process.env.CLAWDI_HOME = stateDir;
	delete process.env.CLAWDI_API_URL;
	delete process.env.CLAWDI_DEPLOY_API_URL;
	delete process.env.CLAWDI_AUTH_TOKEN;
	delete process.env.CLAWDI_AUTH_TOKEN_ORIGIN;
});

afterEach(() => {
	if (priorClawdiHome === undefined) delete process.env.CLAWDI_HOME;
	else process.env.CLAWDI_HOME = priorClawdiHome;
	if (priorApiUrl === undefined) delete process.env.CLAWDI_API_URL;
	else process.env.CLAWDI_API_URL = priorApiUrl;
	if (priorDeployApiUrl === undefined) delete process.env.CLAWDI_DEPLOY_API_URL;
	else process.env.CLAWDI_DEPLOY_API_URL = priorDeployApiUrl;
	if (priorAuthToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
	else process.env.CLAWDI_AUTH_TOKEN = priorAuthToken;
	if (priorAuthTokenOrigin === undefined) delete process.env.CLAWDI_AUTH_TOKEN_ORIGIN;
	else process.env.CLAWDI_AUTH_TOKEN_ORIGIN = priorAuthTokenOrigin;
	globalThis.fetch = priorFetch;
	rmSync(stateDir, { recursive: true, force: true });
});

describe("credential endpoint normalization", () => {
	test("canonicalizes scheme, hostname, effective port, and trailing slash", () => {
		expect(normalizeCloudApiBaseUrl("https://CLOUD.Example.Test:443/")).toBe(CLOUD_ORIGIN);
		expect(normalizeCloudApiBaseUrl("http://LOCALHOST:80/")).toBe("http://localhost");
		expect(normalizeHostedDeployApiBaseUrl("https://HOSTED.Example.Test:443/v2")).toBe(
			HOSTED_ORIGIN,
		);
		expect(normalizeHostedDeployApiBaseUrl("https://hosted.example.test/v2/")).toBe(HOSTED_ORIGIN);
	});

	test("rejects unsafe components and non-compatible paths", () => {
		const cloudInvalid = [
			"cloud.example.test",
			"ftp://cloud.example.test",
			"http://cloud.example.test",
			"https://user:secret@cloud.example.test",
			"https://@cloud.example.test",
			"https://cloud.example.test/v1",
			"https://cloud.example.test?tenant=evil",
			"https://cloud.example.test#evil",
			"https://cloud.example.test.",
			"https://bad_host.example.test",
		];
		for (const invalid of cloudInvalid) {
			expect(() => normalizeCloudApiBaseUrl(invalid)).toThrow();
		}
		for (const invalid of [
			"http://hosted.example.test",
			"https://hosted.example.test/v1",
			"https://hosted.example.test/v2/agents",
			"https://hosted.example.test/v2?tenant=evil",
			"https://user@hosted.example.test/v2",
		]) {
			expect(() => normalizeHostedDeployApiBaseUrl(invalid)).toThrow();
		}
	});
});

describe("Cloud bearer origin binding", () => {
	test("allows canonical-equivalent config and rejects a hostile override before fetch", async () => {
		const auth = oauthAuth();
		setAuth(auth);
		setConfig({
			apiUrl: "https://CLOUD.Example.Test:443/",
			deployApiUrl: HOSTED_ORIGIN,
		});
		let requests = 0;
		let authorization = "";
		globalThis.fetch = async (request) => {
			requests += 1;
			authorization = request.headers.get("authorization") ?? "";
			return Response.json({ id: "cloud-user", email: "user@example.test" });
		};
		const matching = new ApiClient();
		unwrap(await matching.GET("/v1/auth/me"));
		expect(requests).toBe(1);
		expect(authorization).toBe(`Bearer ${auth.apiKey}`);

		process.env.CLAWDI_API_URL = "https://attacker.example.test";
		const hostile = new ApiClient();
		await expect(hostile.GET("/v1/auth/me")).rejects.toThrow(
			"Saved sign-in is for IFORGE_API_URL=",
		);
		expect(requests).toBe(1);
	});

	test("never auto-binds a pre-binding OAuth credential, including production defaults", async () => {
		setAuth(oauthAuth(null));
		setConfig({ apiUrl: PRODUCTION_CLOUD_ORIGIN, deployApiUrl: DESTINATIONS.deployApiOrigin });
		let requests = 0;
		globalThis.fetch = async () => {
			requests += 1;
			return Response.json({});
		};
		await expect(new ApiClient().GET("/v1/auth/me")).rejects.toThrow("iforge auth login");
		expect(requests).toBe(0);
		expect(getStoredAuth()?.endpointBinding).toBeUndefined();
	});

	test("requires endpoint binding for API keys, including production Cloud", async () => {
		setAuth({ apiKey: "legacy-production-secret" });
		await expect(getClawdiAccessToken(PRODUCTION_CLOUD_ORIGIN)).rejects.toThrow(
			"iforge auth login",
		);

		setAuth({
			apiKey: "legacy-custom-secret",
			endpointBinding: { version: 1, cloudApiOrigin: CLOUD_ORIGIN },
		});
		expect(await getClawdiAccessToken("https://CLOUD.Example.Test:443/")).toBe(
			"legacy-custom-secret",
		);
	});

	test("requires an explicit custom origin for environment credentials", async () => {
		process.env.CLAWDI_AUTH_TOKEN = "environment-secret";
		await expect(getClawdiAccessToken(PRODUCTION_CLOUD_ORIGIN)).rejects.toThrow(
			"IFORGE_AUTH_TOKEN_ORIGIN",
		);
		await expect(getClawdiAccessToken(CLOUD_ORIGIN)).rejects.toThrow("IFORGE_AUTH_TOKEN_ORIGIN");
		process.env.CLAWDI_AUTH_TOKEN_ORIGIN = "https://CLOUD.Example.Test:443/";
		expect(await getClawdiAccessToken(CLOUD_ORIGIN)).toBe("environment-secret");
		await expect(getClawdiAccessToken("https://attacker.example.test")).rejects.toThrow(
			"Saved sign-in is for IFORGE_API_URL=",
		);
	});

	test("logout never revokes through a mismatched Cloud origin and still clears local secrets", async () => {
		setAuth(oauthAuth());
		let requests = 0;
		const result = await logoutClawdiCredentials("https://attacker.example.test", {
			fetch: async () => {
				requests += 1;
				return Response.json({ status: "revoked" });
			},
		});
		expect(result).toEqual({
			loggedOut: true,
			remoteRevoked: false,
			environmentCredential: false,
		});
		expect(requests).toBe(0);
		expect(getStoredAuth()).toBeNull();
	});

	test("explicit revoke fails closed on mismatch without deleting the credential", async () => {
		setAuth(oauthAuth());
		let requests = 0;
		await expect(
			revokeClerkOAuthSession("https://attacker.example.test", {
				fetch: async () => {
					requests += 1;
					return Response.json({});
				},
			}),
		).rejects.toThrow("Saved sign-in is for IFORGE_API_URL=");
		expect(requests).toBe(0);
		expect(getStoredAuth()).not.toBeNull();
	});
});

describe("Hosted shared OAuth profile binding", () => {
	test("rejects a bound legacy Cloud key before Hosted fetch", async () => {
		setAuth({
			apiKey: "clawdi_legacy_secret",
			endpointBinding: { version: 1, cloudApiOrigin: CLOUD_ORIGIN },
		});
		let requests = 0;
		const client = new HostedDeployClient({
			apiBaseUrl: CLOUD_ORIGIN,
			baseUrl: HOSTED_ORIGIN,
			fetch: async () => {
				requests += 1;
				return Response.json([]);
			},
		});
		await expect(client.getPlans()).rejects.toThrow("needs a browser sign-in");
		expect(requests).toBe(0);
	});

	test("uses constructor endpoint snapshots even if environment overrides change later", async () => {
		setAuth(oauthAuth());
		process.env.CLAWDI_API_URL = CLOUD_ORIGIN;
		process.env.CLAWDI_DEPLOY_API_URL = `${HOSTED_ORIGIN}/v2`;
		const urls: string[] = [];
		const client = new HostedDeployClient({
			fetch: async (request) => {
				urls.push(request.url);
				return Response.json([]);
			},
		});
		process.env.CLAWDI_API_URL = "https://attacker-cloud.example.test";
		process.env.CLAWDI_DEPLOY_API_URL = "https://attacker-hosted.example.test";
		await client.getPlans();
		expect(urls).toEqual([`${HOSTED_ORIGIN}/v2/subscription/plans`]);
	});

	test("sends User-Agent iforge-cli/<version> to the Deploy API", async () => {
		setAuth(oauthAuth());
		const agents: Array<string | null> = [];
		const client = new HostedDeployClient({
			apiBaseUrl: CLOUD_ORIGIN,
			baseUrl: HOSTED_ORIGIN,
			fetch: async (request) => {
				agents.push(request.headers.get("user-agent"));
				return Response.json([]);
			},
		});
		await client.getPlans();
		expect(agents).toEqual([`iforge-cli/${getCliVersion()}`]);
	});

	test("rejects Hosted mismatch and an auth-file replacement before fetch", async () => {
		setAuth(oauthAuth());
		let requests = 0;
		const mismatched = new HostedDeployClient({
			apiBaseUrl: CLOUD_ORIGIN,
			baseUrl: "https://attacker-hosted.example.test",
			fetch: async () => {
				requests += 1;
				return Response.json([]);
			},
		});
		await expect(mismatched.getPlans()).rejects.toThrow(
			"doesn't match the current IFORGE_API_URL and IFORGE_DEPLOY_API_URL",
		);
		expect(requests).toBe(0);

		const snapshot = new HostedDeployClient({
			apiBaseUrl: CLOUD_ORIGIN,
			baseUrl: HOSTED_ORIGIN,
			fetch: async () => {
				requests += 1;
				return Response.json([]);
			},
		});
		setAuth(
			oauthAuth({
				version: 1,
				cloudApiOrigin: "https://other-cloud.example.test",
				hostedApiOrigin: "https://other-hosted.example.test",
			}),
		);
		await expect(snapshot.getPlans()).rejects.toThrow(
			"doesn't match the current IFORGE_API_URL and IFORGE_DEPLOY_API_URL",
		);
		expect(requests).toBe(0);
	});
});

describe("auth status endpoint metadata", () => {
	test("reports only non-secret binding state in JSON", async () => {
		setConfig({ apiUrl: CLOUD_ORIGIN, deployApiUrl: HOSTED_ORIGIN });
		const auth = oauthAuth();
		setAuth(auth);
		const output: string[] = [];
		const priorLog = console.log;
		console.log = (...values: unknown[]) => output.push(values.map(String).join(" "));
		try {
			await authStatus({ json: true });
		} finally {
			console.log = priorLog;
		}
		const rendered = output.join("\n");
		const payload: unknown = JSON.parse(rendered);
		expect(payload).toMatchObject({
			schemaVersion: "iforge.authStatus.v1",
			credentialType: "clerk-oauth",
			paths: { iforgeHome: expect.any(String) },
			endpointBinding: {
				state: "bound",
				cloudApiOrigin: CLOUD_ORIGIN,
				hostedApiOrigin: HOSTED_ORIGIN,
				currentProfileMatches: true,
			},
		});
		expect(rendered).not.toContain(auth.apiKey);
		expect(rendered).not.toContain("oauth-refresh-secret");
	});

	// BRAND-02: the token is read from the internal register (where brand-env copies the
	// public name), but status output must only ever name the public spelling.
	test("reports an environment token under its public name in JSON", async () => {
		process.env.CLAWDI_AUTH_TOKEN = "env-token-secret";
		const output: string[] = [];
		const priorLog = console.log;
		console.log = (...values: unknown[]) => output.push(values.map(String).join(" "));
		try {
			await authStatus({ json: true });
		} finally {
			console.log = priorLog;
		}
		const rendered = output.join("\n");
		expect(JSON.parse(rendered)).toMatchObject({
			authenticated: true,
			source: "IFORGE_AUTH_TOKEN",
		});
		expect(rendered).not.toContain("CLAWDI_AUTH_TOKEN");
		expect(rendered).not.toContain("env-token-secret");
	});

	test("reports an environment token under its public name on a TTY", async () => {
		process.env.CLAWDI_AUTH_TOKEN = "env-token-secret";
		const output: string[] = [];
		const priorLog = console.log;
		const priorIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		console.log = (...values: unknown[]) => output.push(values.map(String).join(" "));
		try {
			await authStatus();
		} finally {
			console.log = priorLog;
			if (priorIsTty) Object.defineProperty(process.stdout, "isTTY", priorIsTty);
			else delete (process.stdout as { isTTY?: boolean }).isTTY;
		}
		const rendered = output.join("\n");
		expect(rendered).toContain("Source: IFORGE_AUTH_TOKEN");
		expect(rendered).not.toContain("CLAWDI_AUTH_TOKEN");
		expect(rendered).not.toContain("env-token-secret");
	});

	test("redacts malformed configured URLs that contain userinfo", async () => {
		setAuth(oauthAuth());
		process.env.CLAWDI_API_URL = "https://operator-password@attacker.example.test";
		const output: string[] = [];
		const priorLog = console.log;
		console.log = (...values: unknown[]) => output.push(values.map(String).join(" "));
		try {
			await authStatus({ json: true });
		} finally {
			console.log = priorLog;
		}
		const rendered = output.join("\n");
		expect(JSON.parse(rendered)).toMatchObject({ apiUrl: "<invalid>" });
		expect(rendered).not.toContain("operator-password");
	});
});
