"use client";

import { pluginStateCopy } from "@iforge/shared/view";
import { Info, RefreshCw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { AgentReadinessEmptyState } from "@/hosted/agents/agent-readiness-state";
import { ApiError, apiErrorCode, parseApiDetail } from "@/lib/api-errors";

/** Backend 409 codes on PUT /v1/agents/{id}/agent-plugins/{name} (plugin_catalog.py). */
const RUNTIME_REQUIRED_CODE = "hosted_v2_runtime_required";
const RUNTIME_UNSUPPORTED_CODE = "plugin_runtime_not_supported";

function conflictCode(error: unknown): string | null {
	if (!(error instanceof ApiError) || error.status !== 409) return null;
	return error.code ?? apiErrorCode(parseApiDetail(error.detail));
}

/** P4: the agent's runtime has not registered with iforge yet. */
export function isPluginRuntimeRequiredError(error: unknown): boolean {
	return conflictCode(error) === RUNTIME_REQUIRED_CODE;
}

/** P5: the plugin does not support this agent's runtime. */
export function isPluginRuntimeUnsupportedError(error: unknown): boolean {
	return conflictCode(error) === RUNTIME_UNSUPPORTED_CODE;
}

/**
 * P3: standing notice on every hosted Cloud Agent plugins page. Not dismissible: it stays true
 * until plugin support reaches Cloud Agents (06.5.7 D-23).
 */
export function CloudAgentPluginsNotice() {
	return (
		<Alert data-hosted="true" data-cloud-agent-plugins-notice>
			<Info />
			<AlertTitle>{pluginStateCopy.cloudNotice.title}</AlertTitle>
			<AlertDescription>{pluginStateCopy.cloudNotice.body}</AlertDescription>
		</Alert>
	);
}

/** P4: inline, non-destructive; fixed copy, never the backend detail. */
export function PluginNotReadyAlert({
	onRetry,
	isRetrying,
}: {
	onRetry: () => void;
	isRetrying: boolean;
}) {
	return (
		<Alert role="alert" data-hosted="true" data-plugin-not-ready>
			<AlertTitle>{pluginStateCopy.notReady.title}</AlertTitle>
			<AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<span>{pluginStateCopy.notReady.body}</span>
				<Button type="button" variant="outline" size="sm" disabled={isRetrying} onClick={onRetry}>
					{isRetrying ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
					{pluginStateCopy.notReady.action}
				</Button>
			</AlertDescription>
		</Alert>
	);
}

/**
 * P2: the installed read answered 404 on a registering agent. Same component as the gate
 * (G1/G2/G3 with section "Plugins"), shown in place of the installed group only.
 */
export function InstalledPluginsReadiness({
	state,
	agentHref,
	isChecking,
	onCheck,
}: {
	state: "registering" | "timed_out" | "not_running";
	agentHref: string;
	isChecking: boolean;
	onCheck: () => void;
}) {
	return (
		<AgentReadinessEmptyState
			state={state}
			section="Plugins"
			isChecking={isChecking}
			onCheck={onCheck}
			agentHref={agentHref}
		/>
	);
}
