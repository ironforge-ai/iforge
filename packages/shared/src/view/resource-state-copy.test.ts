import { beforeAll, describe, expect, test } from "bun:test";

let copy: typeof import("./resource-state-copy");

beforeAll(async () => {
	copy = await import("./resource-state-copy");
});

const TELEGRAM_ON_OPENCLAW = { telegram: ["openclaw"], discord: [], whatsapp: [] } as const;

function collectStrings(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (value && typeof value === "object") {
		for (const item of Object.values(value)) collectStrings(item, out);
	}
	return out;
}

describe("hosted channel availability", () => {
	test("starts with no runtime for any channel", () => {
		expect(copy.HOSTED_CHANNEL_RUNTIMES).toEqual({ telegram: [], discord: [], whatsapp: [] });
	});

	test("claims nothing is available by default", () => {
		expect(copy.hostedChannelAvailability("discord", "hermes")).toEqual({
			available: false,
			badge: "Not available yet",
			note: "Discord isn't available for Cloud Agents yet.",
		});
		expect(copy.hostedChannelAvailability("telegram", "openclaw")).toEqual({
			available: false,
			badge: "Not available yet",
			note: "Telegram isn't available for Cloud Agents yet.",
		});
	});

	test("points at Telegram on OpenClaw once it is listed", () => {
		const table = TELEGRAM_ON_OPENCLAW;
		expect(copy.hostedChannelAvailability("discord", "openclaw", table).note).toBe(
			"Discord isn't available for Cloud Agents yet. Telegram is available on OpenClaw agents.",
		);
		expect(copy.hostedChannelAvailability("whatsapp", "openclaw", table).note).toBe(
			"WhatsApp isn't available for Cloud Agents yet. Telegram is available on OpenClaw agents.",
		);
		expect(copy.hostedChannelAvailability("discord", "hermes", table).note).toBe(
			"Discord isn't available for Cloud Agents yet.",
		);
		expect(copy.hostedChannelAvailability("telegram", "hermes", table)).toEqual({
			available: false,
			badge: "Not available yet",
			note: "Telegram isn't available on Hermes agents yet. It works on OpenClaw agents.",
		});
		expect(copy.hostedChannelAvailability("telegram", "openclaw", table)).toEqual({
			available: true,
		});
	});

	test("makes no claim about a provider outside the table", () => {
		expect(copy.hostedChannelAvailability("slack", "hermes")).toEqual({ available: true });
	});
});

describe("channel states", () => {
	test("registering and not ready copy match the UI-SPEC", () => {
		expect(copy.channelReadinessCopy.registering).toEqual({
			title: "Setting up channels",
			body: "Channels become available once this agent finishes setup, usually under a minute. This page checks automatically.",
		});
		expect(copy.channelNotReadyCopy).toEqual({
			title: "This agent isn't ready to link channels",
			body: "Its runtime hasn't finished registering with iforge. Try again in a minute.",
			action: "Try again",
		});
	});
});

describe("plugin states", () => {
	test("holds the empty, Cloud Agent notice and not ready copy verbatim", () => {
		expect(copy.pluginStateCopy.installedEmpty).toEqual({
			title: "No plugins installed",
			body: "Browse available plugins and save the ones this agent should have.",
		});
		expect(copy.pluginStateCopy.cloudNotice).toEqual({
			title: "Plugins can't run on Cloud Agents yet",
			body: "You can browse plugins and save them for this agent. They take effect once plugin support reaches Cloud Agents.",
		});
		expect(copy.pluginStateCopy.notReady).toEqual({
			title: "This agent isn't ready to install plugins",
			body: "Its runtime hasn't finished registering with iforge. Try again in a minute.",
			action: "Try again",
		});
		expect(copy.pluginStateCopy.savedNotApplied).toEqual({
			chip: "Saved, not applied",
			body: "iforge saved this plugin for the agent. It won't run until plugin support reaches Cloud Agents.",
		});
	});

	test("names the unsupported runtime", () => {
		expect(copy.pluginRuntimeUnsupported("hermes")).toBe(
			"This plugin doesn't support Hermes agents.",
		);
		expect(copy.pluginRuntimeUnsupported("openclaw")).toBe(
			"This plugin doesn't support OpenClaw agents.",
		);
	});
});

describe("connector states", () => {
	test("holds the not configured, connect failed and not allowlisted copy", () => {
		expect(copy.connectorStateCopy.notConfigured).toEqual({
			title: "Connectors aren't configured",
			body: "Connectors aren't set up on this iforge deployment yet, so there is nothing to connect. Contact support to enable them.",
			action: "Check again",
		});
		expect(copy.connectorStateCopy.connectStartFailed).toBe("Couldn't start the connection");
		expect(copy.connectorStateCopy.notAllowlisted).toEqual({
			title: "Connector unavailable",
			body: "This connector isn't available on iforge.",
		});
	});

	test("a missing configuration wins over an empty catalog", () => {
		expect(copy.connectorsEmptyState({ configured: false, query: "x" })).toEqual(
			copy.connectorStateCopy.notConfigured,
		);
		expect(copy.connectorsEmptyState({ configured: true, query: "x" })).toEqual({
			title: "No matches",
			body: 'Nothing matches "x".',
		});
		expect(copy.connectorsEmptyState({ configured: true, query: "" })).toEqual({
			title: "No connectors available",
			body: "Connectors aren't available for this account yet.",
		});
	});
});

describe("voice", () => {
	test("no string uses an exclamation mark, Oops, or a vendor name", () => {
		const strings = collectStrings([
			copy.channelReadinessCopy,
			copy.channelNotReadyCopy,
			copy.pluginStateCopy,
			copy.connectorStateCopy,
			copy.pluginRuntimeUnsupported("hermes"),
			copy.hostedChannelAvailability("discord", "openclaw", TELEGRAM_ON_OPENCLAW),
			copy.hostedChannelAvailability("telegram", "hermes", TELEGRAM_ON_OPENCLAW),
		]);
		expect(strings.length).toBeGreaterThan(10);
		for (const text of strings) {
			expect(text).not.toContain("!");
			expect(text).not.toMatch(/oops|composio|clawdi/i);
		}
	});
});
