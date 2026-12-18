"use client";

import { agentSectionHref } from "@iforge/shared/view";
import { Link, useLocation } from "@tanstack/react-router";
import { Clock, PowerOff } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useAgentDeployment } from "@/hosted/agents/deployment-hooks";
import type { HostedDeployment } from "@/hosted/billing/contracts";
import {
	type DeploymentStatus,
	deploymentStatusFromResource,
	isRunningStatus,
	isTransitionalStatus,
} from "@/hosted/deployment-status";
import { missingProjectionBudgetSpent, readinessPollDelay } from "@/hosted/hosted-agent-resolution";

/** 06.5.7 UI-SPEC gate states G1 to G3, verbatim. G4 and G5 stay with the OSS gate. */
export const agentReadinessCopy = {
	registering: {
		title: "Setting up this agent",
		body: "Usually under a minute. This page checks automatically and opens when setup finishes.",
	},
	timed_out: {
		title: "This agent is taking longer than expected to set up",
		body: "Setup hasn't finished after several minutes. Check again, or contact support if it keeps happening.",
	},
	not_running: {
		title: "This agent isn't running",
		body: (section: string) =>
			`Start the agent, then check again. ${section} opens once it is running and set up.`,
	},
	checkNow: "Check now",
	checkAgain: "Check again",
	checking: "Checking…",
	openAgent: "Open agent",
} as const;

export type AgentReadinessState = "registering" | "timed_out" | "not_running" | "not_found";

type ShownReadinessState = Exclude<AgentReadinessState, "not_found">;

function isLiveStatus(status: DeploymentStatus): boolean {
	return isRunningStatus(status) || isTransitionalStatus(status);
}

/** Decide which gate state a 404 agent read maps to, from the deployment inventory. */
export function agentReadinessState({
	deployment,
	budgetSpent,
}: {
	deployment: HostedDeployment | null;
	budgetSpent: boolean;
}): AgentReadinessState {
	if (!deployment) return "not_found";
	if (!isLiveStatus(deploymentStatusFromResource(deployment.resource.status))) {
		return "not_running";
	}
	return budgetSpent ? "timed_out" : "registering";
}

const SECTION_LABELS: Record<string, string> = {
	vaults: "Vaults",
	memories: "Memories",
	skills: "Skills",
	sessions: "Sessions",
	"project-access": "Project access",
	connectors: "Connectors",
};

/** The page's own label, from `/agents/{id}/{section}/...`. */
export function agentSectionLabelFromPath(pathname: string): string {
	const segment = pathname.split("/").filter(Boolean)[2]?.toLowerCase() ?? "";
	return SECTION_LABELS[segment] ?? "This page";
}

function CheckButton({
	label,
	isChecking,
	onCheck,
}: {
	label: string;
	isChecking: boolean;
	onCheck: () => void;
}) {
	return (
		<Button variant="outline" size="sm" disabled={isChecking} onClick={onCheck}>
			{isChecking ? (
				<>
					<Spinner />
					{agentReadinessCopy.checking}
				</>
			) : (
				label
			)}
		</Button>
	);
}

export function AgentReadinessEmptyState({
	state,
	section,
	isChecking,
	onCheck,
	agentHref,
}: {
	state: ShownReadinessState;
	section: string;
	isChecking: boolean;
	onCheck: () => void;
	agentHref: string;
}) {
	let title: string;
	let body: string;
	let icon = Clock;
	let actions: ReactNode;
	if (state === "registering") {
		({ title, body } = agentReadinessCopy.registering);
		actions = (
			<CheckButton label={agentReadinessCopy.checkNow} isChecking={isChecking} onCheck={onCheck} />
		);
	} else if (state === "timed_out") {
		({ title, body } = agentReadinessCopy.timed_out);
		actions = (
			<CheckButton
				label={agentReadinessCopy.checkAgain}
				isChecking={isChecking}
				onCheck={onCheck}
			/>
		);
	} else {
		title = agentReadinessCopy.not_running.title;
		body = agentReadinessCopy.not_running.body(section);
		icon = PowerOff;
		actions = (
			<div className="flex flex-wrap items-center justify-center gap-2">
				<Button variant="outline" size="sm" render={<Link to={agentHref} />} nativeButton={false}>
					{agentReadinessCopy.openAgent}
				</Button>
				<CheckButton
					label={agentReadinessCopy.checkAgain}
					isChecking={isChecking}
					onCheck={onCheck}
				/>
			</div>
		);
	}

	return (
		<div
			role={state === "registering" ? "status" : "alert"}
			aria-live={state === "registering" ? "polite" : undefined}
		>
			<EmptyState variant="page" icon={icon} title={title} description={body} action={actions} />
		</div>
	);
}

function useForeground(): boolean {
	const [visible, setVisible] = useState(true);
	useEffect(() => {
		const sync = () => setVisible(document.visibilityState !== "hidden");
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => document.removeEventListener("visibilitychange", sync);
	}, []);
	return visible;
}

/**
 * Hosted replacement for the gate's "Agent not found" branch. The agent row is
 * written a few seconds after the deployment exists, so a 404 on a deployment
 * that is running or starting means "still registering", not "missing".
 */
export default function HostedAgentReadinessGate({
	agentId,
	onCheckAgent,
	notFound,
	loading,
}: {
	agentId: string;
	onCheckAgent: () => Promise<unknown>;
	notFound: ReactNode;
	loading: ReactNode;
}) {
	const deployments = useAgentDeployment(agentId);
	const pathname = useLocation({ select: (location) => location.pathname });
	const foreground = useForeground();
	const [polls, setPolls] = useState(0);
	const [isChecking, setIsChecking] = useState(false);
	const checkRef = useRef(onCheckAgent);
	checkRef.current = onCheckAgent;
	const refetchInventory = deployments.refetch;
	const inventoryRef = useRef(refetchInventory);
	inventoryRef.current = refetchInventory;

	const deployment = deployments.deployment;
	const state = agentReadinessState({
		deployment,
		budgetSpent: missingProjectionBudgetSpent(polls + 1),
	});

	const runCheck = useCallback(async () => {
		await Promise.allSettled([checkRef.current(), inventoryRef.current()]);
	}, []);

	useEffect(() => {
		if (state !== "registering" || !foreground) return;
		const delay = readinessPollDelay(polls + 1);
		if (delay === false) return;
		const timer = window.setTimeout(() => {
			setPolls((count) => count + 1);
			void runCheck();
		}, delay);
		return () => window.clearTimeout(timer);
	}, [state, foreground, polls, runCheck]);

	if (deployments.isLoading) return <>{loading}</>;
	if (state === "not_found") return <>{notFound}</>;

	const onCheck = () => {
		setPolls(0);
		setIsChecking(true);
		void runCheck().finally(() => setIsChecking(false));
	};

	return (
		<AgentReadinessEmptyState
			state={state}
			section={agentSectionLabelFromPath(pathname)}
			isChecking={isChecking}
			onCheck={onCheck}
			agentHref={agentSectionHref(agentId)}
		/>
	);
}
