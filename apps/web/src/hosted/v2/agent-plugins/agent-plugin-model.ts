import {
	type AgentPluginActionState,
	type AgentPluginCatalogEntry,
	type AgentPluginDesiredState,
	type AgentPluginInventoryItem,
	type AgentPluginOverviewState,
	agentPluginActionState as sharedAgentPluginActionState,
	agentPluginInstallability as sharedAgentPluginInstallability,
	agentPluginOverviewState as sharedAgentPluginOverviewState,
	agentPluginStatusPresentation as sharedAgentPluginStatusPresentation,
} from "@iforge/shared/api";
import { pluginRuntimeUnsupported } from "@iforge/shared/view";

export {
	type AgentPluginActionState,
	type AgentPluginCatalogEntry,
	type AgentPluginDesiredState,
	type AgentPluginGroup,
	type AgentPluginInstallability,
	type AgentPluginInventoryItem,
	type AgentPluginOverviewState,
	type AgentPluginPrimaryAction,
	agentPluginComponentSummary,
	agentPluginMatches,
	assignAgentPluginGroups,
	buildAgentPluginInventory,
	pluginDisplayName,
	pluginHasUpdate,
	pluginVersion,
} from "@iforge/shared/api";

// Every consumer of this module is a hosted Cloud Agent surface (06.5.7 D-23): Cloud Agents have
// no plugin manifest consumer yet, so these wrappers bind `{ cloudAgent: true }` and a saved
// plugin reads "Saved, not applied" instead of progress that cannot happen.
const CLOUD_AGENT = {
	cloudAgent: true,
	runtimeUnsupportedReason: pluginRuntimeUnsupported,
} as const;

export function agentPluginInstallability(
	entry: AgentPluginCatalogEntry,
	runtime: Parameters<typeof sharedAgentPluginInstallability>[1],
) {
	return sharedAgentPluginInstallability(entry, runtime, CLOUD_AGENT);
}

export function agentPluginStatusPresentation(
	desired: AgentPluginDesiredState,
	now: Date = new Date(),
) {
	return sharedAgentPluginStatusPresentation(desired, now, CLOUD_AGENT);
}

export function agentPluginActionState(
	item: AgentPluginInventoryItem,
	runtime: Parameters<typeof sharedAgentPluginActionState>[1],
	now: Date = new Date(),
): AgentPluginActionState {
	return sharedAgentPluginActionState(item, runtime, now, CLOUD_AGENT);
}

export function agentPluginOverviewState(
	input: Parameters<typeof sharedAgentPluginOverviewState>[0],
): AgentPluginOverviewState {
	return sharedAgentPluginOverviewState(input, CLOUD_AGENT);
}
