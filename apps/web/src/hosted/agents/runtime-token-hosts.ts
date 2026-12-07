import { env, isProductionRuntime } from "@/lib/env";

/**
 * The runtime host label format. It mirrors the compute side's host label
 * (`hdep-<id>`), the only name a runtime host is given.
 */
export const RUNTIME_HOST_LABEL = /^hdep-[a-z0-9]{1,58}$/;

/**
 * The OpenClaw browser-session and Files bootstrap endpoints are named by the
 * deployment record and receive the user's session token. Only an `https`
 * `hdep-<label>` host exactly one label below a configured runtime suffix may
 * receive it, so a wrong or tampered record cannot send the token to an
 * arbitrary host. Runtime hosts may share a DNS zone with control-plane names,
 * so the suffix alone no longer identifies a runtime host; the label rule keeps
 * the grant off every other name in that zone.
 */
export function parseRuntimeHostSuffixes(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((suffix) =>
			suffix
				.trim()
				.toLowerCase()
				.replace(/^\.+|\.+$/g, ""),
		)
		.filter((suffix) => suffix.length > 0);
}

export function isTrustedRuntimeTokenUrl(
	value: string,
	suffixes: readonly string[],
	allowUnconfigured: boolean,
): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
		return false;
	}
	if (suffixes.length === 0) return allowUnconfigured;
	const host = url.hostname.toLowerCase();
	return suffixes.some((suffix) => {
		const tail = `.${suffix}`;
		return host.endsWith(tail) && RUNTIME_HOST_LABEL.test(host.slice(0, -tail.length));
	});
}

export function assertRuntimeTokenUrl(value: string): void {
	const suffixes = parseRuntimeHostSuffixes(env.VITE_IFORGE_RUNTIME_HOST_SUFFIXES);
	if (!isTrustedRuntimeTokenUrl(value, suffixes, !isProductionRuntime())) {
		throw new Error("Runtime host is not trusted for this session.");
	}
}
