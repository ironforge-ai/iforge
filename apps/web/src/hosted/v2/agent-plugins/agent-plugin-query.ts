import { type AgentPluginDesiredState, agentPluginRefetchInterval } from "@iforge/shared/api";
import { readinessPollDelay } from "@/hosted/hosted-agent-resolution";
import type { OpenApiClient } from "@/lib/api";
import { isApiNotFoundError } from "@/lib/api-errors";
import { eventStreamFallbackInterval } from "@/lib/event-stream-refresh";

export const AGENT_PLUGIN_DESIRED_QUERY_KEY = [
	"get",
	"/v1/agents/{agent_id}/agent-plugins",
] as const;

/**
 * Refetch cadence for the installed-plugins read on a Cloud Agent.
 *
 * - A 404 means the agent row is not registered yet (06.5.7 D-18/D-19): poll on the shared
 *   readiness ladder, counted from `missingBudgetBase` (the failure count at the last manual
 *   check), and stop once the shared cap is spent.
 * - Otherwise a saved plugin stays not_observed (06.5.7 D-23: Cloud Agents have no plugin
 *   manifest consumer yet), so there is nothing to poll for.
 */
export function agentPluginDesiredRefetchInterval(
	state: {
		error: unknown;
		data?: { plugins?: readonly AgentPluginDesiredState[] } | undefined;
		fetchFailureCount: number;
	},
	missingBudgetBase: number,
	eventStreamActive: boolean,
	now: Date = new Date(),
): number | false {
	const interval = isApiNotFoundError(state.error)
		? readinessPollDelay(state.fetchFailureCount - missingBudgetBase)
		: agentPluginRefetchInterval(state.data?.plugins, now, { cloudAgent: true });
	return eventStreamFallbackInterval(interval, eventStreamActive);
}

export function agentPluginDesiredStateQueryOptions(
	api: OpenApiClient,
	agentId: string,
	eventStreamActive = false,
	missingBudgetBase = 0,
) {
	return api.queryOptions(
		"get",
		"/v1/agents/{agent_id}/agent-plugins",
		{ params: { path: { agent_id: agentId } } },
		{
			refetchInterval: (query) =>
				agentPluginDesiredRefetchInterval(
					{
						error: query.state.error,
						data: query.state.data,
						fetchFailureCount: query.state.fetchFailureCount,
					},
					missingBudgetBase,
					eventStreamActive,
				),
			refetchIntervalInBackground: false,
		},
	);
}
