// Hosted build flags. `VITE_IFORGE_TERMINAL_WITHHELD` is read by
// `@/lib/terminal-withheld` so shared navigation can use it without importing
// hosted code; it is re-exported here for hosted callers.
import { HOSTED_RUNTIMES, type HostedRuntime, isHostedRuntime } from "@/hosted/runtimes";
import type { BuildFlagEnv } from "@/lib/terminal-withheld";

export { isTerminalWithheld } from "@/lib/terminal-withheld";

/**
 * Runtimes a hosted build offers: the `VITE_IFORGE_HOSTED_RUNTIMES` comma list,
 * trimmed, unknown names ignored, in `HOSTED_RUNTIMES` order. Unset or an empty
 * result offers every runtime.
 */
export function offeredHostedRuntimes(env: BuildFlagEnv = import.meta.env): HostedRuntime[] {
	const listed = new Set(
		(env.VITE_IFORGE_HOSTED_RUNTIMES ?? "")
			.split(",")
			.map((name) => name.trim())
			.filter(isHostedRuntime),
	);
	const offered = HOSTED_RUNTIMES.filter((runtime) => listed.has(runtime));
	return offered.length > 0 ? offered : [...HOSTED_RUNTIMES];
}
