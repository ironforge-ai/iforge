import { expect, test } from "@playwright/test";
import { desktopBridgeCalls, injectDesktopBridge } from "./support/desktop-bridge";

const existingAgent = {
	id: "22222222-2222-4222-8222-222222222222",
	name: "server-hermes",
	default_name: "Server Hermes",
	machine_name: "server.local",
	display_name: "Server Hermes",
	avatar_url: null,
	sort_order: 0,
	agent_type: "hermes",
	agent_version: "1.0.0",
	os: "linux",
	last_seen_at: "2026-10-08T12:00:00.000Z",
	last_sync_at: null,
	last_sync_error: null,
	last_revision_seen: null,
	queue_depth_high_water: 0,
	dropped_count: 0,
	sync_enabled: false,
	explicit_identity: true,
	default_project_id: null,
};

function stubResponse(path: string, agents: unknown[]): unknown {
	if (path === "/v1/agents") return agents;
	if (["/v1/projects", "/v1/connectors", "/v1/vault"].includes(path)) return [];
	if (["/v1/sessions", "/v1/skills", "/v1/memories", "/v1/connectors/available"].includes(path))
		return { items: [], total: 0, page: 1, page_size: 25 };
	if (path === "/v1/dashboard/stats")
		return {
			total_sessions: 0,
			total_messages: 0,
			total_tokens: 0,
			active_days: 0,
			current_streak: 0,
			longest_streak: 0,
			peak_hour: null,
			favorite_model: null,
			skills_count: 0,
			memories_count: 0,
			vault_count: 0,
			vault_keys_count: 0,
			connectors_count: 0,
			manual_sessions_last_7_days: 0,
			contribution: [],
		};
	return {};
}

// iforge D-11: web never hands Add agent off to Desktop, so the dialog carries no
// "Open iforge Desktop" button and /desktop/connect does not exist. The manual setup tabs stay.
for (const width of [1440, 375]) {
	test(`Add agent stays in the browser with no Desktop handoff at ${width}px`, async ({
		context,
		page,
	}) => {
		await page.setViewportSize({ width, height: 1000 });
		const agents: unknown[] = [existingAgent];
		await context.route("**/v1/**", (route) =>
			route.fulfill({ json: stubResponse(new URL(route.request().url()).pathname, agents) }),
		);
		await page.goto("/");
		await page.getByRole("button", { name: "Add agent", exact: true }).click();

		const dialog = page.getByRole("dialog", { name: "Add an agent" });
		await expect(dialog.getByRole("tab", { name: "Run commands" })).toBeVisible();
		await expect(dialog.getByRole("tab", { name: "Ask your agent" })).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Open iforge Desktop" })).toHaveCount(0);
		await expect(dialog.locator('a[href*="desktop"]')).toHaveCount(0);
		await expect(dialog.getByText("Waiting for your agent to connect…")).toBeVisible();
	});
}

for (const inDesktop of [false, true]) {
	test(`Every connect entry point ${inDesktop ? "opens iforge Desktop's Connect window inside Desktop" : "opens the Add agent dialog in a browser"}`, async ({
		context,
		page,
	}) => {
		if (inDesktop) await injectDesktopBridge(page);
		let agents: unknown[] = [];
		await context.route("**/v1/**", (route) =>
			route.fulfill({ json: stubResponse(new URL(route.request().url()).pathname, agents) }),
		);
		const dialog = page.getByRole("dialog", { name: "Add an agent" });
		const entryPoints = [
			// Overview zero state, then the sidebar's New agent.
			() => page.getByRole("button", { name: "Connect your own agent" }).click(),
			() => page.getByRole("button", { name: "New agent", exact: true }).click(),
		];
		await page.goto("/");
		for (const open of entryPoints) {
			await open();
			if (!inDesktop) {
				await expect(dialog).toBeVisible();
				await page.keyboard.press("Escape");
				await expect(dialog).toBeHidden();
			}
		}
		if (inDesktop) {
			await expect
				.poll(() => desktopBridgeCalls(page))
				.toEqual([["openConnector"], ["openConnector"]]);
			await expect(page.getByRole("dialog")).toHaveCount(0);
		}

		// "Connect another machine" once an agent exists. Reloading resets the recorded calls.
		agents = [existingAgent];
		await page.reload();
		await page.getByRole("button", { name: "Add agent", exact: true }).click();
		if (inDesktop) {
			await expect.poll(() => desktopBridgeCalls(page)).toEqual([["openConnector"]]);
			await expect(page.getByRole("dialog")).toHaveCount(0);
		} else {
			await expect(dialog).toBeVisible();
		}
	});
}
