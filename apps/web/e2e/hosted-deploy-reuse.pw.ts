import { expect, type Page, type TestInfo, test } from "@playwright/test";
import type { DeployComponents } from "../../../packages/shared/src/api";
import { collectBrowserErrors, DEPLOY_API, fulfillJson, stubCloudApi } from "./hosted-fixtures";
import {
	basicPlan,
	fixtureAgentId,
	paidBasicDeployment,
	performancePlan,
	powerPlan,
	stubHostedApi,
} from "./hosted-stub-api";

type ReusableSubscription = DeployComponents["schemas"]["V2ComputeReusableSubscriptionItem"];

// Bought with the wallet: a purchase by mistake would take money at once, with no card form.
const paidBasic: ReusableSubscription = {
	subscription_id: "csub_basic",
	plan_slug: "compute_basic",
	billing_term_months: 1,
	funding_source: "wallet",
	status: "active",
	price_cents: 900,
	currency: "usd",
	current_period_end: "2099-09-12T12:00:00Z",
	entitled_until: "2099-09-12T12:00:00Z",
	cancel_at_period_end: false,
};
const paidPerformance: ReusableSubscription = {
	...paidBasic,
	subscription_id: "csub_performance",
	plan_slug: "compute_performance",
	price_cents: 1_900,
	current_period_end: "2099-12-12T12:00:00Z",
	entitled_until: "2099-12-12T12:00:00Z",
};
const created = { ...paidBasicDeployment, id: "hdep_created", name: "Created" };

const walletQuote: DeployComponents["schemas"]["V2ComputeSubscriptionQuoteResponse-Output"] = {
	plan_slug: "compute_basic",
	billing_term_months: 1,
	funding_source: "wallet",
	currency: "usd",
	term_price_cents: 900,
	preview_invoice_id: null,
	expires_at: "2099-09-12T12:00:00Z",
	debit_amount_usd: "9",
	balance_before_usd: "25",
	balance_after_usd: "16",
};

type Answer = { status: number; body: unknown };
const accepted: Answer = {
	status: 202,
	body: {
		name: "operations/create",
		metadata: { deploymentId: created.id },
		done: false,
	},
};
const refused: Answer = {
	status: 402,
	body: { title: "Payment required", status: 402, code: "payment_required", detail: "Refused." },
};

/** The deploy form over a reusable list the test can change, recording what it sends. */
async function openForm(
	page: Page,
	{ items, answers = [accepted] }: { items: ReusableSubscription[]; answers?: Answer[] },
) {
	const inventory = { items, status: 200, hold: null as Promise<void> | null };
	const creates: { compute_plan_slug?: string }[] = [];
	const checkouts: string[] = [];
	await stubCloudApi(page);
	await stubHostedApi(page, {
		checkoutRequests: checkouts,
		deployments: [created],
		plans: [basicPlan, performancePlan, powerPlan],
		// The one on the screen, and the one read again when the owner pays.
		subscriptionQuoteResponses: [walletQuote, walletQuote],
	});
	await page.route(`${DEPLOY_API}/v2/subscriptions/reusable?*`, async (route) => {
		await inventory.hold;
		return fulfillJson(
			route,
			inventory.status === 200
				? { items: inventory.items, has_more: false, next_cursor: null }
				: { detail: "Not today" },
			inventory.status,
		);
	});
	await page.route(`${DEPLOY_API}/v2/deployments`, (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		creates.push(route.request().postDataJSON());
		const answer = answers.shift() ?? accepted;
		return fulfillJson(route, answer.body, answer.status);
	});
	await page.goto("/deploy");
	await expect(page.getByRole("heading", { name: "Deploy an Agent" })).toBeVisible();
	await page.getByRole("button", { name: /^Configure inside agent/ }).click();
	return { inventory, creates, checkouts };
}

const bar = (page: Page) => page.getByTestId("deploy-action-bar");
const basicCard = (page: Page) => page.getByRole("button", { name: /^Sandbox .*Plan price/ });
const performanceCard = (page: Page) => page.getByRole("button", { name: /^Builder .*Plan price/ });
const tierIsFixed = (page: Page) => page.getByText(/^An agent stays on the tier you choose here\./);
const newCard = (page: Page) => page.getByRole("button", { name: /New paid subscription/ });

async function expectPicked(card: ReturnType<typeof basicCard>, value: "true" | "false") {
	await expect(card).toHaveAttribute("aria-pressed", value);
}

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	await newCard(page).evaluate((node) => node.scrollIntoView({ block: "center" }));
	await page.screenshot({ path: testInfo.outputPath(name), animations: "disabled" });
}

for (const viewport of [
	{ width: 1280, height: 900 },
	{ width: 390, height: 844 },
]) {
	test.describe(`at ${viewport.width} px`, () => {
		test.use({ viewport });

		test("a paid subscription with no agent is used, and nothing is bought", async ({
			page,
		}, testInfo) => {
			const errors = collectBrowserErrors(page);
			const { creates, checkouts } = await openForm(page, { items: [paidBasic] });

			await expectPicked(basicCard(page), "true");
			await expectPicked(newCard(page), "false");
			await expect(page.getByTestId("deploy-amount")).toHaveText("$0 due now");
			await expect(page.getByText("Payment method", { exact: true })).toHaveCount(0);
			// Nothing is chosen here: the subscription already has its tier.
			await expect(tierIsFixed(page)).toHaveCount(0);
			await screenshot(page, testInfo, `reuse-${viewport.width}.png`);

			await bar(page).getByRole("button", { name: "Deploy", exact: true }).click();
			await expect(page).toHaveURL(new RegExp(`/agents/${fixtureAgentId(created)}`));
			expect(creates).toHaveLength(1);
			expect(creates[0]).toMatchObject({ compute_plan_slug: "compute_basic" });
			expect(checkouts).toEqual([]);
			expect(errors, errors.join(" | ")).toEqual([]);
		});

		test("a subscription gone at submit leaves the owner to choose", async ({ page }, testInfo) => {
			const { inventory, creates, checkouts } = await openForm(page, {
				items: [paidBasic],
				answers: [refused],
			});
			await expectPicked(basicCard(page), "true");
			inventory.items = [];
			await bar(page).getByRole("button", { name: "Deploy", exact: true }).click();

			await expect(page.getByText("Subscription no longer available")).toBeVisible();
			await expect(basicCard(page)).toHaveCount(0);
			await expectPicked(newCard(page), "false");
			await expect(bar(page)).toContainText("Choose a subscription source.");
			await expect(bar(page).getByRole("button", { name: "Deploy", exact: true })).toBeDisabled();
			await screenshot(page, testInfo, `gone-${viewport.width}.png`);
			expect(creates).toHaveLength(1);
			expect(checkouts).toEqual([]);

			// Buying takes the owner's own click.
			await newCard(page).click();
			await expect(bar(page).getByRole("button", { name: "Continue" })).toBeEnabled();
		});
	});
}

test("the plan of the chosen subscription is the plan deployed", async ({ page }) => {
	const { creates, checkouts } = await openForm(page, { items: [paidPerformance, paidBasic] });
	// Paid furthest into the future.
	await expectPicked(performanceCard(page), "true");
	await expect(page.getByTestId("deploy-configuration-summary")).toContainText("Builder plan");
	await bar(page).getByRole("button", { name: "Deploy", exact: true }).click();
	await expect.poll(() => creates.length).toBe(1);
	expect(creates[0]).toMatchObject({ compute_plan_slug: "compute_performance" });
	expect(checkouts).toEqual([]);
});

test("the subscription the owner picks is used, and a refetch leaves it picked", async ({
	page,
}) => {
	const { inventory, creates, checkouts } = await openForm(page, {
		items: [paidPerformance, paidBasic],
	});
	await basicCard(page).click();
	inventory.items = [{ ...paidPerformance, entitled_until: "2099-12-31T12:00:00Z" }, paidBasic];
	// The list is stale after 30 s; coming back to the tab then reads it again.
	await page.clock.install();
	await page.clock.fastForward(31_000);
	const refetched = page.waitForResponse(`${DEPLOY_API}/v2/subscriptions/reusable?*`);
	await page.evaluate(() =>
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
	);
	await refetched;
	await expectPicked(basicCard(page), "true");
	await bar(page).getByRole("button", { name: "Deploy", exact: true }).click();
	await expect.poll(() => creates.length + checkouts.length).toBe(1);
	expect(checkouts).toEqual([]);
	expect(creates[0]).toMatchObject({ compute_plan_slug: "compute_basic" });
});

test("a new subscription is bought only when the owner picks it", async ({ page }) => {
	const { creates, checkouts } = await openForm(page, { items: [paidBasic] });
	await newCard(page).click();
	await expect(tierIsFixed(page)).toBeVisible();
	await page.getByRole("button", { name: /^Wallet balance Paid upfront/ }).click();
	await bar(page).getByRole("button", { name: "Pay & deploy" }).click();
	await expect.poll(() => checkouts.length).toBe(1);
	expect(JSON.parse(checkouts[0] ?? "{}")).toMatchObject({
		funding_source: "wallet",
		subscription_selection: { mode: "new" },
	});
	expect(creates).toEqual([]);
});

test("a subscription that is ending is offered, not chosen", async ({ page }) => {
	await openForm(page, {
		items: [{ ...paidBasic, status: "canceling", cancel_at_period_end: true }],
	});
	await expectPicked(basicCard(page), "false");
	await expectPicked(newCard(page), "false");
	await expect(bar(page).getByRole("button", { name: "Deploy", exact: true })).toBeDisabled();
	await basicCard(page).click();
	await expect(page.getByTestId("deploy-amount")).toHaveText("$0 due now");
	await expect(bar(page).getByRole("button", { name: "Deploy", exact: true })).toBeEnabled();
});

test("nothing is chosen or bought while the list loads or after it fails", async ({ page }) => {
	let release = () => {};
	const { inventory, checkouts } = await openForm(page, { items: [] });
	inventory.hold = new Promise((resolve) => {
		release = resolve;
	});
	await page.reload();
	await expect(page.getByText("Checking compute availability…")).toBeVisible();
	await expect(bar(page)).toContainText("Checking reusable subscriptions.");
	await expect(bar(page).getByRole("button", { name: "Deploy", exact: true })).toBeDisabled();
	await expect(page.getByText("Payment method", { exact: true })).toHaveCount(0);

	inventory.status = 403;
	release();
	inventory.hold = null;
	await expect(page.getByText("Couldn’t load reusable subscriptions")).toBeVisible();
	await expect(bar(page)).toContainText("Retry loading reusable subscriptions above.");
	await expect(bar(page).getByRole("button", { name: "Deploy", exact: true })).toBeDisabled();
	expect(checkouts).toEqual([]);
});

test("leaving the untouched form asks nothing; another choice is a change", async ({ page }) => {
	await openForm(page, { items: [paidBasic] });
	await page.reload();
	await expectPicked(basicCard(page), "true");
	const settings = page.getByRole("button", { name: "Settings", exact: true });
	await settings.click();
	await expect(page.getByTestId("settings-dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("settings-dialog")).toHaveCount(0);

	await newCard(page).click();
	await page.getByRole("link", { name: "Agents", exact: true }).first().click();
	await expect(page.getByRole("alertdialog", { name: "Discard unsaved changes?" })).toBeVisible();
});
