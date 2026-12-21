"use client";

import {
	HOSTED_SYNC_BANNER_COPY,
	type HostedSyncTileInput,
	hostedSyncBannerLines,
} from "@iforge/shared/view";
import { Link } from "@tanstack/react-router";
import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusDot } from "@/components/ui/status-badge";
import { useHostedAgentTiles } from "@/hosted/use-hosted-agent-tiles";
import { useOpenApi } from "@/lib/api";

type AgentsStatus = "pending" | "error" | "success";

export const HOSTED_SYNC_REFRESH_MS = 60_000;

// The heartbeat is 60 s and the stale window 150 s, so a one-minute refetch
// shows "not running" within about 3.5 minutes of a crash. Background tabs are
// excluded so a hidden tab never polls.
export const HOSTED_SYNC_AGENTS_QUERY_OPTIONS = {
	refetchInterval: HOSTED_SYNC_REFRESH_MS,
	refetchIntervalInBackground: false,
} as const;

type VisibilityDocument = {
	visibilityState: string;
	addEventListener: (type: "visibilitychange", listener: () => void) => void;
	removeEventListener: (type: "visibilitychange", listener: () => void) => void;
};

/**
 * Calls `onTick` every minute while the tab is visible, and once when it
 * becomes visible again. Returns the cleanup.
 */
export function startVisibleMinuteClock({
	onTick,
	doc = document,
	intervalMs = HOSTED_SYNC_REFRESH_MS,
	setIntervalFn = setInterval,
	clearIntervalFn = clearInterval,
}: {
	onTick: () => void;
	doc?: VisibilityDocument;
	intervalMs?: number;
	setIntervalFn?: typeof setInterval;
	clearIntervalFn?: typeof clearInterval;
}): () => void {
	const tickIfVisible = () => {
		if (doc.visibilityState === "visible") onTick();
	};
	const id = setIntervalFn(tickIfVisible, intervalMs);
	doc.addEventListener("visibilitychange", tickIfVisible);
	return () => {
		clearIntervalFn(id);
		doc.removeEventListener("visibilitychange", tickIfVisible);
	};
}

function useVisibleMinuteClock(): Date {
	const [now, setNow] = useState(() => new Date());
	useEffect(() => startVisibleMinuteClock({ onTick: () => setNow(new Date()) }), []);
	return now;
}

// Module-level so useHostedAgentTiles' memo on the cloudEnvs reference holds.
const NO_AGENTS: never[] = [];

/**
 * Presentation of the hosted sync state (D-04). Renders nothing until the
 * agents query has settled successfully: a pending or failed query must never
 * produce a never-synced line, and the page owns its own skeletons and error
 * panel.
 */
export function HostedSyncStateBannerView({
	agentsStatus,
	tiles,
	listEmpty,
	now,
}: {
	agentsStatus: AgentsStatus;
	tiles: readonly HostedSyncTileInput[];
	listEmpty: boolean;
	now: Date;
}) {
	if (agentsStatus !== "success") return null;
	const { rows, hiddenCount } = hostedSyncBannerLines(tiles, { listEmpty, now });
	if (rows.length === 0) return null;

	const errored = rows.some((row) => row.kind === "errored");
	const paused = !errored && rows.some((row) => row.kind === "paused");
	const variant = errored ? "destructive" : paused ? "warning" : "default";
	const Icon = errored ? CircleAlert : paused ? TriangleAlert : Info;

	return (
		<Alert variant={variant} role={errored || paused ? "alert" : "status"}>
			<Icon aria-hidden />
			<AlertTitle>{HOSTED_SYNC_BANNER_COPY.title}</AlertTitle>
			<AlertDescription>
				<ul className="mt-1 flex flex-col gap-2">
					{rows.map((row) => (
						<li key={row.key} className="flex items-start gap-2">
							<StatusDot status={row.tone} className="mt-2" />
							<div className="min-w-0">
								{row.agentId ? (
									<Link
										to="/agents/$id"
										params={{ id: row.agentId }}
										title={row.name}
										className="min-w-0 truncate rounded-sm font-semibold underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
									>
										{row.name}
									</Link>
								) : (
									<span className="min-w-0 truncate font-semibold" title={row.name}>
										{row.name}
									</span>
								)}
								: {row.text}
							</div>
						</li>
					))}
				</ul>
				{hiddenCount > 0 ? (
					<p className="mt-2 text-xs text-muted-foreground">
						{HOSTED_SYNC_BANNER_COPY.overflow(hiddenCount)}
					</p>
				) : null}
			</AlertDescription>
		</Alert>
	);
}

/** Data wrapper: one /v1/agents observer joined to the hosted tiles. */
export function HostedSyncStateBanner({ listEmpty }: { listEmpty: boolean }) {
	const $api = useOpenApi();
	const agents = $api.useQuery("get", "/v1/agents", {}, HOSTED_SYNC_AGENTS_QUERY_OPTIONS);
	const now = useVisibleMinuteClock();
	const { tiles } = useHostedAgentTiles({ cloudEnvs: agents.data ?? NO_AGENTS });
	return (
		<HostedSyncStateBannerView
			agentsStatus={agents.status}
			tiles={tiles}
			listEmpty={listEmpty}
			now={now}
		/>
	);
}
