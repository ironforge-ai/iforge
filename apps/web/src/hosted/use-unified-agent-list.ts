"use client";
import { selectUnifiedAgentList } from "@iforge/shared/view";

export { selectUnifiedAgentList, type UnifiedAgentListSelection } from "@iforge/shared/view";

import type { components } from "@iforge/shared/api";
import type { AgentTile } from "@iforge/shared/view";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLegacyEnvIds } from "@/hosted/agents/ownership-sensor";
import { isComputeNotConfiguredError } from "@/hosted/billing/errors"; // iforge (quick-261203-jg4)
import { useHostedAgentTiles } from "@/hosted/use-hosted-agent-tiles";

type Env = components["schemas"]["AgentResponse"];

// iforge (quick-261203-jg4)
/**
 * With compute not configured, no hosted deployment can be listed, so the
 * connected agents are the whole rail. Membership stays unresolved for every
 * other consumer.
 */
export function computeNotConfiguredConnectedTiles({
	cloudEnvs,
	legacyEnvIds,
	showLegacyAgents,
}: {
	cloudEnvs: Env[];
	legacyEnvIds: ReadonlySet<string> | null;
	showLegacyAgents: boolean;
}): AgentTile[] | null {
	if (legacyEnvIds === null) return null;
	return selectUnifiedAgentList({
		cloudEnvs,
		hostedTiles: [],
		claimedEnvIds: new Set(),
		legacyEnvIds,
		hostedInventoryStatus: "resolved",
		showLegacyAgents,
	}).connectedTiles;
}

/**
 * Membership cannot resolve and nothing is still loading: the list has
 * settled on "unavailable" (e.g. `/v2/deployments` answering 503
 * `compute_unavailable` while compute is unset). Consumers render a settled
 * state instead of a skeleton that never ends.
 */
export function unifiedAgentListUnavailable({
	membershipResolved,
	isLoading,
	error,
}: {
	membershipResolved: boolean;
	isLoading: boolean;
	error: unknown;
}): boolean {
	return !membershipResolved && !isLoading && error != null;
}

export function useUnifiedAgentList({
	cloudEnvs,
	showCloudDeployments = true,
	showLegacyAgents = false,
	eventStreamActive = false,
}: {
	cloudEnvs: Env[];
	showCloudDeployments?: boolean;
	showLegacyAgents?: boolean;
	eventStreamActive?: boolean;
}) {
	const hosted = useHostedAgentTiles({
		cloudEnvs,
		includeDeployments: showCloudDeployments,
		eventStreamActive,
	});
	const legacy = useLegacyEnvIds();
	const selection = useMemo(
		() =>
			selectUnifiedAgentList({
				cloudEnvs,
				hostedTiles: hosted.tiles,
				claimedEnvIds: hosted.claimedEnvIds,
				legacyEnvIds: legacy.envIds,
				hostedInventoryStatus: hosted.inventoryStatus,
				showLegacyAgents,
			}),
		[
			cloudEnvs,
			hosted.claimedEnvIds,
			hosted.inventoryStatus,
			hosted.tiles,
			legacy.envIds,
			showLegacyAgents,
		],
	);

	const isLoading = (showCloudDeployments && hosted.isLoading) || legacy.isLoading;
	const error = hosted.error ?? legacy.error;
	const unavailable = unifiedAgentListUnavailable({
		membershipResolved: selection.membershipResolved,
		isLoading,
		error,
	});
	// iforge (quick-261203-jg4): memoized so the sensor effect sees a stable array.
	const computeNotConfigured = unavailable && isComputeNotConfiguredError(hosted.error);
	const computeNotConfiguredTiles = useMemo(
		() =>
			computeNotConfigured
				? computeNotConfiguredConnectedTiles({
						cloudEnvs,
						legacyEnvIds: legacy.envIds,
						showLegacyAgents,
					})
				: null,
		[computeNotConfigured, cloudEnvs, legacy.envIds, showLegacyAgents],
	);
	return {
		...selection,
		hasExistingDeployments: hosted.hasExistingDeployments,
		inventoryStatus: hosted.inventoryStatus,
		isFetching: hosted.isFetching,
		isLoading,
		error,
		unavailable,
		computeNotConfiguredTiles,
		refetch: () =>
			Promise.all([...(showCloudDeployments ? [hosted.refetch()] : []), legacy.refetch()]),
	};
}

export function HostedUnifiedAgentListSensor({
	cloudEnvs,
	showCloudDeployments = true,
	showLegacyAgents = false,
	onChange,
}: {
	cloudEnvs: Env[];
	showCloudDeployments?: boolean;
	showLegacyAgents?: boolean;
	onChange: (
		tiles: AgentTile[] | null,
		membershipResolved: boolean,
		inventoryFetching: boolean,
		inventoryUnavailable: boolean,
		retry: (() => void) | null,
		computeNotConfigured: boolean, // iforge (quick-261203-jg4)
	) => void;
}) {
	const unified = useUnifiedAgentList({
		cloudEnvs,
		showCloudDeployments,
		showLegacyAgents,
	});
	// `refetch` is rebuilt every render; a stable retry keeps the effect quiet.
	const refetchRef = useRef(unified.refetch);
	refetchRef.current = unified.refetch;
	const retry = useCallback(() => {
		void refetchRef.current();
	}, []);

	useEffect(() => {
		onChange(
			unified.computeNotConfiguredTiles ?? unified.tiles, // iforge (quick-261203-jg4)
			unified.membershipResolved,
			unified.isFetching,
			unified.unavailable,
			retry,
			unified.computeNotConfiguredTiles !== null, // iforge (quick-261203-jg4)
		);
	}, [
		onChange,
		retry,
		unified.computeNotConfiguredTiles, // iforge (quick-261203-jg4)
		unified.isFetching,
		unified.membershipResolved,
		unified.tiles,
		unified.unavailable,
	]);
	useEffect(() => () => onChange(null, false, false, false, null, false), [onChange]); // iforge (quick-261203-jg4)

	return null;
}
