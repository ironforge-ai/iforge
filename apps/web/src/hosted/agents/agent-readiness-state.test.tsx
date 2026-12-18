import { expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";

const load = () => import("@/hosted/agents/agent-readiness-state");

function render(children: ReactNode) {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>{children}</RouterContextProvider>,
	);
}

test("agentReadinessState maps the deployment and the poll budget to a gate state", async () => {
	const m = await load();
	expect(m.agentReadinessState({ deployment: null, budgetSpent: false })).toBe("not_found");
	expect(m.agentReadinessState({ deployment: null, budgetSpent: true })).toBe("not_found");
	for (const status of ["running", "starting", "creating"] as const) {
		const deployment = hostedDeploymentFixture({ status });
		expect(m.agentReadinessState({ deployment, budgetSpent: false })).toBe("registering");
		expect(m.agentReadinessState({ deployment, budgetSpent: true })).toBe("timed_out");
	}
	for (const status of ["stopped", "failed"] as const) {
		const deployment = hostedDeploymentFixture({ status });
		expect(m.agentReadinessState({ deployment, budgetSpent: false })).toBe("not_running");
		expect(m.agentReadinessState({ deployment, budgetSpent: true })).toBe("not_running");
	}
});

test("agentSectionLabelFromPath names the page the gate protects", async () => {
	const m = await load();
	expect(m.agentSectionLabelFromPath("/agents/a1/vaults/x")).toBe("Vaults");
	expect(m.agentSectionLabelFromPath("/agents/a1/memories")).toBe("Memories");
	expect(m.agentSectionLabelFromPath("/agents/a1/skills")).toBe("Skills");
	expect(m.agentSectionLabelFromPath("/agents/a1/sessions/s9")).toBe("Sessions");
	expect(m.agentSectionLabelFromPath("/agents/a1/project-access")).toBe("Project access");
	expect(m.agentSectionLabelFromPath("/agents/a1/connectors/gmail")).toBe("Connectors");
	expect(m.agentSectionLabelFromPath("/agents/a1/anything-else")).toBe("This page");
	expect(m.agentSectionLabelFromPath("/agents/a1")).toBe("This page");
});

test("registering renders G1 in a polite status region with a static icon and Check now", async () => {
	const m = await load();
	const { AgentReadinessEmptyState } = m;
	const markup = render(
		<AgentReadinessEmptyState
			state="registering"
			section="Vaults"
			isChecking={false}
			onCheck={() => {}}
			agentHref="/agents/a1"
		/>,
	);
	expect(markup).toContain("Setting up this agent");
	expect(markup).toContain(
		"Usually under a minute. This page checks automatically and opens when setup finishes.",
	);
	expect(markup).toContain("Check now");
	expect(markup).toContain('role="status"');
	expect(markup).toContain('aria-live="polite"');
	expect(markup).not.toContain("animate-spin");
	expect(markup).not.toContain("!");
});

test("timed out renders G2 as an alert with Check again", async () => {
	const m = await load();
	const { AgentReadinessEmptyState } = m;
	const markup = render(
		<AgentReadinessEmptyState
			state="timed_out"
			section="Vaults"
			isChecking={false}
			onCheck={() => {}}
			agentHref="/agents/a1"
		/>,
	);
	expect(markup).toContain("This agent is taking longer than expected to set up");
	expect(markup).toContain(
		"Setup hasn&#x27;t finished after several minutes. Check again, or contact support if it keeps happening.",
	);
	expect(markup).toContain("Check again");
	expect(markup).toContain('role="alert"');
});

test("not running renders G3 with the section name, Open agent and Check again", async () => {
	const m = await load();
	const { AgentReadinessEmptyState } = m;
	const markup = render(
		<AgentReadinessEmptyState
			state="not_running"
			section="Vaults"
			isChecking={false}
			onCheck={() => {}}
			agentHref="/agents/a1"
		/>,
	);
	expect(markup).toContain("This agent isn&#x27;t running");
	expect(markup).toContain("Vaults opens once it is running and set up.");
	expect(markup).toContain("Open agent");
	expect(markup).toContain("Check again");
	expect(markup).toContain('href="/agents/a1"');
	expect(markup).toContain('role="alert"');
});

test("a running check disables the control and shows Checking with a spinner", async () => {
	const m = await load();
	const { AgentReadinessEmptyState } = m;
	const markup = render(
		<AgentReadinessEmptyState
			state="registering"
			section="Vaults"
			isChecking
			onCheck={() => {}}
			agentHref="/agents/a1"
		/>,
	);
	expect(markup).toContain("Checking…");
	expect(markup).toContain("animate-spin");
	expect(markup).toContain("disabled");
});

test("copy is the UI-SPEC wording", async () => {
	const m = await load();
	expect(m.agentReadinessCopy.registering.title).toBe("Setting up this agent");
	expect(m.agentReadinessCopy.checkNow).toBe("Check now");
	expect(m.agentReadinessCopy.checkAgain).toBe("Check again");
	expect(m.agentReadinessCopy.checking).toBe("Checking…");
	expect(m.agentReadinessCopy.openAgent).toBe("Open agent");
});
