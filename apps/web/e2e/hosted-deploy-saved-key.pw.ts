import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	CLOUD_API,
	collectBrowserErrors,
	DEPLOY_API,
	fulfillJson,
	stubCloudApi,
} from "./hosted-fixtures";

// The owner works from a phone.
test.use({ viewport: { width: 390, height: 844 } });

const FAKE_KEY = "sk-or-v1-fake-e2e-key-0000";
const MODEL = "openai/gpt-4o-mini";

function openRouterProvider(providerId: string, label: string, auth: Record<string, unknown>) {
	return {
		id: `prov_e2e_${providerId}`,
		provider_id: providerId,
		type: "openrouter",
		label,
		configuration_mode: "native",
		native_provider: "openrouter",
		native_variant: null,
		base_url: "https://openrouter.ai/api/v1",
		api_mode: "openai_chat",
		managed_by: "user",
		runtime_env_name: "OPENROUTER_API_KEY",
		models: null,
		scope: "account",
		auth,
		readiness: {
			credential_material: "available",
			deployable: true,
			runtime_compatibility: { openclaw: true, hermes: true, codex: false },
			endpoint_reachability: "not_tested",
			inference_verification: "not_tested",
		},
		usable: true,
		created_at: "2026-07-11T12:00:00Z",
		updated_at: "2026-07-11T12:00:00Z",
	};
}

const SAVED = openRouterProvider("openrouter-saved", "Saved router", {
	type: "api_key",
	source: "managed",
});
const UNSAVED = openRouterProvider("openrouter-env", "Env router", {
	type: "api_key",
	source: "env",
	ref: "env:OPENROUTER_API_KEY",
});

type Escrow = { path: string; body: Record<string, unknown> };

async function openWizard(page: Page, refusal?: { status: number; code: string }) {
	const escrows: Escrow[] = [];
	// Every request that buys or creates something.
	const starts: { deploy_config: { deploy_request_id?: string } }[] = [];
	await stubCloudApi(page);
	await page.route(`${CLOUD_API}/v1/ai-providers`, (route) =>
		fulfillJson(route, { providers: [SAVED, UNSAVED] }),
	);
	await page.route(`${DEPLOY_API}/v2/subscriptions/reusable?*`, (route) =>
		fulfillJson(route, { items: [], has_more: false, next_cursor: null }),
	);
	await page.route(`${DEPLOY_API}/v2/ai-providers/managed/models`, (route) =>
		fulfillJson(route, { models: [] }),
	);
	await page.route(`${DEPLOY_API}/v2/deployments/by-request/*/ai-provider-key`, (route) => {
		if (route.request().method() === "OPTIONS") {
			return route.fulfill({
				status: 204,
				headers: {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Allow-Methods": "PUT",
					"Access-Control-Allow-Headers": "Authorization, Content-Type",
				},
			});
		}
		escrows.push({
			path: new URL(route.request().url()).pathname,
			body: route.request().postDataJSON(),
		});
		return route.fulfill({
			status: refusal?.status ?? 204,
			headers: { "Access-Control-Allow-Origin": "*" },
			contentType: "application/json",
			body: refusal ? JSON.stringify({ code: refusal.code, status: refusal.status }) : "",
		});
	});
	page.on("request", (request) => {
		if (request.url() === `${DEPLOY_API}/v2/subscription/checkout` && request.method() === "POST") {
			starts.push(request.postDataJSON());
		}
	});
	await page.goto("/deploy");
	await expect(page.getByRole("heading", { name: "Deploy an Agent" })).toBeVisible();
	return { escrows, starts };
}

// Middle of the screen, clear of the fixed action bar.
const centre = (target: Locator) =>
	target.evaluate((node) => node.scrollIntoView({ block: "center" }));

async function expectNoSidewaysScroll(page: Page) {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
}

// The bar's one primary button: "Continue" for a card, "Pay & deploy" for the wallet.
const actionButton = (page: Page, name: "Continue" | "Pay & deploy") =>
	page.getByTestId("deploy-action-bar").getByRole("button", { name });

test("a saved key is used without being asked for", async ({ page }, testInfo) => {
	const errors = collectBrowserErrors(page);
	const { escrows, starts } = await openWizard(page);
	await page.getByRole("button", { name: /^Wallet balance Paid upfront/ }).click();

	await page.getByRole("button", { name: /Saved router/ }).click();
	const model = page.getByLabel("Model for this agent");
	await model.fill(MODEL);
	const line = page.getByText("Uses the key you saved for Saved router.");
	await expect(line).toBeVisible();
	await expect(page.locator("#agent-provider-key")).toHaveCount(0);
	await expectNoSidewaysScroll(page);
	await centre(line);
	await expect(line).toBeInViewport({ ratio: 1 });
	await page.screenshot({ path: testInfo.outputPath("saved-key.png") });

	await actionButton(page, "Pay & deploy").click();
	await expect.poll(() => starts.length).toBe(1);
	expect(escrows).toHaveLength(1);
	expect(escrows[0]?.body).toEqual({ saved_provider_id: SAVED.provider_id, model: MODEL });
	expect(escrows[0]?.path).toBe(
		`/v2/deployments/by-request/${starts[0]?.deploy_config.deploy_request_id}/ai-provider-key`,
	);
	expect(errors, errors.join(" | ")).toEqual([]);
});

test("a saved key that cannot be used buys nothing and says what to do", async ({
	page,
}, testInfo) => {
	const { escrows, starts } = await openWizard(page, { status: 409, code: "saved_key_missing" });
	await page.getByRole("button", { name: /Saved router/ }).click();
	await page.getByLabel("Model for this agent").fill(MODEL);

	await actionButton(page, "Continue").click();
	await expect(page.getByText("Your saved key can’t be used")).toBeVisible();
	await expect(
		page.getByText("Save the key again under AI Providers, then deploy. Nothing was charged."),
	).toBeVisible();
	await page.screenshot({
		path: testInfo.outputPath("saved-key-refused.png"),
		animations: "disabled",
	});
	await expect(actionButton(page, "Continue")).toBeEnabled();
	await expect(page.getByLabel("Model for this agent")).toHaveValue(MODEL);
	await expect(page.getByRole("button", { name: /Saved router/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	expect(escrows).toHaveLength(1);
	expect(starts).toHaveLength(0);
});

test("a typed key of the wrong shape is refused in its field", async ({ page }, testInfo) => {
	const { escrows } = await openWizard(page);
	await page.getByRole("button", { name: /Env router/ }).click();
	await page.getByLabel("Model for this agent").fill(MODEL);
	const key = page.getByLabel("API key for this agent");

	await key.fill("sk-or-wrong-shape-0000");
	await key.blur();
	const sentence = page.locator("#agent-provider-key-error");
	await expect(sentence).toHaveText("OpenRouter keys start with sk-or-v1-. Copy the whole key.");
	await expect(key).toHaveAttribute("aria-invalid", "true");
	await expect(key).toHaveAttribute("aria-describedby", /agent-provider-key-error/);
	await expect(actionButton(page, "Continue")).toBeDisabled();
	// The bar by the button names the same problem, not a missing key.
	const bar = page.getByTestId("deploy-action-bar");
	await expect(bar).toContainText("OpenRouter keys start with sk-or-v1-. Copy the whole key.");
	await expect(bar).not.toContainText("Enter your API key for this agent.");
	await expectNoSidewaysScroll(page);
	await centre(sentence);
	await expect(sentence).toBeInViewport({ ratio: 1 });
	await page.screenshot({ path: testInfo.outputPath("typed-key-refused.png") });

	await key.fill("sk-or-v1-fake with space");
	await expect(sentence).toHaveText("The key has a space or a strange character. Copy it again.");
	await expect(bar).toContainText("The key has a space or a strange character. Copy it again.");
	await expect(actionButton(page, "Continue")).toBeDisabled();

	await key.fill(FAKE_KEY);
	await expect(key).not.toHaveAttribute("aria-invalid", "true");
	await expect(actionButton(page, "Continue")).toBeEnabled();

	// The typed key does not outlive the choice it was typed for.
	await page.getByRole("button", { name: /Saved router/ }).click();
	await expect(page.locator("#agent-provider-key")).toHaveCount(0);
	await page.getByRole("button", { name: /Env router/ }).click();
	await expect(page.getByLabel("API key for this agent")).toHaveValue("");
	expect(escrows).toHaveLength(0);
});
