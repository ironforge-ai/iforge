import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { collectBrowserErrors, DEPLOY_API, stubCloudApi } from "./hosted-fixtures";

async function clearFreeDeployments(request: APIRequestContext) {
	const response = await request.get(`${DEPLOY_API}/v2/deployments`);
	expect(response.ok()).toBeTruthy();
	const deployments = (await response.json()) as Array<{
		id: string;
		config_info?: { compute_plan_slug?: string | null } | null;
	}>;
	await Promise.all(
		deployments
			.filter((deployment) => deployment.config_info?.compute_plan_slug === "compute_basic")
			.map((deployment) => request.delete(`${DEPLOY_API}/v2/deployments/${deployment.id}`)),
	);
}
type CatalogPlan = { slug: string; offers: unknown[] };

/** The deploy form over the mock's catalog, which `catalog` may change before the form reads it. */
async function openDeployForm(
	page: Page,
	catalog: (plans: CatalogPlan[]) => CatalogPlan[] = (plans) => plans,
) {
	await stubCloudApi(page);
	// The wizard blocks submission until the managed model catalog loads; the
	// mock deploy API has no such endpoint, so stub a minimal catalog here.
	await page.route(`${DEPLOY_API}/v2/ai-providers/managed/models`, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				models: [
					{
						id: "gpt-5.6-luna",
						display_name: "GPT-5.6 Luna",
						provider_id: "openai-codex",
						is_default: true,
						is_featured: true,
						description: "Low cost for routine work.",
						capabilities: { vision: false, reasoning: false },
					},
					{
						id: "gpt-5.6-sol",
						display_name: "GPT-5.6 Sol",
						provider_id: "openai-codex",
						is_default: false,
						is_featured: true,
						capabilities: { vision: false, reasoning: false },
					},
				],
			}),
		});
	});
	await page.route(`${DEPLOY_API}/v2/subscriptions/reusable?*`, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ items: [], has_more: false, next_cursor: null }),
		});
	});
	// Read by the agent page after the deploy; the mock has no such endpoint either.
	await page.route(`${DEPLOY_API}/v2/deployments/*/workspace-skills`, async (route) => {
		const deploymentId = new URL(route.request().url()).pathname.split("/")[3];
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				deployment_id: deploymentId,
				deployment_resource_version: "rv-workspace-skills",
				manifest_generation: 1,
				items: [],
			}),
		});
	});
	await page.route(`${DEPLOY_API}/v2/subscription/plans`, async (route) => {
		const response = await route.fetch();
		const plans = (await response.json()) as CatalogPlan[];
		await route.fulfill({ response, json: catalog(plans) });
	});
	await page.goto("/deploy");
	await expect(page.getByRole("heading", { name: "Deploy an Agent" })).toBeVisible();
}

/** The tier cards, in the order the form shows them. */
const tierCards = (page: Page) =>
	page.getByRole("button", { name: /^(Starter|Builder|Power) .*vCPU/ });
const tierCard = (page: Page, tier: string) =>
	page.getByRole("button", { name: new RegExp(`^${tier} .*vCPU`) });
const tierIsFixed = (page: Page) =>
	page.getByText(
		"An agent stays on the tier you choose here. To change tier later, delete the agent and deploy a new one.",
		{ exact: true },
	);

/** How many cards stand side by side in the first row. */
async function columns(page: Page) {
	const tops = await tierCards(page).evaluateAll((cards) =>
		cards.map((card) => Math.round(card.getBoundingClientRect().top)),
	);
	return tops.filter((top) => top === tops[0]).length;
}

test("deploy wizard sells three tiers, and a Power agent is bought and opened", async ({
	page,
	request,
}) => {
	await clearFreeDeployments(request);
	const errors = collectBrowserErrors(page);
	await openDeployForm(page);

	const deployWizard = page.locator("main");
	await deployWizard.getByRole("button", { name: /OpenClaw/i }).click();
	await expect(deployWizard.getByRole("button", { name: /OpenClaw/i })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(deployWizard.getByRole("button", { name: /Hermes/i })).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	// The free Starter slot is withdrawn (FREE_TIER_OFFERED), so a first agent is a paid one.
	await expect(tierCards(page)).toHaveText([/^Starter/, /^Builder/, /^Power/]);
	await expect(tierCard(page, "Starter")).toHaveAttribute("aria-pressed", "true");
	await expect(tierCard(page, "Starter")).toContainText("1 vCPU · 2 GB RAM · 20 GB storage");
	await expect(tierCard(page, "Builder")).toContainText("4 vCPU · 8 GB RAM · 80 GB storage");
	await expect(tierCard(page, "Power")).toContainText("8 vCPU · 16 GB RAM · 120 GB storage");
	await expect(page.getByRole("button", { name: /Starter plan/ })).toHaveCount(0);

	await expect(tierIsFixed(page)).toBeVisible();

	await page.getByRole("tab", { name: /^Annual/ }).click();
	for (const [slug, price, monthly, saving] of [
		["compute_basic", "$86.40/yr", "$7.20/mo", "save $21.60"],
		["compute_performance", "$190.00/yr", "$15.83/mo", "save $38.00"],
		["compute_power", "$278.40/yr", "$23.20/mo", "save $69.60"],
	]) {
		const block = page.getByTestId(`compute-${slug}-price`);
		await expect(block).toContainText(price);
		await expect(block).toContainText(monthly);
		await expect(block).toContainText(saving);
	}
	// A year of Power is more than the mock's wallet holds, a month is not.
	await page.getByRole("tab", { name: "Monthly" }).click();
	await tierCard(page, "Power").click();
	await expect(tierCard(page, "Power")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("deploy-configuration-summary")).toContainText("Power plan");
	await expect(tierIsFixed(page)).toBeVisible();
	await deployWizard.getByRole("button", { name: /^Wallet balance Paid upfront/ }).click();

	const models = page.getByTestId("managed-model-controls");
	await models.getByRole("button", { name: /^GPT-5.6 Sol/ }).click();
	await expect(models.getByRole("button", { name: /^GPT-5.6 Sol/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);

	const checkoutResponse = page.waitForResponse(
		(response) =>
			response.url() === `${DEPLOY_API}/v2/subscription/checkout` &&
			response.request().method() === "POST",
	);
	await page.getByTestId("deploy-action-bar").getByRole("button", { name: "Pay & deploy" }).click();
	// What goes on the wire: the tier and the term. The price is the server's own quote.
	expect((await checkoutResponse).request().postDataJSON()).toMatchObject({
		plan_slug: "compute_power",
		billing_term_months: 1,
		funding_source: "wallet",
		quote: { plan_slug: "compute_power", term_price_cents: 2900 },
		deploy_config: {
			compute_plan_slug: "compute_power",
			runtime: "openclaw",
			primary_model: { provider_id: "clawdi", model: "gpt-5.6-sol" },
		},
	});

	await expect(page).toHaveURL(
		/\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	);
	// The mock activates a wallet checkout at once, so its agent is already running.
	const compute = page.locator('[data-overview-status="compute"]');
	await expect(compute).toContainText("Running");
	await expect(compute).toContainText("Power plan");

	await page.goto("/deploy");
	await expect(page.getByRole("heading", { name: "Deploy an Agent" })).toBeVisible();
	await expect(page.getByRole("button", { name: /Starter plan/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /New paid subscription/ })).toHaveCount(0);
	await expect(page.getByText("Payment method", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: /Card subscription/ })).toBeVisible();

	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(page.getByTestId("settings-dialog")).toBeVisible();
	await expect(page.getByRole("alertdialog", { name: "Discard unsaved changes?" })).toHaveCount(0);
	expect(errors, `deploy flow: ${errors.join(" | ")}`).toEqual([]);
});

test("a tier the catalog does not sell is not shown", async ({ page }) => {
	const errors = collectBrowserErrors(page);
	await openDeployForm(page, (plans) => plans.filter((plan) => plan.slug !== "compute_power"));
	await expect(tierCards(page)).toHaveText([/^Starter/, /^Builder/]);
	await expect.poll(() => columns(page)).toBe(2);
	await tierCard(page, "Builder").click();
	await expect(tierCard(page, "Builder")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("deploy-configuration-summary")).toContainText("Builder plan");
	await expect(
		page.getByTestId("deploy-action-bar").getByRole("button", { name: "Continue" }),
	).toBeEnabled();
	expect(errors, errors.join(" | ")).toEqual([]);
});

test("a chosen tier that leaves the catalog is said to be gone, and is never replaced", async ({
	page,
}) => {
	await page.clock.install();
	let powerOnSale = true;
	const checkouts: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/v2/subscription/checkout")) checkouts.push(request.url());
	});
	await openDeployForm(page, (plans) =>
		powerOnSale ? plans : plans.filter((plan) => plan.slug !== "compute_power"),
	);
	await tierCard(page, "Power").click();
	await page
		.locator("main")
		.getByRole("button", { name: /^Wallet balance Paid upfront/ })
		.click();
	const bar = page.getByTestId("deploy-action-bar");
	await expect(bar.getByRole("button", { name: "Pay & deploy" })).toBeEnabled();

	powerOnSale = false;
	await page.clock.fastForward("06:00");
	await page.evaluate(() =>
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
	);
	await expect(tierCards(page)).toHaveText([/^Starter/, /^Builder/]);
	await expect(
		page.getByText("Power is no longer available. Choose another plan.", { exact: true }),
	).toBeVisible();
	for (const tier of ["Starter", "Builder"])
		await expect(tierCard(page, tier)).toHaveAttribute("aria-pressed", "false");
	await expect(bar.getByRole("button", { name: "Deploy", exact: true })).toBeDisabled();
	await expect(page.getByTestId("deploy-amount")).toHaveCount(0);

	await tierCard(page, "Builder").click();
	await expect(tierCard(page, "Builder")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByText(/is no longer available/)).toHaveCount(0);
	await expect(bar.getByRole("button", { name: "Pay & deploy" })).toBeEnabled();
	expect(checkouts).toEqual([]);
});

test("a tier with no offer for sale is disabled and says so", async ({ page }) => {
	await openDeployForm(page, (plans) =>
		plans.map((plan) => (plan.slug === "compute_basic" ? { ...plan, offers: [] } : plan)),
	);
	await expect(tierCard(page, "Starter")).toBeDisabled();
	await expect(tierCard(page, "Starter")).toContainText("Unavailable");
	await expect(page.getByRole("alert")).toContainText(
		"Paid Starter checkout isn’t available. Retry plans or choose Builder.",
	);
	await expect(tierCard(page, "Builder")).toBeEnabled();
});

test("with no Starter for sale the first tier offered is selected", async ({ page }) => {
	await openDeployForm(page, (plans) => plans.filter((plan) => plan.slug !== "compute_basic"));
	await expect(tierCards(page)).toHaveText([/^Builder/, /^Power/]);
	await expect(tierCard(page, "Builder")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("deploy-configuration-summary")).toContainText("Builder plan");
});

test("a catalog with no plan says so, and reloading it brings the cards back", async ({ page }) => {
	let onSale = false;
	await openDeployForm(page, (plans) => (onSale ? plans : []));
	await expect(page.getByText("No compute plans are available right now")).toBeVisible();
	await expect(page.getByText("Reload the plans, or try again in a few minutes.")).toBeVisible();
	await expect(tierCards(page)).toHaveCount(0);
	await expect(page.getByRole("tab", { name: /^Annual/ })).toHaveCount(0);
	await expect(page.getByText("Couldn't load compute plans")).toHaveCount(0);
	await expect(
		page.getByTestId("deploy-action-bar").getByRole("button", { name: "Deploy", exact: true }),
	).toBeDisabled();

	onSale = true;
	await page.getByRole("button", { name: "Reload plans" }).click();
	await expect(tierCards(page)).toHaveCount(3);
	await expect(page.getByText("No compute plans are available right now")).toHaveCount(0);
});

for (const { width, height, perRow } of [
	{ width: 1280, height: 900, perRow: 3 },
	// The narrowest window with three side by side, where a card has the least room.
	{ width: 1240, height: 900, perRow: 3 },
	{ width: 390, height: 844, perRow: 1 },
]) {
	test.describe(`at ${width} px`, () => {
		test.use({ viewport: { width, height } });

		test("the three cards show every figure", async ({ page }, testInfo) => {
			await openDeployForm(page);
			await page.getByRole("tab", { name: /^Annual/ }).click();
			await expect(tierIsFixed(page)).toBeVisible();
			expect(await columns(page)).toBe(perRow);
			// Nothing is cut off: no name is truncated, no card or page scrolls sideways.
			const clipped = await tierCards(page).evaluateAll((cards) =>
				cards.flatMap((card) =>
					[card, ...card.querySelectorAll("*")]
						.filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth)
						.map((node) => node.textContent),
				),
			);
			expect(clipped).toEqual([]);
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			);
			expect(overflow).toBeLessThanOrEqual(0);
			await tierIsFixed(page).evaluate((node) => node.scrollIntoView({ block: "center" }));
			await page.screenshot({
				path: testInfo.outputPath(`tiers-${width}.png`),
				animations: "disabled",
			});
		});
	});
}
