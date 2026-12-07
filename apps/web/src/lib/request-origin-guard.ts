import type { createCsrfMiddleware } from "@tanstack/react-start";

/**
 * Origin guard for the dashboard server (same-site request forgery).
 *
 * Pages a tenant controls can be same-site with the dashboard, so `SameSite`
 * cookies no longer stop a forged request from such a page. The cookie
 * authenticated surface is this server alone: its server functions, its
 * server routes and server rendering sit behind the session cookie. The cloud
 * and billing APIs read `Authorization: Bearer` and no cookie, so they are not
 * reachable by a forged cookie request.
 *
 * Every request that is not a safe method (GET, HEAD, OPTIONS) and every
 * server-function call must carry an `Origin` that is exactly one allowlist
 * entry, and `Sec-Fetch-Site`, when the browser sends it, must be
 * `same-origin`. The allowlist holds exact origins only: no suffix, wildcard
 * or registrable-domain match, so no tenant host can ever match. A navigation
 * is a safe method and stays outside the guard.
 */

export const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export const ORIGIN_GUARD_HEADER = "x-iforge-origin-guard";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * Parse a comma-separated list of exact origins. An entry is kept only when it
 * is already in canonical origin form (no path, no trailing slash, no wildcard)
 * and is https, or http on loopback. Anything else is dropped, never widening
 * the list.
 */
export function parseDashboardOrigins(raw: string | undefined): string[] {
	if (!raw) return [];
	const kept: string[] = [];
	const entries = raw.split(",");
	for (const [index, untrimmed] of entries.entries()) {
		const entry = untrimmed.trim();
		if (!entry) continue;
		if (!isExactOrigin(entry)) {
			console.error(`IFORGE_DASHBOARD_ORIGINS entry ${index + 1} is not an exact origin; dropped`);
			continue;
		}
		kept.push(entry);
	}
	return kept;
}

function isExactOrigin(entry: string): boolean {
	let url: URL;
	try {
		url = new URL(entry);
	} catch {
		return false;
	}
	if (url.origin !== entry) return false;
	// The URL parser accepts `*` in a host, so a wildcard is refused here.
	if (url.hostname.includes("*")) return false;
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

let cachedFromEnv: string[] | undefined;

/** Server-only: the allowlist from `IFORGE_DASHBOARD_ORIGINS`, parsed once. */
export function dashboardOriginsFromEnv(): string[] {
	if (cachedFromEnv) return cachedFromEnv;
	const raw = typeof process === "undefined" ? undefined : process.env.IFORGE_DASHBOARD_ORIGINS;
	cachedFromEnv = parseDashboardOrigins(raw);
	return cachedFromEnv;
}

type CsrfMiddlewareOptions = NonNullable<Parameters<typeof createCsrfMiddleware>[0]>;

type Allowlist = readonly string[] | (() => readonly string[]);

export function originGuardOptions(allowlist: Allowlist): CsrfMiddlewareOptions {
	const entries = () => (typeof allowlist === "function" ? allowlist() : allowlist);
	// With no allowlist (local development, self-hosting) the request's own origin
	// is the only allowed one, exact, so a tenant origin is still refused.
	const isAllowed = (origin: string, requestUrl: string): boolean => {
		const list = entries();
		if (list.length === 0) return origin === new URL(requestUrl).origin;
		return list.includes(origin);
	};

	return {
		filter: (ctx) => ctx.handlerType === "serverFn" || !SAFE_METHODS.has(ctx.request.method),
		secFetchSite: (value, ctx) => {
			if (value !== "same-origin") return false;
			const origin = ctx.request.headers.get("Origin");
			return origin === null || isAllowed(origin, ctx.request.url);
		},
		origin: (value, ctx) => isAllowed(value, ctx.request.url),
		failureResponse: () =>
			new Response("cross-origin request refused", {
				status: 403,
				headers: {
					[ORIGIN_GUARD_HEADER]: "refused",
					"cache-control": "no-store",
					"content-type": "text/plain; charset=utf-8",
				},
			}),
	};
}
