import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type AgentRailLoadState = typeof import("@/components/app-sidebar").agentRailLoadState;

let getAgentRailLoadState: AgentRailLoadState | null = null;

beforeAll(async () => {
	process.env.VITE_IFORGE_API_URL = "http://localhost:8000";
	process.env.VITE_CLERK_PUBLISHABLE_KEY = "pk_test_dummy";
	const sidebar = await import("@/components/app-sidebar");
	getAgentRailLoadState = sidebar.agentRailLoadState;
});

function agentRailLoadState(args: Parameters<AgentRailLoadState>[0]) {
	if (!getAgentRailLoadState) throw new Error("agentRailLoadState was not loaded");
	return getAgentRailLoadState(args);
}

const COLD = {
	agentsLoaded: false,
	agentCount: 0,
	billingLocked: false,
	inventoryUnavailable: false,
	computeNotConfigured: false,
	connectedAgentsLoaded: false,
};

describe("agent rail load state", () => {
	test("a first load still shows the skeleton", () => {
		expect(agentRailLoadState(COLD)).toBe("loading");
	});

	test("an unavailable hosted inventory settles instead of loading forever", () => {
		// e.g. GET /v2/deployments answering 503 compute_unavailable.
		expect(agentRailLoadState({ ...COLD, inventoryUnavailable: true })).toBe("unavailable");
	});

	test("resolved membership or visible agents are settled", () => {
		expect(agentRailLoadState({ ...COLD, agentsLoaded: true })).toBe("settled");
		expect(agentRailLoadState({ ...COLD, agentCount: 2, inventoryUnavailable: true })).toBe(
			"settled",
		);
	});

	test("a billing-locked shell never reads as loading or unavailable", () => {
		expect(agentRailLoadState({ ...COLD, billingLocked: true })).toBe("settled");
		expect(agentRailLoadState({ ...COLD, billingLocked: true, inventoryUnavailable: true })).toBe(
			"settled",
		);
	});

	test("compute not configured, with /v1/agents loaded and no agents, settles as empty", () => {
		expect(
			agentRailLoadState({
				...COLD,
				inventoryUnavailable: true,
				computeNotConfigured: true,
				connectedAgentsLoaded: true,
			}),
		).toBe("empty");
	});

	test("compute not configured keeps the Retry slot until /v1/agents loads", () => {
		expect(
			agentRailLoadState({ ...COLD, inventoryUnavailable: true, computeNotConfigured: true }),
		).toBe("unavailable");
	});

	test("connected agents list normally when compute is not configured", () => {
		expect(
			agentRailLoadState({
				...COLD,
				agentCount: 1,
				inventoryUnavailable: true,
				computeNotConfigured: true,
				connectedAgentsLoaded: true,
			}),
		).toBe("settled");
	});

	test("a transient inventory failure keeps the Retry slot after /v1/agents loads", () => {
		expect(
			agentRailLoadState({ ...COLD, inventoryUnavailable: true, connectedAgentsLoaded: true }),
		).toBe("unavailable");
	});

	test("a billing lock outranks compute not configured", () => {
		expect(
			agentRailLoadState({
				...COLD,
				billingLocked: true,
				inventoryUnavailable: true,
				computeNotConfigured: true,
				connectedAgentsLoaded: true,
			}),
		).toBe("settled");
	});
});

describe("agent rail wiring", () => {
	const source = readFileSync(new URL("./app-sidebar.tsx", import.meta.url), "utf8");

	test("the empty state renders AgentRailEmptySlot with the compute sentence", () => {
		expect(source).toContain('loadState === "empty" ?');
		expect(source).toContain("<AgentRailEmptySlot");
		expect(source).toContain("No Agents yet. Agent compute isn’t available right now.");
		const start = source.indexOf("function AgentRailEmptySlot(");
		expect(start).toBeGreaterThan(-1);
		const rest = source.slice(start);
		const next = rest.indexOf("\nfunction ", 1);
		const body = next === -1 ? rest : rest.slice(0, next);
		expect(body).toContain('itemTestId="app-sidebar-agent-empty"');
		expect(body).toContain('caption="No Agents"');
		expect(body).toContain("<CloudOff");
		expect(body).not.toContain("onClick=");
		expect(body).not.toContain("onRetry");
		expect(body).not.toContain("<button");
	});

	test("the transient Retry slot is unchanged", () => {
		expect(source).toContain('label="Agents couldn’t load. Retry"');
		expect(source).toContain("<AgentRailUnavailableSlot onRetry={onRetry}");
	});

	test("the sidebar feeds the sensor's compute signal and the /v1/agents load into the rail state", () => {
		expect(source).toContain(
			"computeNotConfigured: unifiedAgentListEnabled && hostedComputeNotConfigured",
		);
		expect(source).toContain("connectedAgentsLoaded: hydratedEnvironments !== undefined");
		expect(source).toContain("setHostedComputeNotConfigured(computeNotConfigured)");
	});
});
