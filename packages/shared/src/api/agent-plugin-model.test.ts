import { describe, expect, test } from "bun:test";
import { pluginStateCopy } from "../view/resource-state-copy";
import {
	type AgentPluginCatalogEntry,
	type AgentPluginDesiredState,
	agentPluginActionState,
	agentPluginInstallability,
	agentPluginOverviewState,
	agentPluginRefetchInterval,
	agentPluginStatusPresentation,
} from "./agent-plugin-model";

function plugin(
	convergence: AgentPluginDesiredState["convergence"],
	updatedAt: string,
): AgentPluginDesiredState {
	return {
		installation_id: "installation-id",
		agent_id: "agent-id",
		plugin_name: "plugin-name",
		version: "1.0.0",
		catalog_revision: "revision",
		desired_state: "present",
		convergence,
		created_at: updatedAt,
		updated_at: updatedAt,
	};
}

test("install polling continues beyond two minutes, slows when stalled, and stops when settled", () => {
	const now = new Date("2026-10-11T12:00:00Z");
	const active = plugin("not_observed", "2026-10-11T11:57:00Z");
	const stalled = plugin("not_observed", "2026-10-11T11:00:00Z");
	const installed = plugin("installed", "2026-10-11T11:00:00Z");
	const failed = plugin("failed", "2026-10-11T11:00:00Z");
	for (const [plugins, expected] of [
		[undefined, false],
		[[], false],
		[[active], 5_000],
		[[stalled], 60_000],
		[[stalled, active], 5_000],
		[[installed, failed], false],
		[[stalled, installed], 60_000],
	] satisfies [AgentPluginDesiredState[] | undefined, number | false][]) {
		expect(agentPluginRefetchInterval(plugins, now)).toBe(expected);
	}
	expect(agentPluginRefetchInterval([active], new Date("2026-10-12T12:00:00Z"))).toBe(60_000);
});

const catalogEntry: AgentPluginCatalogEntry = {
	name: "sui",
	version: "1.0.0",
	display_name: "sui",
	description: "sui description",
	publisher: "Example",
	category: "developer-tools",
	keywords: [],
	languages: ["en"],
	runtimes: ["openclaw", "hermes"],
	components: { skills: ["sui-skill"], mcpServers: {} },
	installable: true,
};

describe("Connected Agent behaviour (default options)", () => {
	const fresh = plugin("not_observed", "2026-10-11T11:57:00Z");
	const stalled = plugin("not_observed", "2026-10-11T11:00:00Z");
	const now = new Date("2026-10-11T12:00:00Z");

	test("not_observed reads Installing, then Waiting for agent when stalled", () => {
		expect(agentPluginStatusPresentation(fresh, now).label).toBe("Installing");
		expect(agentPluginStatusPresentation(stalled, now).label).toBe("Waiting for agent");
	});

	test("not_observed keeps its installing and waiting primary actions", () => {
		const actionFor = (desired: AgentPluginDesiredState) =>
			agentPluginActionState({ name: "sui", catalog: catalogEntry, desired }, "hermes", now)
				.primaryAction;
		expect(actionFor(fresh)).toEqual({ kind: "installing", label: "Installing…" });
		expect(actionFor(stalled)).toEqual({ kind: "waiting", label: "Waiting for agent" });
	});

	test("the overview counts not_observed as pending", () => {
		expect(
			agentPluginOverviewState({
				plugins: [plugin("installed", "2026-10-11T11:00:00Z"), fresh, plugin("failed", "x")],
				isLoading: false,
				error: null,
			}),
		).toEqual({ kind: "ready", description: "1 installed · 1 pending · 1 failed" });
	});
});

describe("Cloud Agent behaviour ({ cloudAgent: true }, 06.5.7 D-23)", () => {
	const cloud = { cloudAgent: true };
	const fresh = plugin("not_observed", "2026-10-11T11:57:00Z");
	const stalled = plugin("not_observed", "2026-10-11T11:00:00Z");
	const now = new Date("2026-10-11T12:00:00Z");

	test("not_observed reads Saved, not applied whether fresh or stalled", () => {
		for (const desired of [fresh, stalled]) {
			expect(agentPluginStatusPresentation(desired, now, cloud)).toEqual({
				label: "Saved, not applied",
				tone: "warning",
				description: pluginStateCopy.savedNotApplied.body,
			});
		}
		expect(pluginStateCopy.savedNotApplied.chip).toBe("Saved, not applied");
	});

	test("installed and failed presentations are unchanged", () => {
		expect(agentPluginStatusPresentation(plugin("installed", "x"), now, cloud).label).toBe(
			"Installed",
		);
		expect(agentPluginStatusPresentation(plugin("failed", "x"), now, cloud).label).toBe(
			"Install failed",
		);
	});

	test("a saved plugin offers no installing, waiting or retry primary action", () => {
		for (const desired of [fresh, stalled]) {
			const state = agentPluginActionState(
				{ name: "sui", catalog: catalogEntry, desired },
				"hermes",
				now,
				cloud,
			);
			expect(state.primaryAction).toBeNull();
			expect(state.status?.label).toBe("Saved, not applied");
		}
	});

	test("a failed install can still be retried", () => {
		expect(
			agentPluginActionState(
				{ name: "sui", catalog: catalogEntry, desired: plugin("failed", "x") },
				"hermes",
				now,
				cloud,
			).primaryAction,
		).toEqual({ kind: "retry", label: "Retry" });
	});

	test("polling stops for not_observed plugins", () => {
		expect(agentPluginRefetchInterval([fresh], now, cloud)).toBe(false);
		expect(agentPluginRefetchInterval([stalled, fresh], now, cloud)).toBe(false);
		expect(agentPluginRefetchInterval(undefined, now, cloud)).toBe(false);
	});

	test("the overview counts not_observed as saved, not applied", () => {
		expect(
			agentPluginOverviewState(
				{
					plugins: [plugin("installed", "x"), fresh, stalled, plugin("failed", "x")],
					isLoading: false,
					error: null,
				},
				cloud,
			),
		).toEqual({
			kind: "ready",
			description: "1 installed · 2 saved, not applied · 1 failed",
		});
	});
});

describe("runtime-unsupported reason (06.5.7 P5)", () => {
	const openclawOnly: AgentPluginCatalogEntry = { ...catalogEntry, runtimes: ["openclaw"] };

	test("defaults to the generic reason", () => {
		expect(agentPluginInstallability(openclawOnly, "hermes")).toEqual({
			installable: false,
			label: "Unavailable",
			reason: "This plugin is not compatible with this agent.",
		});
	});

	test("uses the supplied runtime reason, in the installability and the action state", () => {
		const options = { runtimeUnsupportedReason: (runtime: string) => `no ${runtime}` };
		expect(agentPluginInstallability(openclawOnly, "hermes", options).reason).toBe("no hermes");
		expect(
			agentPluginActionState(
				{ name: "sui", catalog: openclawOnly, desired: null },
				"hermes",
				new Date(),
				options,
			).installability?.reason,
		).toBe("no hermes");
	});
});
