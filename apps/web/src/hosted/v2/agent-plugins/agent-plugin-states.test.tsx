import { describe, expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "@/lib/api-errors";
import type { AgentPluginInventoryItem } from "./agent-plugin-model";

const loadStates = () => import("./agent-plugin-states");
const loadQuery = () => import("./agent-plugin-query");
const loadActions = () => import("./agent-plugin-actions");

function render(children: ReactNode) {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>{children}</RouterContextProvider>,
	);
}

describe("plugin 409 matchers", () => {
	test("hosted_v2_runtime_required is the not-ready state", async () => {
		const { isPluginRuntimeRequiredError, isPluginRuntimeUnsupportedError } = await loadStates();
		const error = new ApiError(409, '{"detail":{"code":"hosted_v2_runtime_required"}}');
		expect(isPluginRuntimeRequiredError(error)).toBe(true);
		expect(isPluginRuntimeUnsupportedError(error)).toBe(false);
	});

	test("plugin_runtime_not_supported is the unsupported state", async () => {
		const { isPluginRuntimeRequiredError, isPluginRuntimeUnsupportedError } = await loadStates();
		const error = new ApiError(409, '{"detail":{"code":"plugin_runtime_not_supported"}}');
		expect(isPluginRuntimeUnsupportedError(error)).toBe(true);
		expect(isPluginRuntimeRequiredError(error)).toBe(false);
	});

	test("other codes, statuses and values are neither", async () => {
		const { isPluginRuntimeRequiredError, isPluginRuntimeUnsupportedError } = await loadStates();
		for (const error of [
			new ApiError(409, '{"detail":{"code":"something_else"}}'),
			new ApiError(409, "plain text"),
			new ApiError(422, '{"detail":{"code":"hosted_v2_runtime_required"}}'),
			new ApiError(404, '{"detail":{"code":"plugin_runtime_not_supported"}}'),
			new Error("hosted_v2_runtime_required"),
			null,
		]) {
			expect(isPluginRuntimeRequiredError(error)).toBe(false);
			expect(isPluginRuntimeUnsupportedError(error)).toBe(false);
		}
	});
});

describe("CloudAgentPluginsNotice (P3)", () => {
	test("holds the verbatim title and body in a non-dismissible info alert", async () => {
		const { CloudAgentPluginsNotice } = await loadStates();
		const markup = render(<CloudAgentPluginsNotice />);
		expect(markup).toContain("Plugins can&#x27;t run on Cloud Agents yet");
		expect(markup).toContain(
			"You can browse plugins and save them for this agent. They take effect once plugin support reaches Cloud Agents.",
		);
		expect(markup).toContain('data-slot="alert"');
		expect(markup).toContain("lucide-info");
		expect(markup).not.toContain("<button");
	});
});

describe("PluginNotReadyAlert (P4)", () => {
	test("holds the verbatim copy, an outline Try again button and role=alert", async () => {
		const { PluginNotReadyAlert } = await loadStates();
		const markup = render(<PluginNotReadyAlert onRetry={() => {}} isRetrying={false} />);
		expect(markup).toContain("This agent isn&#x27;t ready to install plugins");
		expect(markup).toContain(
			"Its runtime hasn&#x27;t finished registering with iforge. Try again in a minute.",
		);
		expect(markup).toContain("Try again");
		expect(markup).toContain('role="alert"');
		expect(markup).toContain('data-slot="button"');
		expect(markup).toContain("border-border bg-background");
	});

	test("disables the button while the retry runs", async () => {
		const { PluginNotReadyAlert } = await loadStates();
		const markup = render(<PluginNotReadyAlert onRetry={() => {}} isRetrying />);
		expect(markup).toMatch(/<button[^>]*disabled[^>]*>/);
	});
});

describe("InstalledPluginsReadiness (P2)", () => {
	test("registering renders G1", async () => {
		const { InstalledPluginsReadiness } = await loadStates();
		const markup = render(
			<InstalledPluginsReadiness
				state="registering"
				agentHref="/agents/a1"
				isChecking={false}
				onCheck={() => {}}
			/>,
		);
		expect(markup).toContain("Setting up this agent");
		expect(markup).toContain("Check now");
		expect(markup).toContain('role="status"');
	});

	test("timed_out renders G2", async () => {
		const { InstalledPluginsReadiness } = await loadStates();
		const markup = render(
			<InstalledPluginsReadiness
				state="timed_out"
				agentHref="/agents/a1"
				isChecking={false}
				onCheck={() => {}}
			/>,
		);
		expect(markup).toContain("This agent is taking longer than expected to set up");
		expect(markup).toContain("Check again");
		expect(markup).toContain('role="alert"');
	});

	test("not_running names the Plugins section", async () => {
		const { InstalledPluginsReadiness } = await loadStates();
		const markup = render(
			<InstalledPluginsReadiness
				state="not_running"
				agentHref="/agents/a1"
				isChecking={false}
				onCheck={() => {}}
			/>,
		);
		expect(markup).toContain("Plugins opens once it is running and set up.");
	});
});

describe("agentPluginDesiredRefetchInterval", () => {
	const plugins = [{ convergence: "not_observed", updated_at: "2026-10-11T11:59:00Z" }] as never;

	test("a 404 follows the shared readiness ladder from the budget base", async () => {
		const { agentPluginDesiredRefetchInterval } = await loadQuery();
		const { readinessPollDelay } = await import("@/hosted/hosted-agent-resolution");
		const error = new ApiError(404, "not found");
		expect(agentPluginDesiredRefetchInterval({ error, fetchFailureCount: 1 }, 0, false)).toBe(
			readinessPollDelay(1),
		);
		expect(agentPluginDesiredRefetchInterval({ error, fetchFailureCount: 5 }, 3, false)).toBe(
			readinessPollDelay(2),
		);
	});

	test("a 404 stops polling once the shared budget is spent, and a check restarts it", async () => {
		const { agentPluginDesiredRefetchInterval } = await loadQuery();
		const error = new ApiError(404, "not found");
		expect(agentPluginDesiredRefetchInterval({ error, fetchFailureCount: 11 }, 0, false)).toBe(
			false,
		);
		expect(agentPluginDesiredRefetchInterval({ error, fetchFailureCount: 11 }, 11, false)).not.toBe(
			false,
		);
	});

	test("other errors do not poll and a saved plugin does not poll", async () => {
		const { agentPluginDesiredRefetchInterval } = await loadQuery();
		expect(
			agentPluginDesiredRefetchInterval(
				{ error: new ApiError(500, "boom"), fetchFailureCount: 1 },
				0,
				false,
			),
		).toBe(false);
		expect(
			agentPluginDesiredRefetchInterval(
				{ error: null, data: { plugins }, fetchFailureCount: 0 },
				0,
				false,
			),
		).toBe(false);
	});
});

describe("saved-not-applied chip", () => {
	const item: AgentPluginInventoryItem = {
		name: "sui",
		catalog: {
			name: "sui",
			version: "1.0.0",
			display_name: "sui",
			description: "d",
			publisher: "p",
			category: "c",
			keywords: [],
			languages: ["en"],
			runtimes: ["openclaw", "hermes"],
			components: { skills: [], mcpServers: {} },
			installable: true,
		},
		desired: {
			installation_id: "i",
			agent_id: "a",
			plugin_name: "sui",
			version: "1.0.0",
			catalog_revision: "r",
			desired_state: "present",
			convergence: "not_observed",
			created_at: "2026-10-11T11:00:00Z",
			updated_at: "2026-10-11T11:00:00Z",
		},
	};

	test("the actions render the warning chip, no retry, and keep Remove", async () => {
		const { AgentPluginActions } = await loadActions();
		const { agentPluginActionState } = await import("./agent-plugin-model");
		const markup = render(
			<AgentPluginActions
				item={item}
				state={agentPluginActionState(item, "hermes")}
				pendingAction={null}
				mutationsBlocked={false}
				onInstall={async () => {}}
				onRemove={async () => {}}
				onRetry={async () => {}}
			/>,
		);
		expect(markup).toContain("Saved, not applied");
		expect(markup).toContain('data-status="warning"');
		expect(markup).not.toContain("Retry");
		expect(markup).not.toContain("Installing");
		expect(markup).toContain("Remove sui");
	});

	test("a catalog entry without the agent's runtime reads Unavailable with the P5 reason", async () => {
		const { agentPluginActionState } = await import("./agent-plugin-model");
		const unsupported = {
			...item,
			desired: null,
			catalog: item.catalog && { ...item.catalog, runtimes: ["openclaw" as const] },
		};
		const state = agentPluginActionState(unsupported, "hermes");
		expect(state.primaryAction).toEqual({ kind: "unavailable", label: "Unavailable" });
		expect(state.installability?.reason).toBe("This plugin doesn't support Hermes agents.");
	});
});
