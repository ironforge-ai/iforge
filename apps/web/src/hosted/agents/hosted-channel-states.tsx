"use client";

import {
	channelNotReadyCopy,
	channelReadinessCopy,
	hostedChannelAvailability,
} from "@iforge/shared/view";
import { Link } from "@tanstack/react-router";
import { Link2, RefreshCw } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { agentReadinessCopy } from "@/hosted/agents/agent-readiness-state";
import { ApiError, parseApiDetail } from "@/lib/api-errors";

/**
 * The failure count a manual "Check now" / "Check again" restarts the shared
 * readiness budget from (06.5.7 D-18). Later polls count from here.
 */
export function nextProjectionBudgetBase(failureCount: number): number {
	return failureCount;
}

/**
 * Channels tab while the agent row is missing: C1 (setting up, polling) while
 * the shared poll budget lasts, then C2 (timed out). The tile icon is static;
 * a spinner appears only inside the check button while a check runs.
 */
export function ChannelsReadinessState({
	budgetSpent,
	isChecking,
	onCheck,
}: {
	budgetSpent: boolean;
	isChecking: boolean;
	onCheck: () => void;
}) {
	const copy = budgetSpent ? agentReadinessCopy.timed_out : channelReadinessCopy.registering;
	const label = budgetSpent ? agentReadinessCopy.checkAgain : agentReadinessCopy.checkNow;
	return (
		<div role={budgetSpent ? "alert" : "status"} aria-live={budgetSpent ? undefined : "polite"}>
			<EmptyState
				variant="page"
				icon={Link2}
				title={copy.title}
				description={copy.body}
				action={
					<div className="flex flex-wrap justify-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={isChecking}
							onClick={onCheck}
						>
							{isChecking ? (
								<>
									<Spinner className="size-3.5" />
									{agentReadinessCopy.checking}
								</>
							) : (
								label
							)}
						</Button>
						{budgetSpent ? null : (
							<Button
								render={<Link to="/channels" />}
								nativeButton={false}
								size="sm"
								variant="outline"
							>
								{channelReadinessCopy.chooseWhileWaiting}
							</Button>
						)}
					</div>
				}
			/>
		</div>
	);
}

type ChannelProvider = Parameters<typeof hostedChannelAvailability>[0];
type ChannelRuntime = Parameters<typeof hostedChannelAvailability>[1];
type ChannelRuntimeTable = Parameters<typeof hostedChannelAvailability>[2];

/**
 * Visible explanation for a provider card a Cloud Agent runtime cannot use
 * (06.5.7 D-11, D-22). Text, not a tooltip: the card keeps its grid position
 * and its Link and Pair actions are simply not rendered. Renders nothing for an
 * available provider. `table` defaults to the shared HOSTED_CHANNEL_RUNTIMES.
 */
export function ChannelUnavailableNote({
	provider,
	runtime,
	table,
}: {
	provider: ChannelProvider;
	runtime: ChannelRuntime;
	table?: ChannelRuntimeTable;
}) {
	const availability = hostedChannelAvailability(provider, runtime, table);
	if (availability.available) return null;
	return (
		<div data-channel-unavailable={provider} className="flex min-w-0 flex-col items-start gap-1.5">
			<StatusBadge status="neutral">{availability.badge}</StatusBadge>
			<p className="text-xs text-muted-foreground">{availability.note}</p>
		</div>
	);
}

/** The backend's strict-v2 link refusal (backend/app/services/channels.py). */
const STRICT_V2_AGENT_LINK_DETAIL = "Only Cloud Agents can be linked or paired with channels.";

/**
 * True when a link create was refused because the agent's runtime has not
 * registered a strict-v2 state yet: HTTP 409 with the strict-v2 detail. Any
 * other 409 (such as an existing link) is not this state.
 */
export function isChannelLinkNotReadyError(error: unknown): boolean {
	if (!(error instanceof ApiError) || error.status !== 409) return false;
	return parseApiDetail(error.detail) === STRICT_V2_AGENT_LINK_DETAIL;
}

/** C4: inline, non-destructive; fixed copy, never the backend detail. */
export function ChannelNotReadyAlert({
	onRetry,
	isRetrying,
}: {
	onRetry: () => void;
	isRetrying: boolean;
}) {
	return (
		<Alert role="alert" data-hosted="true" data-channel-not-ready>
			<AlertTitle>{channelNotReadyCopy.title}</AlertTitle>
			<AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<span>{channelNotReadyCopy.body}</span>
				<Button type="button" variant="outline" size="sm" disabled={isRetrying} onClick={onRetry}>
					{isRetrying ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
					{channelNotReadyCopy.action}
				</Button>
			</AlertDescription>
		</Alert>
	);
}
