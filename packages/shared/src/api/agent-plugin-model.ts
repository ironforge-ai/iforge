import type { components } from "./api.generated";

type StatusTone = "success" | "warning" | "destructive";
type HostedRuntime = components["schemas"]["PluginCatalogEntryResponse"]["runtimes"][number];

export type AgentPluginCatalogEntry = components["schemas"]["PluginCatalogEntryResponse"];
export type AgentPluginDesiredState = components["schemas"]["AgentPluginDesiredStateResponse"];

export type AgentPluginInventoryItem = {
	name: string;
	catalog: AgentPluginCatalogEntry | null;
	desired: AgentPluginDesiredState | null;
};

export type AgentPluginGroup = "installed" | "available";

export type AgentPluginOverviewState =
	| { kind: "loading" }
	| { kind: "error" }
	| { kind: "ready"; description: string };

export type AgentPluginInstallability = {
	installable: boolean;
	label: string;
	reason: string | null;
};

export type AgentPluginPrimaryAction = {
	kind:
		| "install"
		| "installing"
		| "waiting"
		| "installed"
		| "update"
		| "retry"
		| "failed"
		| "unavailable";
	label: string;
};

/**
 * 06.5.7 D-23: Cloud Agents have no plugin manifest consumer yet, so a saved plugin stays
 * `not_observed` forever and cannot progress. Surfaces that render a Cloud Agent opt in with
 * `{ cloudAgent: true }` so the UI never implies success or imminent success. The follow-on
 * phase that wires a consumer removes this option. Connected Agents keep the default behaviour.
 */
export type AgentPluginSurfaceOptions = {
	cloudAgent?: boolean;
	/** Visible reason when a catalog entry omits the agent's runtime (UI-SPEC P5). */
	runtimeUnsupportedReason?: (runtime: HostedRuntime) => string;
};

const SAVED_NOT_APPLIED_LABEL = "Saved, not applied";
const SAVED_NOT_APPLIED_DESCRIPTION =
	"iforge saved this plugin for the agent. It won't run until plugin support reaches Cloud Agents.";

const EXACT_SEMVER_PATTERN =
	/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** SemVer precedence; null when either side is not exact SemVer. */
function compareAgentPluginVersions(left: string, right: string): number | null {
	const a = EXACT_SEMVER_PATTERN.exec(left);
	const b = EXACT_SEMVER_PATTERN.exec(right);
	if (!a || !b) return null;
	for (let i = 1; i <= 3; i++) {
		const diff = Number(a[i]) - Number(b[i]);
		if (diff !== 0) return diff < 0 ? -1 : 1;
	}
	const preLeft = a[4];
	const preRight = b[4];
	if (!preLeft && !preRight) return 0;
	if (!preLeft) return 1;
	if (!preRight) return -1;
	const idsLeft = preLeft.split(".");
	const idsRight = preRight.split(".");
	for (let i = 0; i < Math.max(idsLeft.length, idsRight.length); i++) {
		const x = idsLeft[i];
		const y = idsRight[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const numericX = /^\d+$/.test(x);
		const numericY = /^\d+$/.test(y);
		if (numericX && numericY) {
			const diff = Number(x) - Number(y);
			if (diff !== 0) return diff < 0 ? -1 : 1;
		} else if (numericX !== numericY) {
			return numericX ? -1 : 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

export function buildAgentPluginInventory(
	catalog: readonly AgentPluginCatalogEntry[],
	desired: readonly AgentPluginDesiredState[],
): AgentPluginInventoryItem[] {
	const catalogByName = new Map<string, AgentPluginCatalogEntry>();
	for (const entry of catalog) {
		const existing = catalogByName.get(entry.name);
		if (!existing) {
			catalogByName.set(entry.name, entry);
			continue;
		}
		// Unparseable versions fall back to last-write-wins.
		if ((compareAgentPluginVersions(entry.version, existing.version) ?? 1) > 0) {
			catalogByName.set(entry.name, entry);
		}
	}
	const desiredByName = new Map(desired.map((entry) => [entry.plugin_name, entry]));
	const names = new Set([...catalogByName.keys(), ...desiredByName.keys()]);

	return [...names]
		.map((name) => ({
			name,
			catalog: catalogByName.get(name) ?? null,
			desired: desiredByName.get(name) ?? null,
		}))
		.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Group assignment follows live state, with one exception: a card the user
 * just clicked Install/Update on stays in Available while the install is in
 * flight (`not_observed`), so the grid never reshuffles mid-action. Once the
 * install reaches a terminal state (or the plugin is removed) the card regroups.
 */
export function assignAgentPluginGroups(
	previous: ReadonlyMap<string, AgentPluginGroup>,
	inventory: readonly AgentPluginInventoryItem[],
): Map<string, AgentPluginGroup> {
	const next = new Map<string, AgentPluginGroup>();
	for (const item of inventory) {
		const pinned =
			previous.get(item.name) === "available" && item.desired?.convergence === "not_observed";
		next.set(item.name, pinned ? "available" : item.desired ? "installed" : "available");
	}
	return next;
}

export function pluginDisplayName(item: AgentPluginInventoryItem): string {
	return item.catalog?.display_name ?? item.name;
}

export function pluginVersion(item: AgentPluginInventoryItem): string {
	return item.desired?.version ?? item.catalog?.version ?? "";
}

export function pluginHasUpdate(item: AgentPluginInventoryItem): boolean {
	if (!item.catalog || !item.desired) return false;
	const comparison = compareAgentPluginVersions(item.catalog.version, item.desired.version);
	return comparison === null ? item.catalog.version !== item.desired.version : comparison > 0;
}

/** After this long without an observation, the agent — not the install — is the holdup. */
const AGENT_PLUGIN_STALL_THRESHOLD_MS = 10 * 60 * 1000;

export function agentPluginIsStalled(
	desired: AgentPluginDesiredState,
	now: Date = new Date(),
): boolean {
	return (
		desired.convergence === "not_observed" &&
		now.getTime() - new Date(desired.updated_at).getTime() > AGENT_PLUGIN_STALL_THRESHOLD_MS
	);
}

export function agentPluginRefetchInterval(
	plugins: readonly AgentPluginDesiredState[] | null | undefined,
	now: Date = new Date(),
	options: AgentPluginSurfaceOptions = {},
): number | false {
	// A saved plugin on a Cloud Agent cannot change outcome, so there is nothing to poll for.
	if (options.cloudAgent) return false;
	if (!plugins?.some((plugin) => plugin.convergence === "not_observed")) return false;
	return plugins.some(
		(plugin) => plugin.convergence === "not_observed" && !agentPluginIsStalled(plugin, now),
	)
		? 5_000
		: 60_000;
}

export function agentPluginInstallability(
	entry: AgentPluginCatalogEntry,
	runtime: HostedRuntime,
	options: AgentPluginSurfaceOptions = {},
): AgentPluginInstallability {
	if (!entry.installable) {
		switch (entry.installability_reason) {
			case "configuration_not_supported":
				return {
					installable: false,
					label: "Requires setup",
					reason: "This plugin requires configuration that iforge does not support.",
				};
			case "reserved_name":
				return {
					installable: false,
					label: "Reserved",
					reason: "This name is reserved for a built-in iforge capability.",
				};
			default:
				return {
					installable: false,
					label: "Unavailable",
					reason: "This plugin is not available.",
				};
		}
	}
	if (!entry.runtimes.includes(runtime)) {
		return {
			installable: false,
			label: "Unavailable",
			reason:
				options.runtimeUnsupportedReason?.(runtime) ??
				"This plugin is not compatible with this agent.",
		};
	}
	return { installable: true, label: "Install", reason: null };
}

export function agentPluginStatusPresentation(
	desired: AgentPluginDesiredState,
	now: Date = new Date(),
	options: AgentPluginSurfaceOptions = {},
): {
	label: string;
	tone: StatusTone;
	description: string;
} {
	switch (desired.convergence) {
		case "installed":
			return {
				label: "Installed",
				tone: "success",
				description: "This plugin is ready to use.",
			};
		case "failed":
			return {
				label: "Install failed",
				tone: "destructive",
				description: observationErrorDescription(desired.observation_error_code),
			};
		case "not_observed":
			if (options.cloudAgent) {
				return {
					label: SAVED_NOT_APPLIED_LABEL,
					tone: "warning",
					description: SAVED_NOT_APPLIED_DESCRIPTION,
				};
			}
			return agentPluginIsStalled(desired, now)
				? {
						label: "Waiting for agent",
						tone: "warning",
						description:
							"The agent has not picked this up yet. It will finish once the agent is back online.",
					}
				: {
						label: "Installing",
						tone: "warning",
						description:
							"This plugin is being installed. You can leave this page while it finishes.",
					};
	}
}

export function agentPluginOverviewState(
	{
		plugins,
		isLoading,
		error,
	}: {
		plugins?: readonly AgentPluginDesiredState[];
		isLoading: boolean;
		error: unknown;
	},
	options: AgentPluginSurfaceOptions = {},
): AgentPluginOverviewState {
	if (isLoading) return { kind: "loading" };
	if (error) return { kind: "error" };
	if (!plugins?.length) return { kind: "ready", description: "No plugins installed" };

	let installed = 0;
	let pending = 0;
	let failed = 0;
	for (const plugin of plugins) {
		switch (plugin.convergence) {
			case "installed":
				installed += 1;
				break;
			case "not_observed":
				pending += 1;
				break;
			case "failed":
				failed += 1;
				break;
		}
	}
	return {
		kind: "ready",
		description: [
			installed ? `${installed} installed` : null,
			pending ? `${pending} ${options.cloudAgent ? "saved, not applied" : "pending"}` : null,
			failed ? `${failed} failed` : null,
		]
			.filter((value): value is string => value !== null)
			.join(" · "),
	};
}

export type AgentPluginActionState = {
	status: ReturnType<typeof agentPluginStatusPresentation> | null;
	installability: AgentPluginInstallability | null;
	primaryAction: AgentPluginPrimaryAction | null;
	hasUpdate: boolean;
	version: string;
};

/** Shared card/detail action derivation — keep the two surfaces from drifting. */
export function agentPluginActionState(
	item: AgentPluginInventoryItem,
	runtime: HostedRuntime,
	now: Date = new Date(),
	options: AgentPluginSurfaceOptions = {},
): AgentPluginActionState {
	const status = item.desired ? agentPluginStatusPresentation(item.desired, now, options) : null;
	const installability = item.catalog
		? agentPluginInstallability(item.catalog, runtime, options)
		: null;
	const hasUpdate = pluginHasUpdate(item);
	const installFailed = item.desired?.convergence === "failed";
	const canInstall = Boolean(
		item.catalog &&
			installability?.installable &&
			(!item.desired || (item.desired.convergence === "installed" && hasUpdate)),
	);
	const canRetry = Boolean(installFailed && item.catalog && installability?.installable);
	let primaryAction: AgentPluginPrimaryAction | null = null;
	if (!item.desired) {
		primaryAction = installability
			? {
					kind: installability.installable ? "install" : "unavailable",
					label: installability.label,
				}
			: null;
	} else {
		switch (item.desired.convergence) {
			case "not_observed":
				// Cloud Agents: the chip carries the saved state; no installing/waiting/retry action.
				primaryAction = options.cloudAgent
					? null
					: agentPluginIsStalled(item.desired, now)
						? { kind: "waiting", label: "Waiting for agent" }
						: { kind: "installing", label: "Installing…" };
				break;
			case "failed":
				primaryAction = canRetry
					? { kind: "retry", label: "Retry" }
					: { kind: "failed", label: "Install failed" };
				break;
			case "installed":
				primaryAction = canInstall
					? { kind: "update", label: "Update" }
					: { kind: "installed", label: "Installed" };
				break;
		}
	}
	return {
		status,
		installability,
		primaryAction,
		hasUpdate,
		version:
			hasUpdate && item.desired && item.catalog
				? `v${item.desired.version} → v${item.catalog.version}`
				: `v${pluginVersion(item)}`,
	};
}

export function agentPluginComponentSummary(entry: AgentPluginCatalogEntry): string {
	const skills = entry.components.skills.length;
	const servers = Object.keys(entry.components.mcpServers).length;
	return [
		skills > 0 ? `${skills} Skill${skills === 1 ? "" : "s"}` : null,
		servers > 0 ? `${servers} MCP server${servers === 1 ? "" : "s"}` : null,
	]
		.filter((value): value is string => value !== null)
		.join(" · ");
}

export function agentPluginMatches(item: AgentPluginInventoryItem, query: string): boolean {
	const normalized = query.trim().toLocaleLowerCase();
	if (!normalized) return true;
	const entry = item.catalog;
	return [
		item.name,
		pluginDisplayName(item),
		entry?.description,
		entry?.publisher,
		entry?.category,
		...(entry?.keywords ?? []),
		...(entry?.languages ?? []),
		...(entry?.components.skills ?? []),
		...Object.keys(entry?.components.mcpServers ?? {}),
	]
		.filter((value): value is string => typeof value === "string")
		.some((value) => value.toLocaleLowerCase().includes(normalized));
}

function observationErrorDescription(
	code: AgentPluginDesiredState["observation_error_code"],
): string {
	switch (code) {
		case "reconcile_failed":
			return "The agent couldn't apply this plugin.";
		case "receipt_missing":
			return "The plugin couldn't be verified after setup.";
		case "receipt_unreadable":
			return "The plugin installation couldn't be verified.";
		case "receipt_mismatch":
			return "The installed plugin does not match the requested version.";
		default:
			return "The plugin couldn't be set up. Remove it and try again.";
	}
}
