import { expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const load = () => import("@/hosted/agents/hosted-channel-states");

function render(children: ReactNode) {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>{children}</RouterContextProvider>,
	);
}

test("ChannelsReadinessState renders C1 while the budget lasts, in a polite status region", async () => {
	const { ChannelsReadinessState } = await load();
	const markup = render(
		<ChannelsReadinessState budgetSpent={false} isChecking={false} onCheck={() => {}} />,
	);
	expect(markup).toContain("Setting up channels");
	expect(markup).toContain(
		"Channels become available once this agent finishes setup, usually under a minute. This page checks automatically.",
	);
	expect(markup).toContain("Check now");
	expect(markup).toContain("Choose a channel while you wait");
	expect(markup).toContain('role="status"');
	expect(markup).toContain('aria-live="polite"');
	expect(markup).not.toContain('role="alert"');
	expect(markup).not.toContain('data-slot="spinner"');
});

test("ChannelsReadinessState renders C2 past the budget as an alert with Check again and no spinner", async () => {
	const { ChannelsReadinessState } = await load();
	const markup = render(
		<ChannelsReadinessState budgetSpent isChecking={false} onCheck={() => {}} />,
	);
	expect(markup).toContain("This agent is taking longer than expected to set up");
	expect(markup).toContain(
		"Setup hasn&#x27;t finished after several minutes. Check again, or contact support if it keeps happening.",
	);
	expect(markup).toContain("Check again");
	expect(markup).toContain('role="alert"');
	expect(markup).not.toContain("Setting up channels");
	expect(markup).not.toContain("Choose a channel while you wait");
	expect(markup).not.toContain('data-slot="spinner"');
});

test("ChannelsReadinessState shows a disabled Checking button while a check runs", async () => {
	const { ChannelsReadinessState } = await load();
	const markup = render(
		<ChannelsReadinessState budgetSpent={false} isChecking onCheck={() => {}} />,
	);
	expect(markup).toContain("Checking…");
	expect(markup).toMatch(/<button[^>]*disabled[^>]*>/);
});

test("nextProjectionBudgetBase restarts the budget from the current failure count", async () => {
	const { nextProjectionBudgetBase } = await load();
	const { missingProjectionBudgetSpent } = await import("@/hosted/hosted-agent-resolution");
	expect(nextProjectionBudgetBase(0)).toBe(0);
	expect(nextProjectionBudgetBase(11)).toBe(11);
	expect(missingProjectionBudgetSpent(11, 0)).toBe(true);
	expect(missingProjectionBudgetSpent(11, nextProjectionBudgetBase(11))).toBe(false);
});

test("ChannelUnavailableNote shows the neutral badge and the per-runtime note, nothing for an available provider", async () => {
	const { ChannelUnavailableNote } = await load();
	const discord = renderToStaticMarkup(
		<ChannelUnavailableNote provider="discord" runtime="openclaw" />,
	);
	expect(discord).toContain("Not available yet");
	expect(discord).toContain('data-status="neutral"');
	expect(discord).toContain("Discord isn&#x27;t available for Cloud Agents yet.");
	expect(discord).toContain("text-xs");
	expect(discord).toContain("text-muted-foreground");
	const whatsapp = renderToStaticMarkup(
		<ChannelUnavailableNote provider="whatsapp" runtime="hermes" />,
	);
	expect(whatsapp).toContain("WhatsApp isn&#x27;t available for Cloud Agents yet.");
	const telegram = renderToStaticMarkup(
		<ChannelUnavailableNote provider="telegram" runtime="hermes" />,
	);
	expect(telegram).toContain("Telegram isn&#x27;t available for Cloud Agents yet.");
	// A provider outside the shared table is not ours to judge.
	expect(renderToStaticMarkup(<ChannelUnavailableNote provider="slack" runtime="hermes" />)).toBe(
		"",
	);
});

test("ChannelUnavailableNote follows the shared table when a runtime is listed", async () => {
	const { ChannelUnavailableNote } = await load();
	const table = { telegram: ["openclaw"], discord: [], whatsapp: [] } as const;
	const hermes = renderToStaticMarkup(
		<ChannelUnavailableNote provider="telegram" runtime="hermes" table={table} />,
	);
	expect(hermes).toContain(
		"Telegram isn&#x27;t available on Hermes agents yet. It works on OpenClaw agents.",
	);
	expect(
		renderToStaticMarkup(
			<ChannelUnavailableNote provider="telegram" runtime="openclaw" table={table} />,
		),
	).toBe("");
});

test("isChannelLinkNotReadyError keys on a 409 with the strict-v2 detail only", async () => {
	const { isChannelLinkNotReadyError } = await load();
	const { ApiError } = await import("@/lib/api-errors");
	const detail = "Only Cloud Agents can be linked or paired with channels.";
	expect(isChannelLinkNotReadyError(new ApiError(409, detail))).toBe(true);
	expect(isChannelLinkNotReadyError(new ApiError(409, JSON.stringify({ detail })))).toBe(true);
	expect(isChannelLinkNotReadyError(new ApiError(409, "Bot already linked"))).toBe(false);
	expect(isChannelLinkNotReadyError(new ApiError(404, detail))).toBe(false);
	expect(isChannelLinkNotReadyError(new Error(detail))).toBe(false);
	expect(isChannelLinkNotReadyError(null)).toBe(false);
});

test("ChannelNotReadyAlert is an inline, non-destructive alert with a Try again button", async () => {
	const { ChannelNotReadyAlert } = await load();
	const markup = renderToStaticMarkup(
		<ChannelNotReadyAlert onRetry={() => {}} isRetrying={false} />,
	);
	expect(markup).toContain("This agent isn&#x27;t ready to link channels");
	expect(markup).toContain(
		"Its runtime hasn&#x27;t finished registering with iforge. Try again in a minute.",
	);
	expect(markup).toContain("Try again");
	expect(markup).toContain('role="alert"');
	expect(markup).toContain('data-variant="default"');
	expect(markup).not.toContain('data-variant="destructive"');
	const retrying = renderToStaticMarkup(<ChannelNotReadyAlert onRetry={() => {}} isRetrying />);
	expect(retrying).toMatch(/<button[^>]*disabled[^>]*>/);
});
