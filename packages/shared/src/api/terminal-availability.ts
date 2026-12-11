import type { Deployment } from "./deploy";

// Post-ready runtime failures keep the running substrate so the owner can repair it.
const POST_READY_RUNTIME_FAILURE_CODES = new Set([
	"runtime_unreachable",
	"runtime_configuration_failed",
	"storage_full",
]);

/** Public readiness evidence authorizes a launch attempt, not an authenticated browser session. */
export function deploymentTerminalIsAvailable(
	deployment: Deployment,
	{ terminalWithheld = false }: { terminalWithheld?: boolean } = {},
): boolean {
	// iforge: a build can withhold the terminal (VITE_IFORGE_TERMINAL_WITHHELD); the web
	// wrapper passes that flag, so shared stays free of build-time environment reads.
	if (terminalWithheld) return false;
	const { metadata, spec, status } = deployment.resource;
	if (spec.desired_lifecycle !== "running" || !status || status.deleted_at) return false;
	if (status.summary_state === "running") return true;
	const generation = metadata.generation;
	return Boolean(
		status.summary_state === "failed" &&
			generation >= 1 &&
			status.observedGeneration === generation &&
			status.driver_acknowledged_generation === generation &&
			status.driver_applied_generation === generation &&
			status.observed_at &&
			deployment.compute_slot_occupancy?.backing_infra === "present" &&
			status.failure &&
			POST_READY_RUNTIME_FAILURE_CODES.has(status.failure.code) &&
			status.failure.phase === "reconcile" &&
			status.failure.observedGeneration === generation,
	);
}
