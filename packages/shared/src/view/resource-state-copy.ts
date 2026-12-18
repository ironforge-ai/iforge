import type { HostedDeployRuntime } from "../api/deploy-wizard";
import { connectorsEmptyCopy } from "./connector-forms";

/**
 * Copy for the hosted agent resource states (06.5.7 UI-SPEC "Copywriting
 * Contract"). Sentence case, no exclamation marks, and the connector vendor is
 * never named. The route gate's own states (G1 to G3) live with the hosted
 * readiness module because they are hosted-only.
 */

type HostedChannelProvider = "telegram" | "discord" | "whatsapp";

/**
 * 06.5.7 D-22: a runtime is listed only once its delivery path works on hosted
 * tenants, so no Cloud Agent card claims a channel early. Plan 13 lists
 * telegram.
 */
export const HOSTED_CHANNEL_RUNTIMES: Record<
	HostedChannelProvider,
	readonly HostedDeployRuntime[]
> = {
	telegram: [],
	discord: [],
	whatsapp: [],
};

const PROVIDER_NAMES: Record<HostedChannelProvider, string> = {
	telegram: "Telegram",
	discord: "Discord",
	whatsapp: "WhatsApp",
};

const RUNTIME_NAMES: Record<HostedDeployRuntime, string> = {
	openclaw: "OpenClaw",
	hermes: "Hermes",
};

export type HostedChannelAvailability = {
	available: boolean;
	/** Neutral status badge text; present only when the channel is unavailable. */
	badge?: string;
	/** Visible explanation under the card meta line; present only when unavailable. */
	note?: string;
};

const NOT_AVAILABLE_BADGE = "Not available yet";

function isHostedChannelProvider(provider: string): provider is HostedChannelProvider {
	return provider in PROVIDER_NAMES;
}

/**
 * Whether a channel card can offer pairing on this Cloud Agent runtime, and the
 * visible explanation when it cannot. Providers outside the table are not ours
 * to judge and stay available.
 */
export function hostedChannelAvailability(
	provider: string,
	runtime: HostedDeployRuntime,
	table: Record<HostedChannelProvider, readonly HostedDeployRuntime[]> = HOSTED_CHANNEL_RUNTIMES,
): HostedChannelAvailability {
	if (!isHostedChannelProvider(provider)) return { available: true };
	const runtimes = table[provider];
	if (runtimes.includes(runtime)) return { available: true };

	const name = PROVIDER_NAMES[provider];
	if (runtimes.length > 0) {
		const others = runtimes.map((item) => RUNTIME_NAMES[item]).join(" and ");
		return {
			available: false,
			badge: NOT_AVAILABLE_BADGE,
			note: `${name} isn't available on ${RUNTIME_NAMES[runtime]} agents yet. It works on ${others} agents.`,
		};
	}

	const telegramHint =
		provider !== "telegram" && table.telegram.includes(runtime)
			? ` Telegram is available on ${RUNTIME_NAMES[runtime]} agents.`
			: "";
	return {
		available: false,
		badge: NOT_AVAILABLE_BADGE,
		note: `${name} isn't available for Cloud Agents yet.${telegramHint}`,
	};
}

export const channelReadinessCopy = {
	registering: {
		title: "Setting up channels",
		body: "Channels become available once this agent finishes setup, usually under a minute. This page checks automatically.",
	},
	chooseWhileWaiting: "Choose a channel while you wait",
} as const;

export const channelNotReadyCopy = {
	title: "This agent isn't ready to link channels",
	body: "Its runtime hasn't finished registering with iforge. Try again in a minute.",
	action: "Try again",
} as const;

export const pluginStateCopy = {
	installedEmpty: {
		title: "No plugins installed",
		body: "Browse available plugins and save the ones this agent should have.",
	},
	cloudNotice: {
		title: "Plugins can't run on Cloud Agents yet",
		body: "You can browse plugins and save them for this agent. They take effect once plugin support reaches Cloud Agents.",
	},
	notReady: {
		title: "This agent isn't ready to install plugins",
		body: "Its runtime hasn't finished registering with iforge. Try again in a minute.",
		action: "Try again",
	},
	savedNotApplied: {
		chip: "Saved, not applied",
		body: "iforge saved this plugin for the agent. It won't run until plugin support reaches Cloud Agents.",
	},
} as const;

export function pluginRuntimeUnsupported(runtime: HostedDeployRuntime): string {
	return `This plugin doesn't support ${RUNTIME_NAMES[runtime]} agents.`;
}

export const connectorStateCopy = {
	notConfigured: {
		title: "Connectors aren't configured",
		body: "Connectors aren't set up on this iforge deployment yet, so there is nothing to connect. Contact support to enable them.",
		action: "Check again",
	},
	connectStartFailed: "Couldn't start the connection",
	notAllowlisted: {
		title: "Connector unavailable",
		body: "This connector isn't available on iforge.",
	},
} as const;

/** K1 when connectors are not configured, otherwise the existing empty/no-match copy. */
export function connectorsEmptyState({
	configured,
	query,
}: {
	configured: boolean;
	query: string;
}): { title: string; body: string; action?: string } {
	if (!configured) return connectorStateCopy.notConfigured;
	const { title, description } = connectorsEmptyCopy(query);
	return { title, body: description };
}
