/** Build-time env shape the flag readers accept (Vite's `import.meta.env` satisfies it). */
export type BuildFlagEnv = Record<string, string | undefined>;

/**
 * Whether this build withholds the agent terminal: `VITE_IFORGE_TERMINAL_WITHHELD`
 * is exactly `"true"` (same idiom as `VITE_IFORGE_HOSTED`).
 *
 * Lives outside `@/hosted/` because the navigation model (shared, OSS-reachable)
 * reads it and may not statically import hosted modules.
 */
export function isTerminalWithheld(env: BuildFlagEnv = import.meta.env): boolean {
	return env.VITE_IFORGE_TERMINAL_WITHHELD === "true";
}
