import { createMiddleware } from "@tanstack/react-start";
import { dashboardOriginsFromEnv } from "@/lib/request-origin-guard";

/**
 * Duplicate Clerk cookie guard for the dashboard server (cookie tossing).
 *
 * A tenant page on a sibling host can write `Domain=<registrable domain>`
 * cookies with JavaScript, and the edge cannot strip `document.cookie` writes.
 * A parent-domain cookie named like one of Clerk's is then sent to the
 * dashboard next to Clerk's own host-only one. Clerk's backend parses the
 * Cookie header with `cookie.parse`, which keeps the FIRST of two equal names,
 * and a browser sends a longer-path or older cookie first, so a tenant can
 * order its planted copy first and decide whose session the server renders.
 *
 * clerk-js sets `__session` host-only and `__client_uat` on the registrable
 * domain, with fixed names (no `__Host-` prefix is offered). The server
 * therefore enforces host-only itself: a request that carries `__session`,
 * `__session_<suffix>` or `clerk_active_context` more than once is never
 * rendered or dispatched. It gets the parent-domain copies expired and a
 * retry (GET page) or a 409, then a 400 if duplicates survive one scrub.
 *
 * `__client_uat` is a hint Clerk re-checks with its Frontend API and clerk-js
 * de-duplicates it itself, so a duplicate is not refused; its stray copies are
 * expired on the response, never the parent-domain copy at `/` that Clerk owns.
 *
 * No cookie value is ever read into a string this module returns or logs.
 */

export const COOKIE_GUARD_HEADER = "x-iforge-cookie-guard";
export const SCRUB_MARKER = "iforge_cookie_scrub";

const MAX_PATH_SEGMENTS = 12;
const SAFE_NAME = /^[A-Za-z0-9_-]+$/;

// Clerk's suffix is the start of a base64url digest, so `-` and `_` are part of its alphabet.
const HOST_ONLY_NAME = /^(?:__session(?:_[A-Za-z0-9_-]+)?|clerk_active_context)$/;
const CLIENT_UAT_NAME = /^__client_uat(?:_[A-Za-z0-9_-]+)?$/;

export type DuplicatedClerkCookies = {
	/** Duplicated host-only Clerk names: refused. */
	hostOnly: string[];
	/** Duplicated `__client_uat` names: scrubbed, not refused. */
	clientUat: string[];
};

/** The cookie names in a raw Cookie header, one entry per occurrence. */
function cookieNames(cookieHeader: string | null | undefined): string[] {
	if (!cookieHeader) return [];
	const names: string[] = [];
	for (const segment of cookieHeader.split(";")) {
		const eq = segment.indexOf("=");
		const name = (eq === -1 ? segment : segment.slice(0, eq)).trim();
		if (name) names.push(name);
	}
	return names;
}

/**
 * Clerk cookie names that occur more than once in a raw Cookie header. The
 * header is counted as sent, never through a parser that de-duplicates.
 */
export function duplicatedClerkCookies(
	cookieHeader: string | null | undefined,
): DuplicatedClerkCookies {
	const counts = new Map<string, number>();
	for (const name of cookieNames(cookieHeader)) counts.set(name, (counts.get(name) ?? 0) + 1);
	const hostOnly: string[] = [];
	const clientUat: string[] = [];
	for (const [name, count] of counts) {
		if (count < 2) continue;
		if (HOST_ONLY_NAME.test(name)) hostOnly.push(name);
		else if (CLIENT_UAT_NAME.test(name)) clientUat.push(name);
	}
	return { hostOnly, clientUat };
}

/** True when the one-scrub-per-minute loop marker is present. */
export function hasScrubMarker(cookieHeader: string | null | undefined): boolean {
	return cookieNames(cookieHeader).includes(SCRUB_MARKER);
}

/**
 * Every ancestor domain a tenant page could scope a cookie to, for each host
 * the dashboard is served from: from one label below the host down to the last
 * two labels. `localhost` has none. The hosts come from the allowlist, or the
 * request host when it is empty.
 */
export function parentDomains(allowlist: readonly string[], requestUrl: string): string[] {
	const hosts: string[] = [];
	if (allowlist.length > 0) {
		for (const origin of allowlist) {
			try {
				hosts.push(new URL(origin).hostname);
			} catch {
				// An unparsable entry cannot name a host.
			}
		}
	} else {
		try {
			hosts.push(new URL(requestUrl).hostname);
		} catch {
			// No usable host: nothing to scrub.
		}
	}
	const domains = new Set<string>();
	for (const host of hosts) {
		// An IP literal has no parent domain.
		if (/^[\d.]+$/.test(host) || host.includes(":")) continue;
		const labels = host.split(".");
		for (let start = 1; start <= labels.length - 2; start++) {
			domains.add(labels.slice(start).join("."));
		}
	}
	return [...domains];
}

/**
 * Every cookie path that path-matches `pathname` (RFC 6265 section 5.1.4): `/`
 * and each prefix, with and without its trailing slash. The slash form of the
 * last segment only matches when the request path itself ends in a slash.
 */
export function matchingCookiePaths(pathname: string): string[] {
	const segments = pathname.split("/").filter(Boolean).slice(0, MAX_PATH_SEGMENTS);
	const paths = ["/"];
	let prefix = "";
	for (const [index, segment] of segments.entries()) {
		prefix += `/${segment}`;
		const isLast = index === segments.length - 1;
		paths.push(prefix);
		if (!isLast || pathname.endsWith("/")) paths.push(`${prefix}/`);
	}
	return paths;
}

function deletion(name: string, domain: string | null, path: string, partitioned: boolean) {
	return [
		`${name}=`,
		...(domain ? [`Domain=${domain}`] : []),
		`Path=${path}`,
		"Max-Age=0",
		"Secure",
		"SameSite=Lax",
		...(partitioned ? ["Partitioned"] : []),
	].join("; ");
}

/** `Set-Cookie` lines that expire the parent-domain copies of host-only names. */
export function hostOnlyScrubLines(
	names: readonly string[],
	domains: readonly string[],
	pathname: string,
): string[] {
	const lines: string[] = [];
	const paths = matchingCookiePaths(pathname);
	for (const name of names) {
		if (!SAFE_NAME.test(name)) continue;
		for (const domain of domains) {
			for (const path of paths) {
				lines.push(deletion(name, domain, path, false), deletion(name, domain, path, true));
			}
		}
	}
	return lines;
}

/**
 * `Set-Cookie` lines for a duplicated `__client_uat`: its host-only copies at
 * every matching path, and its parent-domain copies at every matching path
 * except `/`, which is where clerk-js sets the copy it owns.
 */
export function clientUatScrubLines(
	names: readonly string[],
	domains: readonly string[],
	pathname: string,
): string[] {
	const lines: string[] = [];
	const paths = matchingCookiePaths(pathname);
	for (const name of names) {
		if (!SAFE_NAME.test(name)) continue;
		for (const path of paths) {
			lines.push(deletion(name, null, path, false));
			if (path === "/") continue;
			for (const domain of domains) {
				lines.push(deletion(name, domain, path, false), deletion(name, domain, path, true));
			}
		}
	}
	return lines;
}

const MARKER_LINE = `${SCRUB_MARKER}=1; Path=/; Max-Age=60; Secure; HttpOnly; SameSite=Lax`;

const REFUSAL_BODY =
	"Your browser holds conflicting sign-in cookies for this site. Clear this site's cookies and sign in again.\n";

function withCookies(headers: Headers, lines: readonly string[]) {
	for (const line of lines) headers.append("set-cookie", line);
}

function guardHeaders(lines: readonly string[], state: "scrubbed" | "refused") {
	const headers = new Headers({
		[COOKIE_GUARD_HEADER]: state,
		"cache-control": "no-store",
		"content-type": "text/plain; charset=utf-8",
	});
	withCookies(headers, lines);
	return headers;
}

export const clerkCookieGuard = createMiddleware().server(async ({ request, next }) => {
	const cookieHeader = request.headers.get("cookie");
	// Fast path: no Cookie header, nothing to inspect.
	if (!cookieHeader) return next();

	const { hostOnly, clientUat } = duplicatedClerkCookies(cookieHeader);
	if (hostOnly.length === 0 && clientUat.length === 0) return next();

	const url = new URL(request.url);
	const domains = parentDomains(dashboardOriginsFromEnv(), request.url);

	if (hostOnly.length > 0) {
		if (hasScrubMarker(cookieHeader)) {
			// The duplicates survived one scrub: stop with instructions, never loop.
			return new Response(REFUSAL_BODY, {
				status: 400,
				headers: guardHeaders([], "refused"),
			});
		}
		const lines = [...hostOnlyScrubLines(hostOnly, domains, url.pathname), MARKER_LINE];
		const isPageRead = request.method === "GET" || request.method === "HEAD";
		if (isPageRead) {
			const headers = guardHeaders(lines, "scrubbed");
			headers.set("location", `${url.pathname}${url.search}`);
			headers.delete("content-type");
			return new Response(null, { status: 307, headers });
		}
		return new Response(REFUSAL_BODY, { status: 409, headers: guardHeaders(lines, "scrubbed") });
	}

	// Only `__client_uat` is duplicated: serve the request, expire the strays.
	const result = await next();
	const response = (result as { response?: Response }).response;
	if (response instanceof Response) {
		withCookies(response.headers, clientUatScrubLines(clientUat, domains, url.pathname));
		response.headers.set(COOKIE_GUARD_HEADER, "scrubbed");
	}
	return result;
});
