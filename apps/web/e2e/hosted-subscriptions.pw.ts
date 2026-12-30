import type { DeployComponents } from "@iforge/shared/api";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	basicPlan,
	cancelPendingBasicDeployment,
	cardPastDueDeployment,
	collectBrowserErrors,
	fixtureAgentId,
	gotoHostedAgentSettings,
	gotoHostedSettingsDialog,
	includedBasicDeployment,
	mutationDeploymentReadFixture,
	paidBasicDeployment,
	performancePlan,
	planChangeQuoteResponse,
	planChangeResponse,
	powerPlan,
	sharedLegacyCloudAgent,
	stubHostedApi,
	terminalFallbackDeployment,
	walletActiveDeployment,
} from "./hosted-stub-api";

type Subscription = DeployComponents["schemas"]["V2ComputeSubscriptionListItem"];
type ReusableSubscription = DeployComponents["schemas"]["V2ComputeReusableSubscriptionItem"];

const longAgentName =
	"Production research agent with an intentionally long name for compact subscription layouts";
const testAvatarUrl =
	"data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%3E%3Crect%20width%3D%2224%22%20height%3D%2224%22%20fill%3D%22%230f766e%22%2F%3E%3C%2Fsvg%3E";

const activeEnvironmentId = "11111111-1111-4111-8111-111111111111";
const cancelingEnvironmentId = "22222222-2222-4222-8222-222222222222";
const paidEnvironmentId = "33333333-3333-4333-8333-333333333333";
const pastDueEnvironmentId = "44444444-4444-4444-8444-444444444444";
const includedEnvironmentId = "55555555-5555-4555-8555-555555555555";
const endedEnvironmentId = "66666666-6666-4666-8666-666666666666";
const accountActiveDeployment = {
	...paidBasicDeployment,
	id: "hdep_active",
	agent_id: activeEnvironmentId,
	name: "Account active deployment",
	config_info: {
		...paidBasicDeployment.config_info,
		clawdi_cloud_environments: { hermes: activeEnvironmentId },
	},
};
const accountCancelingDeployment = {
	...cancelPendingBasicDeployment,
	id: "hdep_canceling",
	agent_id: cancelingEnvironmentId,
	name: "Account canceling deployment",
	config_info: {
		...cancelPendingBasicDeployment.config_info,
		clawdi_cloud_environments: { hermes: cancelingEnvironmentId },
	},
};
const accountPastDueDeployment = {
	...walletActiveDeployment,
	id: "hdep_past_due",
	agent_id: pastDueEnvironmentId,
	name: "Account past due deployment",
	config_info: {
		...walletActiveDeployment.config_info,
		clawdi_cloud_environments: { hermes: pastDueEnvironmentId },
	},
};
const accountIncludedDeployment = {
	...includedBasicDeployment,
	agent_id: includedEnvironmentId,
	config_info: {
		...includedBasicDeployment.config_info,
		clawdi_cloud_environments: { hermes: includedEnvironmentId },
	},
};
const accountEndedDeployment = {
	...paidBasicDeployment,
	id: "hdep_ended_second",
	agent_id: endedEnvironmentId,
	name: "Ended subscription agent",
};
const ineligibleIncludedDeployment = {
	...includedBasicDeployment,
	id: "hdep_included_ineligible",
	name: "Included Basic temporarily unavailable",
	status: "starting",
	upgrade_available: false,
	upgrade_eligibility: {
		eligible: false,
		reason: "deployment_must_be_running_or_stopped",
	},
};
const accountCloudAgents = [
	{
		...sharedLegacyCloudAgent,
		id: activeEnvironmentId,
		name: "account-active",
		default_name: "Account active",
		display_name: longAgentName,
		avatar_url: testAvatarUrl,
	},
	{
		...sharedLegacyCloudAgent,
		id: cancelingEnvironmentId,
		name: "account-canceling",
		default_name: "Canceling agent",
		display_name: null,
	},
	{
		...sharedLegacyCloudAgent,
		id: pastDueEnvironmentId,
		name: "account-past-due",
		default_name: "Past due agent",
		display_name: null,
	},
	{
		...sharedLegacyCloudAgent,
		id: includedEnvironmentId,
		name: "account-included",
		default_name: "Included agent",
		display_name: null,
	},
];

function subscription(
	subscriptionId: string,
	status: Subscription["status"],
	overrides: Partial<Subscription> = {},
): Subscription {
	return {
		subscription_id: subscriptionId,
		subscription_kind: "paid",
		plan_slug: "compute_performance",
		funding_source: "stripe",
		status,
		lifecycle_status: status === "canceling" ? "active" : status,
		actions: {
			cancel: status === "active" || status === "past_due" ? "cancel_at_period_end" : null,
			resume: status === "canceling",
			command_state: null,
		},
		price_cents: 19_000,
		currency: "usd",
		billing_term_months: 12,
		current_period_end: "2099-08-12T12:00:00Z",
		cancel_at_period_end: false,
		deployment_id: `hdep_${subscriptionId}`,
		agent_name: subscriptionId,
		is_orphan: false,
		payment_state: "ok",
		latest_failed_invoice_hosted_url: null,
		next_payment_attempt_at: null,
		recovery_action: null,
		pending_plan_slug: null,
		...overrides,
	};
}

function reusableSubscription(
	subscriptionId: string,
	overrides: Partial<ReusableSubscription> = {},
): ReusableSubscription {
	return {
		subscription_id: subscriptionId,
		plan_slug: "compute_basic",
		billing_term_months: 1,
		funding_source: "stripe",
		status: "active",
		price_cents: 900,
		currency: "usd",
		current_period_end: "2099-09-12T12:00:00Z",
		entitled_until: "2099-09-12T12:00:00Z",
		cancel_at_period_end: false,
		...overrides,
	};
}

async function expectCardsFit(container: Locator) {
	const metrics = await container
		.locator('[data-slot="compute-subscription-card"]')
		.evaluateAll((cards) =>
			cards.map((card) => {
				const box = card.getBoundingClientRect();
				const meta = card.querySelector<HTMLElement>('[data-slot="compute-subscription-meta"]');
				const action = card.querySelector<HTMLElement>(
					'[data-slot="compute-subscription-actions"]',
				);
				const metaBox = meta?.getBoundingClientRect();
				const metaItemBoxes = Array.from(meta?.children ?? []).map((item) =>
					item.getBoundingClientRect().toJSON(),
				);
				const actionRect = action?.getBoundingClientRect();
				const actionBox = actionRect && actionRect.height > 0 ? actionRect : null;
				const actionItemBoxes = Array.from(
					card.querySelectorAll<HTMLElement>(
						'[data-slot="compute-subscription-actions"] button, [data-slot="compute-subscription-actions"] a',
					),
				).map((item) => item.getBoundingClientRect().toJSON());
				return {
					clientWidth: card.clientWidth,
					scrollWidth: card.scrollWidth,
					box: box.toJSON(),
					metaBox: metaBox?.toJSON() ?? null,
					metaItemBoxes,
					actionBox: actionBox?.toJSON() ?? null,
					actionItemBoxes,
				};
			}),
		);

	expect(metrics).not.toHaveLength(0);
	for (const metric of metrics) {
		expect(metric.scrollWidth).toBeLessThanOrEqual(metric.clientWidth + 1);
		if (metric.metaBox) {
			for (const itemBox of metric.metaItemBoxes) {
				expect(itemBox.x).toBeGreaterThanOrEqual(metric.metaBox.x - 1);
				expect(itemBox.right).toBeLessThanOrEqual(metric.metaBox.right + 1);
			}
			for (let index = 1; index < metric.metaItemBoxes.length; index += 1) {
				const previous = metric.metaItemBoxes[index - 1];
				const current = metric.metaItemBoxes[index];
				if (!previous || !current) continue;
				const overlapWidth =
					Math.min(previous.right, current.right) - Math.max(previous.left, current.left);
				const overlapHeight =
					Math.min(previous.bottom, current.bottom) - Math.max(previous.top, current.top);
				expect(overlapWidth <= 0 || overlapHeight <= 0).toBe(true);
			}
		}
		if (metric.actionBox) {
			expect(metric.actionBox.x).toBeGreaterThanOrEqual(metric.box.x - 1);
			expect(metric.actionBox.x + metric.actionBox.width).toBeLessThanOrEqual(
				metric.box.x + metric.box.width + 1,
			);
			expect(metric.actionBox.y).toBeGreaterThanOrEqual(metric.box.y - 1);
			for (const itemBox of metric.actionItemBoxes) {
				expect(itemBox.x).toBeGreaterThanOrEqual(metric.actionBox.x - 1);
				expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(
					metric.actionBox.x + metric.actionBox.width + 1,
				);
			}
			for (let index = 1; index < metric.actionItemBoxes.length; index += 1) {
				const previous = metric.actionItemBoxes[index - 1];
				const current = metric.actionItemBoxes[index];
				if (!previous || !current) continue;
				const overlapWidth =
					Math.min(previous.right, current.right) - Math.max(previous.left, current.left);
				const overlapHeight =
					Math.min(previous.bottom, current.bottom) - Math.max(previous.top, current.top);
				expect(overlapWidth <= 0 || overlapHeight <= 0).toBe(true);
			}
		}
	}
}

async function expectNoHorizontalOverflow(page: Page) {
	const metrics = await page.evaluate(() => ({
		clientWidth: document.documentElement.clientWidth,
		scrollWidth: document.documentElement.scrollWidth,
	}));
	expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
}

async function gotoSubscriptionAction(page: Page, action: "start_new") {
	const url = new URL(page.url());
	url.searchParams.set("subscription_action", action);
	await page.goto(url.toString());
}

async function expectAgentSettingsSectionsFit(page: Page) {
	const main = page.locator("main");
	const sectionNames = [
		"Name",
		"Avatar",
		"Language & timezone",
		"Compute plan",
		"Agent controls",
		"Danger zone",
	];
	await Promise.all(
		sectionNames.map(async (name) => {
			const section = main
				.getByRole("heading", { name, exact: true })
				.locator("xpath=ancestor::section[1]");
			await expect(section).toBeVisible();
			const overflow = await section.evaluate((element) => ({
				clientWidth: element.clientWidth,
				scrollWidth: element.scrollWidth,
			}));
			expect(overflow.scrollWidth, `${name} section overflow`).toBeLessThanOrEqual(
				overflow.clientWidth + 1,
			);
		}),
	);
}

async function openSubscriptions(page: Page) {
	return gotoHostedSettingsDialog(page, "billing-plan");
}

test("subscription cards preserve pagination and reveal loaded history", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const errors = collectBrowserErrors(page);
	const fixPaymentRequests: string[] = [];
	const scheduledPlanCancellationRequests: string[] = [];
	await stubHostedApi(page, {
		deployments: [
			accountActiveDeployment,
			accountIncludedDeployment,
			accountPastDueDeployment,
			accountCancelingDeployment,
			accountEndedDeployment,
		],
		cloudAgents: accountCloudAgents,
		plans: [basicPlan, performancePlan],
		fixPaymentRequests,
		scheduledPlanCancellationRequests,
		reusableSubscriptionPages: {
			initial: {
				items: [
					reusableSubscription("reusable_active", {
						plan_slug: "compute_performance",
						funding_source: "wallet",
						price_cents: 1_000,
					}),
				],
				has_more: false,
				next_cursor: null,
			},
		},
		subscriptionPages: {
			initial: {
				items: [],
				has_more: true,
				next_cursor: "history-page",
			},
			"history-page": {
				items: [
					subscription("ended_first", "canceled", {
						current_period_end: "2025-08-12T12:00:00Z",
						agent_name: "Former deleted agent",
						deployment_id: "hdep_ended_first_deleted",
						is_orphan: true,
						recovery_action: "start_new",
					}),
				],
				has_more: true,
				next_cursor: "current-page",
			},
			"current-page": {
				items: [
					subscription("active", "active", { agent_name: longAgentName }),
					subscription("included", "active", {
						subscription_kind: "included_basic",
						plan_slug: "compute_basic",
						funding_source: null,
						price_cents: 0,
						billing_term_months: 1,
						agent_name: "Included agent",
					}),
					subscription("reusable_active", "active", {
						funding_source: "wallet",
						price_cents: 1_000,
						billing_term_months: 1,
						deployment_id: "hdep_deleted_stale_projection",
						agent_name: "Stale deleted agent",
						is_orphan: true,
					}),
					subscription("past_due", "past_due", {
						plan_slug: "compute_basic",
						funding_source: "wallet",
						price_cents: 900,
						billing_term_months: 1,
						agent_name: "Past due agent",
						payment_state: "past_due",
						next_payment_attempt_at: "2099-08-10T12:00:00Z",
						recovery_action: "top_up",
					}),
					subscription("orphan_past_due", "past_due", {
						deployment_id: null,
						agent_name: null,
						is_orphan: true,
						payment_state: "requires_action",
						recovery_action: "fix_payment",
					}),
					subscription("csub_canceling", "canceling", {
						cancel_at_period_end: true,
						current_period_end: "2025-08-12T12:00:00Z",
						deployment_id: "hdep_canceling",
						agent_name: "Canceling agent",
						pending_plan_slug: "compute_basic",
					}),
					subscription("ended_second", "canceled", {
						current_period_end: "2099-09-11T12:00:00Z",
						recovery_action: "start_new",
					}),
				],
				has_more: false,
				next_cursor: null,
			},
		},
	});

	const dialog = await openSubscriptions(page);
	await expect(dialog.getByText("No current subscriptions", { exact: true })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Load more" })).toBeVisible();
	await expect(dialog.getByRole("button", { name: /Show history/ })).toHaveCount(0);
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(0);

	await dialog.getByRole("button", { name: "Load more" }).click();
	await expect(dialog.getByText("No current subscriptions", { exact: true })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Load more" })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Show history (1)" })).toBeVisible();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(0);

	await dialog.getByRole("button", { name: "Load more" }).click();
	const activeIdentity = dialog
		.locator('[data-slot="compute-subscription-identity"] a')
		.filter({ has: page.locator(`span[title="${longAgentName}"]`) });
	await expect(activeIdentity).toBeVisible();
	await expect(activeIdentity.locator("span[title]")).toHaveAttribute("title", longAgentName);
	await expect(dialog.getByText("Canceling agent", { exact: true })).toBeVisible();
	await expect(dialog.getByText("Active", { exact: true })).toHaveCount(3);
	await expect(dialog.getByText("Canceling", { exact: true })).toBeVisible();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(6);
	await expect(dialog.getByRole("button", { name: "Manage", exact: true })).toHaveCount(2);
	await expect(dialog.getByRole("button", { name: "Upgrade", exact: true })).toHaveCount(1);
	await expect(dialog.getByRole("button", { name: "Cancel scheduled change" })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Show history (2)" })).toBeVisible();
	const currentCards = dialog.locator('[data-slot="compute-subscription-card"]');
	const activeCard = currentCards.nth(0);
	const includedCard = currentCards.nth(1);
	const availableCard = currentCards.nth(2);
	const pastDueCard = currentCards.nth(3);
	const orphanPastDueCard = currentCards.nth(4);
	const cancelingCard = currentCards.nth(5);
	await expect(activeCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();
	await expect(activeCard.locator("h4")).toHaveText("Builder plan");
	await expect(activeCard.getByText("Used by", { exact: true })).toBeVisible();
	await expect(activeCard.locator('[data-slot="compute-subscription-identity"] a')).toBeVisible();
	await expect(activeCard.locator("span[title]")).toHaveAttribute("title", longAgentName);
	await expect(activeCard.locator('[data-slot="compute-subscription-identity"] a')).toHaveAttribute(
		"href",
		new RegExp(`/agents/${activeEnvironmentId}/settings\\?.*settings=billing-plan`),
	);
	await expect(activeCard.getByText("Card", { exact: true })).toBeVisible();
	await expect(activeCard.getByText("$190.00/yr", { exact: true })).toBeVisible();
	await expect(includedCard.locator("h4")).toHaveText("Sandbox plan");
	await expect(includedCard.getByText("Free", { exact: true })).toBeVisible();
	await expect(includedCard.getByText("Included agent", { exact: true })).toBeVisible();
	const includedUpgrade = includedCard.getByRole("button", { name: "Upgrade", exact: true });
	await expect(includedUpgrade).toBeEnabled();
	await expect(includedCard.getByRole("button")).toHaveCount(1);
	await expect(includedCard.getByRole("button", { name: "Cancel subscription" })).toHaveCount(0);
	await expect(availableCard.getByText("Available for a new agent", { exact: true })).toBeVisible();
	await expect(availableCard.getByText("Stale deleted agent", { exact: true })).toHaveCount(0);
	await expect(availableCard.getByText("Used by", { exact: true })).toHaveCount(0);
	await expect(availableCard.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	await expect(availableCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();
	await expect(pastDueCard.getByText("Past due", { exact: true })).toBeVisible();
	await expect(pastDueCard.getByText("Retries Aug 10, 2099", { exact: true })).toBeVisible();
	const pastDueManage = pastDueCard.getByRole("button", { name: "Manage", exact: true });
	await expect(pastDueManage).toBeEnabled();
	await expect(pastDueCard.getByRole("button", { name: "Top up", exact: true })).toBeVisible();
	await expect(pastDueCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();
	// No deployment recorded on the subscription: neutral copy, never a deletion claim.
	await expect(orphanPastDueCard.getByText("No agent", { exact: true })).toBeVisible();
	await expect(orphanPastDueCard.getByText("Deleted agent", { exact: true })).toHaveCount(0);
	const orphanFixPayment = orphanPastDueCard.getByRole("button", { name: "Fix payment" });
	await expect(orphanFixPayment).toBeEnabled();
	await orphanFixPayment.click();
	await expect.poll(() => fixPaymentRequests.map((body) => JSON.parse(body))).toEqual([{}]);
	await expect(
		orphanPastDueCard.getByRole("button", { name: "Cancel subscription" }),
	).toBeVisible();
	await expect(cancelingCard.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	const cancelScheduledAccount = cancelingCard.getByRole("button", {
		name: "Cancel scheduled change",
	});
	await expect(cancelScheduledAccount).toBeEnabled();
	await expect(cancelingCard.getByRole("button", { name: "Keep subscription" })).toHaveCount(0);
	await cancelScheduledAccount.click();
	await expect
		.poll(() => scheduledPlanCancellationRequests.map((body) => JSON.parse(body)))
		.toEqual([{ subscription_id: "csub_canceling" }]);
	await expect(
		page.locator("[data-sonner-toast]").filter({ hasText: "Scheduled plan change canceled" }),
	).toBeVisible();
	const currentStatuses = await currentCards.evaluateAll((cards) =>
		cards.map((card) => card.getAttribute("data-subscription-status")),
	);
	expect(currentStatuses).toEqual([
		"active",
		"active",
		"active",
		"past-due",
		"payment-action-required",
		"canceling",
	]);
	await expectCardsFit(dialog);

	await includedUpgrade.click();
	const upgradeDialog = page.getByRole("dialog", { name: "Change compute subscription" });
	await expect(upgradeDialog).toBeVisible();
	await expect(
		upgradeDialog.getByRole("group", { name: "Subscription management mode" }),
	).toHaveCount(0);
	await expect(upgradeDialog.getByLabel("Compute plan")).toHaveText(/Builder/);
	await expect(upgradeDialog.getByLabel("Payment source")).toBeVisible();
	await upgradeDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(upgradeDialog).toBeHidden();
	await expect(dialog).toBeVisible();

	await dialog.getByRole("button", { name: "Show history (2)" }).click();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(8);
	await expect(dialog.getByText("Ended", { exact: true })).toHaveCount(2);
	const visibleStatuses = await dialog
		.locator('[data-slot="compute-subscription-card"]')
		.evaluateAll((cards) => cards.map((card) => card.getAttribute("data-subscription-status")));
	expect(visibleStatuses).toEqual([
		"active",
		"active",
		"active",
		"past-due",
		"payment-action-required",
		"canceling",
		"ended",
		"ended",
	]);
	const endedCards = dialog.locator('[data-subscription-status="ended"]');
	const orphanCard = endedCards.filter({ hasText: "Ended" }).filter({ hasText: "Deleted agent" });
	const linkedEndedCard = endedCards.filter({ hasText: "Ended subscription agent" });
	await expect(orphanCard).toBeVisible();
	await expect(orphanCard.getByText("Former deleted agent", { exact: true })).toHaveCount(0);
	await expect(
		linkedEndedCard.getByText("Ended subscription agent", { exact: true }),
	).toBeVisible();
	await expect(
		linkedEndedCard.locator('[data-slot="compute-subscription-identity"] a'),
	).toHaveAttribute(
		"href",
		new RegExp(`/agents/${endedEnvironmentId}/settings\\?.*settings=billing-plan`),
	);
	await expect(orphanCard.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	await expect(orphanCard.locator('[data-slot="compute-subscription-notice"]')).toHaveCount(0);
	await expect(endedCards.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	await expect(endedCards.getByText("Schedule", { exact: true })).toHaveCount(0);
	await expect(endedCards.getByText(/(Aug 12, 2025|Sep 11, 2099)/)).toHaveCount(0);
	await expect(dialog.getByText("Start a new subscription from agent settings.")).toHaveCount(1);
	await expect(
		linkedEndedCard.getByRole("button", { name: "Open agent settings", exact: true }),
	).toHaveAttribute("href", `/agents/${endedEnvironmentId}/settings#compute-plan-controls`);
	await expectCardsFit(dialog);

	const accountSettingsUrl = page.url();
	await activeCard.getByRole("button", { name: "Manage", exact: true }).click();
	const fullManagementDialog = page.getByRole("dialog", { name: "Manage compute subscription" });
	await expect(fullManagementDialog).toBeVisible();
	await expect(dialog).toBeVisible();
	expect(page.url()).toBe(accountSettingsUrl);
	await expect(
		fullManagementDialog.getByRole("group", { name: "Subscription management mode" }),
	).toBeVisible();
	await expect(
		fullManagementDialog.getByRole("button", { name: "Plan & billing", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
	await expect(fullManagementDialog.getByLabel("Payment source")).toHaveCount(0);
	await expect(fullManagementDialog.getByLabel("Compute plan")).toHaveText(/Builder/);
	await fullManagementDialog.getByLabel("Compute plan").click();
	await page.getByRole("option", { name: "Sandbox", exact: true }).click();
	await expect(fullManagementDialog.getByLabel("Compute plan")).toHaveText(/Sandbox/);
	await fullManagementDialog.getByRole("button", { name: "Payment source", exact: true }).click();
	await expect(fullManagementDialog.getByLabel("Compute plan")).toHaveCount(0);
	await expect(fullManagementDialog.getByText("Current plan", { exact: true })).toBeVisible();
	await expect(fullManagementDialog.getByLabel("Payment source")).toBeVisible();
	await fullManagementDialog.getByRole("button", { name: "Plan & billing", exact: true }).click();
	await expect(fullManagementDialog.getByLabel("Compute plan")).toHaveText(/Builder/);
	await expect(fullManagementDialog.getByLabel("Payment source")).toHaveCount(0);
	await fullManagementDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(fullManagementDialog).toBeHidden();
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Hide history" })).toBeVisible();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(8);
	expect(page.url()).toBe(accountSettingsUrl);

	await pastDueManage.click();
	const pastDueManagementDialog = page.getByRole("dialog", { name: "Change payment source" });
	await expect(pastDueManagementDialog).toBeVisible();
	await expect(
		pastDueManagementDialog.getByRole("group", { name: "Subscription management mode" }),
	).toHaveCount(0);
	await expect(pastDueManagementDialog.getByLabel("Compute plan")).toHaveCount(0);
	await expect(pastDueManagementDialog.getByLabel("Payment source")).toBeVisible();
	await pastDueManagementDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(pastDueManagementDialog).toBeHidden();
	await expect(dialog).toBeVisible();

	await pastDueCard.getByRole("button", { name: "Top up", exact: true }).click();
	const topUpDialog = page.getByRole("dialog", { name: "Top up wallet", exact: true });
	await expect(topUpDialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(topUpDialog).toBeHidden();
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Hide history" })).toBeVisible();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(8);
	expect(page.url()).toBe(accountSettingsUrl);

	await dialog.getByRole("button", { name: "Hide history" }).click();
	await expect(dialog.locator('[data-slot="compute-subscription-card"]')).toHaveCount(6);
	await expect(dialog.getByText("ended_first", { exact: true })).toHaveCount(0);

	await page.setViewportSize({ width: 800, height: 1000 });
	await expectCardsFit(dialog);

	await page.setViewportSize({ width: 320, height: 1000 });
	await expect(dialog).toBeVisible();
	await expectCardsFit(dialog);
	await expectNoHorizontalOverflow(page);

	expect(errors, `subscription cards: ${errors.join(" | ")}`).toEqual([]);
});

test("agent settings uses compact canonical subscription management", async ({ page }) => {
	test.setTimeout(120_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	const errors = collectBrowserErrors(page);
	const planQuoteRequests: string[] = [];
	const scheduledPlanCancellationRequests: string[] = [];
	await stubHostedApi(page, {
		cloudAgentOverrides: {
			display_name: "Paid research agent",
			avatar_url: testAvatarUrl,
		},
		deployments: [
			{
				...paidBasicDeployment,
				agent_id: paidEnvironmentId,
				config_info: {
					...paidBasicDeployment.config_info,
					clawdi_cloud_environments: { hermes: paidEnvironmentId },
				},
			},
			cancelPendingBasicDeployment,
			{
				...paidBasicDeployment,
				id: "hdep_card_action_required",
				name: "Card authentication required",
				compute_subscription: {
					...paidBasicDeployment.compute_subscription,
					status: "active",
					payment_state: "requires_action",
					latest_failed_invoice_id: "in_card_action_required",
					latest_failed_invoice_hosted_url: "https://billing.example/invoice/action-required",
					recovery_action: "fix_payment",
				},
			},
			{
				...mutationDeploymentReadFixture({
					...paidBasicDeployment,
					id: "hdep_plan_change_pending",
					name: "Plan change pending",
					compute_subscription: {
						...paidBasicDeployment.compute_subscription,
						status: "past_due",
						payment_state: "requires_action",
						recovery_action: "fix_payment",
					},
				}),
				accepted_operation: {
					name: "operations/pending-plan-change",
					metadata: {
						"@type": "type.googleapis.com/clawdi.v2.DeploymentOperationMetadata",
						deploymentId: "hdep_plan_change_pending",
						verb: "plan_change",
						targetGeneration: 1,
						manifestETag: "plan-change-pending",
						createTime: "2026-07-16T00:00:00Z",
						updateTime: "2026-07-16T00:00:00Z",
					},
					done: false,
					error: null,
					response: null,
				},
			},
			{
				...paidBasicDeployment,
				id: "hdep_scheduled_downgrade",
				name: "Scheduled downgrade",
				config_info: {
					...paidBasicDeployment.config_info,
					compute_plan_slug: "compute_performance",
				},
				compute_subscription: {
					...paidBasicDeployment.compute_subscription,
					pending_plan_slug: "compute_basic",
				},
			},
			{
				...cardPastDueDeployment,
				compute_subscription: {
					...cardPastDueDeployment.compute_subscription,
					recovery_action: "fix_payment",
				},
			},
			terminalFallbackDeployment,
			includedBasicDeployment,
			ineligibleIncludedDeployment,
		],
		plans: [basicPlan, performancePlan],
		planQuoteRequests,
		scheduledPlanCancellationRequests,
		scheduledPlanCancellationResponses: [
			{
				status: 200,
				delayMs: 100,
				body: {
					status: "active",
					funding_source: "stripe",
					billing_term_months: 12,
					cancel_at_period_end: false,
					pending_plan_slug: "compute_basic",
					action_state: "reconciling",
				},
			},
		],
	});

	await gotoHostedAgentSettings(page, paidEnvironmentId, "Sandbox");
	await gotoSubscriptionAction(page, "start_new");
	await expect(page.getByRole("dialog", { name: "Choose a paid subscription" })).toHaveCount(0);
	await expect.poll(() => new URL(page.url()).searchParams.has("subscription_action")).toBe(false);
	const activeCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(activeCard).toBeVisible();
	await expect(activeCard.getByText("Active", { exact: true })).toHaveAttribute(
		"data-status",
		"success",
	);
	await expect(activeCard.locator("h3")).toHaveText("Sandbox plan");
	await expect(activeCard.getByText("Paid research agent", { exact: true })).toHaveCount(0);
	const agentManage = activeCard.getByRole("button", { name: "Manage", exact: true });
	await expect(agentManage).toBeVisible();
	await expect(activeCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();
	await expectCardsFit(page.locator("body"));
	await expectAgentSettingsSectionsFit(page);

	await page.setViewportSize({ width: 320, height: 568 });
	await expectCardsFit(page.locator("body"));
	await expectAgentSettingsSectionsFit(page);
	await expectNoHorizontalOverflow(page);
	await expect(activeCard.getByRole("button", { name: "Manage", exact: true })).toBeVisible();
	await expect(activeCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();

	await gotoHostedAgentSettings(page, fixtureAgentId(cancelPendingBasicDeployment), "Sandbox");
	const cancelingCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(cancelingCard.getByText("Canceling", { exact: true })).toHaveAttribute(
		"data-status",
		"warning",
	);
	await expect(cancelingCard.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	await expect(cancelingCard.getByRole("button", { name: "Keep subscription" })).toBeEnabled();
	await expectCardsFit(page.locator("body"));

	await gotoHostedAgentSettings(page, fixtureAgentId(cardPastDueDeployment), "Sandbox");
	const pastDueCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(pastDueCard.getByText("Past due", { exact: true })).toHaveAttribute(
		"data-status",
		"destructive",
	);
	await expect(pastDueCard.getByText("Retries Jul 16, 2026", { exact: true })).toBeVisible();
	const pastDueManage = pastDueCard.getByRole("button", { name: "Manage", exact: true });
	await expect(pastDueManage).toBeEnabled();
	await expect(pastDueCard.getByRole("button", { name: "Fix payment", exact: true })).toBeVisible();
	await expect(pastDueCard.getByRole("button", { name: "Cancel subscription" })).toBeVisible();
	await pastDueManage.click();
	const pastDueManagementDialog = page.getByRole("dialog", { name: "Change payment source" });
	await expect(pastDueManagementDialog).toBeVisible();
	await expect(
		pastDueManagementDialog.getByRole("group", { name: "Subscription management mode" }),
	).toHaveCount(0);
	await expect(pastDueManagementDialog.getByLabel("Compute plan")).toHaveCount(0);
	await expect(pastDueManagementDialog.getByLabel("Payment source")).toBeVisible();
	await pastDueManagementDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(pastDueManagementDialog).toBeHidden();
	await expectCardsFit(page.locator("body"));

	await gotoHostedAgentSettings(
		page,
		fixtureAgentId({ ...paidBasicDeployment, id: "hdep_scheduled_downgrade" }),
		"Builder",
	);
	const scheduledDowngradeCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Builder plan" });
	const cancelScheduledAgent = scheduledDowngradeCard.getByRole("button", {
		name: "Cancel scheduled change",
	});
	await cancelScheduledAgent.click();
	await expect(cancelScheduledAgent).toBeDisabled();
	await expect
		.poll(() => scheduledPlanCancellationRequests.map((body) => JSON.parse(body)))
		.toEqual([{ deployment_id: "hdep_scheduled_downgrade" }]);
	await expect(
		page.locator("[data-sonner-toast]").filter({ hasText: "Subscription details are updating" }),
	).toBeVisible();
	await expectCardsFit(page.locator("body"));

	await gotoHostedAgentSettings(
		page,
		fixtureAgentId({ ...paidBasicDeployment, id: "hdep_card_action_required" }),
		"Sandbox",
	);
	const actionRequiredCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(
		actionRequiredCard.getByText("Payment action required", { exact: true }),
	).toHaveAttribute("data-status", "warning");
	const actionRequiredManage = actionRequiredCard.getByRole("button", {
		name: "Manage",
		exact: true,
	});
	await expect(actionRequiredManage).toBeEnabled();
	await expect(actionRequiredCard.getByRole("button", { name: "Fix payment" })).toBeVisible();
	await expect(
		actionRequiredCard.getByRole("button", { name: "Cancel subscription" }),
	).toBeVisible();
	await actionRequiredManage.click();
	const actionRequiredManagementDialog = page.getByRole("dialog", {
		name: "Change payment source",
	});
	await expect(actionRequiredManagementDialog).toBeVisible();
	await expect(
		actionRequiredManagementDialog.getByRole("group", {
			name: "Subscription management mode",
		}),
	).toHaveCount(0);
	await expect(actionRequiredManagementDialog.getByLabel("Compute plan")).toHaveCount(0);
	await expect(actionRequiredManagementDialog.getByLabel("Payment source")).toBeVisible();
	await actionRequiredManagementDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(actionRequiredManagementDialog).toBeHidden();
	await expectCardsFit(page.locator("body"));

	await gotoHostedAgentSettings(
		page,
		fixtureAgentId({ ...paidBasicDeployment, id: "hdep_plan_change_pending" }),
		"Sandbox",
	);
	const pendingChangeCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	const cardCheckChange = pendingChangeCard.getByRole("button", {
		name: "Check subscription change status",
	});
	await expect(cardCheckChange).toBeVisible();
	await cardCheckChange.click();
	await expect(
		page.getByRole("dialog", { name: "Check subscription change status" }),
	).toBeVisible();
	expect(planQuoteRequests).toEqual([]);
	await page.keyboard.press("Escape");
	await expectCardsFit(page.locator("body"));

	await gotoHostedAgentSettings(page, fixtureAgentId(terminalFallbackDeployment), "Sandbox");
	await gotoSubscriptionAction(page, "start_new");
	await expect.poll(() => new URL(page.url()).searchParams.has("subscription_action")).toBe(false);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	const fallbackCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(fallbackCard.getByText("Active", { exact: true })).toHaveAttribute(
		"data-status",
		"success",
	);
	await expect(fallbackCard.getByText("Free", { exact: true })).toBeVisible();
	await expect(
		fallbackCard.getByText(
			"Starting a new subscription for an existing agent isn’t available yet.",
			{ exact: true },
		),
	).toBeVisible();
	await expect(fallbackCard.getByRole("button", { name: "Choose a subscription" })).toHaveCount(0);

	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoHostedAgentSettings(page, fixtureAgentId(includedBasicDeployment), "Sandbox");
	const includedCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	await expect(includedCard.getByText("Active", { exact: true })).toHaveAttribute(
		"data-status",
		"success",
	);
	await expect(includedCard.getByText("Free", { exact: true })).toBeVisible();
	const agentUpgrade = includedCard.getByRole("button", { name: "Upgrade", exact: true });
	await expect(agentUpgrade).toBeEnabled();
	await expect(includedCard.getByRole("button")).toHaveCount(1);

	await agentUpgrade.click();
	const agentUpgradeDialog = page.getByRole("dialog", { name: "Change compute subscription" });
	await expect(agentUpgradeDialog).toBeVisible();
	await expect(agentUpgradeDialog.getByLabel("Compute plan")).toHaveText(/Builder/);
	await agentUpgradeDialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(agentUpgradeDialog).toBeHidden();
	await expectCardsFit(page.locator("body"));
	await page.setViewportSize({ width: 320, height: 568 });
	await expect(includedCard).toBeVisible();
	await expectCardsFit(page.locator("body"));
	await expectNoHorizontalOverflow(page);

	await gotoHostedAgentSettings(page, fixtureAgentId(ineligibleIncludedDeployment), "Sandbox");
	const unavailableCard = page
		.locator('[data-slot="compute-subscription-card"]')
		.filter({ hasText: "Sandbox plan" });
	const unavailableUpgrade = unavailableCard.getByRole("button", {
		name: "Upgrade",
		exact: true,
	});
	await expect(unavailableUpgrade).toBeDisabled();
	await expect(unavailableCard.getByRole("button")).toHaveCount(1);
	await expect(
		unavailableCard.getByText("Wait until this agent is running or stopped, then try again.", {
			exact: true,
		}),
	).toBeVisible();

	await expectNoHorizontalOverflow(page);
	expect(errors, `agent subscription cards: ${errors.join(" | ")}`).toEqual([]);
});

test("terminal fallback never posts an upgrade checkout for an existing agent", async ({
	page,
}) => {
	const checkoutRequests: string[] = [];
	const errors = collectBrowserErrors(page);
	await stubHostedApi(page, {
		checkoutRequests,
		deployments: [terminalFallbackDeployment],
		plans: [basicPlan, performancePlan],
	});

	// The hosted billing service answers 503 to any checkout naming
	// `upgrade_deployment_id`, so the dashboard offers no checkout for this agent.
	for (const viewport of [
		{ width: 1440, height: 900 },
		{ width: 320, height: 568 },
	]) {
		await page.setViewportSize(viewport);
		await gotoHostedAgentSettings(page, fixtureAgentId(terminalFallbackDeployment), "Sandbox");
		const controls = page.locator("#compute-plan-controls");
		await expect(
			page.getByText("Starting a new subscription for an existing agent isn’t available yet.", {
				exact: true,
			}),
		).toBeVisible();
		await expect(controls.getByRole("button", { name: "Choose a subscription" })).toHaveCount(0);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
	}
	expect(checkoutRequests).toEqual([]);
	expect(errors, `terminal fallback: ${errors.join(" | ")}`).toEqual([]);
});

// iforge (08.2 D-06): billing refuses a tier change the agent's host cannot make, before money
// moves. Every amount here is made up.
test("a refused tier change says why, and the billing term can still be changed", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const errors = collectBrowserErrors(page);
	const planQuoteRequests: string[] = [];
	await stubHostedApi(page, {
		deployments: [paidBasicDeployment],
		plans: [basicPlan, performancePlan, powerPlan],
		planQuoteRequests,
		planQuoteResponses: [
			{
				status: 409,
				body: {
					detail: {
						code: "resize_unavailable_on_host",
						message: "This agent's host cannot change plan.",
					},
				},
			},
			planChangeQuoteResponse({
				operationId: "op_term_change",
				subscriptionId: 42,
				fundingSource: "stripe",
				currentPlanSlug: "compute_basic",
				targetPlanSlug: "compute_basic",
				currentBillingTermMonths: 12,
				targetBillingTermMonths: 1,
				changeKind: "immediate_upgrade",
				effectiveAt: "2026-07-16T00:00:00Z",
				amountCents: 500,
				amountUsd: null,
			}),
		],
	});

	await gotoHostedAgentSettings(page, fixtureAgentId(paidBasicDeployment), "Sandbox");
	await page
		.locator('[data-slot="compute-subscription-card"]')
		.getByRole("button", { name: "Manage", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: "Manage compute subscription" });
	const tierIsFixed = dialog.getByText(
		"An agent can't move to another tier. You can change the billing term here.",
		{ exact: true },
	);
	await expect(tierIsFixed).toBeVisible();
	await dialog.getByRole("button", { name: "Payment source", exact: true }).click();
	await expect(tierIsFixed).toHaveCount(0);
	await dialog.getByRole("button", { name: "Plan & billing", exact: true }).click();

	// A host that can resize exists, so the other tiers stay selectable.
	const computePlan = dialog.getByLabel("Compute plan");
	await computePlan.click();
	await expect(page.getByRole("option")).toHaveText(["Sandbox", "Builder", "Power"]);
	await page.getByRole("option", { name: "Power", exact: true }).click();
	await dialog.getByRole("button", { name: "Review change" }).click();
	const refusal = page
		.locator("[data-sonner-toast]")
		.filter({ hasText: "Couldn’t quote subscription change" });
	await expect(refusal).toContainText(
		"An agent can't move to another tier. Delete it and deploy a new one on the tier you want.",
	);
	await expectNoHorizontalOverflow(page);
	await page.screenshot({
		path: testInfo.outputPath("refused-tier-change.png"),
		animations: "disabled",
	});

	await computePlan.click();
	await page.getByRole("option", { name: "Sandbox", exact: true }).click();
	await dialog.getByRole("tab", { name: /^Monthly/ }).click();
	await dialog.getByRole("button", { name: "Review change" }).click();
	await expect(page.getByRole("dialog", { name: "Change billing term" })).toBeVisible();
	expect(planQuoteRequests.map((body) => JSON.parse(body))).toEqual([
		{
			deployment_id: paidBasicDeployment.id,
			target_plan_slug: "compute_power",
			target_billing_term_months: 12,
			funding_source: "stripe",
		},
		{
			deployment_id: paidBasicDeployment.id,
			target_plan_slug: "compute_basic",
			target_billing_term_months: 1,
			funding_source: "stripe",
		},
	]);
	// The browser logs the refused request itself.
	const unexpected = errors.filter((message) => !message.includes("status of 409"));
	expect(unexpected, `refused tier change: ${unexpected.join(" | ")}`).toEqual([]);
});

// iforge (08.2): an owner on Power sees the plan and its price, and manages it. The deployment
// carries no recorded price, so the price shown is the catalog's. Every amount here is made up.
const powerAgentDeployment = {
	...paidBasicDeployment,
	id: "hdep_power",
	name: "Research agent",
	config_info: { ...paidBasicDeployment.config_info, compute_plan_slug: "compute_power" },
	compute_subscription: { ...paidBasicDeployment.compute_subscription, price_cents: null },
};

test("an agent on Power is managed from its own page and from the subscription list", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const errors = collectBrowserErrors(page);
	const planQuoteRequests: string[] = [];
	const quote = planChangeQuoteResponse({
		operationId: "op_power_term",
		subscriptionId: 42,
		fundingSource: "stripe",
		currentPlanSlug: "compute_performance",
		targetPlanSlug: "compute_performance",
		currentBillingTermMonths: 12,
		targetBillingTermMonths: 1,
		changeKind: "immediate_upgrade",
		effectiveAt: "2026-07-16T00:00:00Z",
		amountCents: 500,
		amountUsd: null,
	});
	await stubHostedApi(page, {
		deployments: [powerAgentDeployment],
		plans: [basicPlan, performancePlan, powerPlan],
		planQuoteRequests,
		planQuoteResponses: [
			{ ...quote, current_plan_slug: "compute_power", target_plan_slug: "compute_power" },
		],
		subscriptionPages: {
			initial: {
				items: [
					subscription("power", "active", { plan_slug: "compute_power", price_cents: 27_840 }),
				],
				has_more: false,
				next_cursor: null,
			},
		},
	});

	await gotoHostedAgentSettings(page, fixtureAgentId(powerAgentDeployment), "Power");
	const card = page.locator('[data-slot="compute-subscription-card"]');
	await expect(card.locator("h3")).toHaveText("Power plan");
	await expect(card.getByText("$278.40/yr", { exact: true })).toBeVisible();

	await card.getByRole("button", { name: "Cancel subscription" }).click();
	const cancel = page.getByRole("alertdialog", { name: "Cancel Power subscription?" });
	await expect(cancel).toBeVisible();
	await cancel.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(cancel).toBeHidden();

	await card.getByRole("button", { name: "Manage", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Manage compute subscription" });
	await expect(dialog.getByLabel("Compute plan")).toHaveText(/Power/);
	await dialog.getByLabel("Compute plan").click();
	await expect(page.getByRole("option")).toHaveText(["Sandbox", "Builder", "Power"]);
	await page.getByRole("option", { name: "Power", exact: true }).click();
	await expect(dialog.getByRole("button", { name: "Review change" })).toBeDisabled();
	await dialog.getByRole("tab", { name: /^Monthly/ }).click();
	await expect(dialog.getByText("Listed recurring price $29.00/month")).toBeVisible();
	await page.screenshot({
		path: testInfo.outputPath("power-plan-change.png"),
		animations: "disabled",
	});
	await dialog.getByRole("button", { name: "Review change" }).click();
	const confirm = page.getByRole("dialog", { name: "Change billing term" });
	await expect(confirm.getByText("Power · Monthly", { exact: true })).toBeVisible();
	expect(planQuoteRequests.map((body) => JSON.parse(body))).toEqual([
		{
			deployment_id: powerAgentDeployment.id,
			target_plan_slug: "compute_power",
			target_billing_term_months: 1,
			funding_source: "stripe",
		},
	]);
	await confirm.getByRole("button", { name: "Back" }).click();

	const settings = await openSubscriptions(page);
	const row = settings.locator('[data-slot="compute-subscription-card"]');
	await expect(row.locator("h4")).toHaveText("Power plan");
	await expect(row.getByRole("button", { name: "Manage", exact: true })).toBeVisible();

	expect(errors, `power agent: ${errors.join(" | ")}`).toEqual([]);
});

test("a year in place of a month is no downgrade, and says what is charged and when", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const errors = collectBrowserErrors(page);
	const effectiveAt = "2026-08-15T00:00:00Z";
	const change = {
		operationId: "op_annual",
		subscriptionId: 42,
		fundingSource: "wallet",
		currentPlanSlug: "compute_basic",
		targetPlanSlug: "compute_basic",
		targetBillingTermMonths: 12,
		effectiveAt,
	} as const;
	await stubHostedApi(page, {
		deployments: [walletActiveDeployment],
		planQuoteResponses: [
			planChangeQuoteResponse({
				...change,
				currentBillingTermMonths: 1,
				changeKind: "scheduled_downgrade",
				amountCents: 0,
				amountUsd: "0.00",
			}),
		],
		planChangeResponses: [planChangeResponse({ ...change, status: "scheduled" })],
	});
	// The price moves after the page has read it: the confirmation shows the one the quote holds.
	let annualCents = 8_640;
	await page.route("**/v2/subscription/plans", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify([
				{
					...basicPlan,
					offers: basicPlan.offers.map((offer) =>
						offer.billing_term_months === 12 ? { ...offer, price_cents: annualCents } : offer,
					),
				},
			]),
		}),
	);

	await gotoHostedAgentSettings(page, fixtureAgentId(walletActiveDeployment), "Sandbox");
	await page
		.locator('[data-slot="compute-subscription-card"]')
		.getByRole("button", { name: "Manage", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: "Manage compute subscription" });
	// The plan an owner has keeps its own price, which the catalog may no longer sell at.
	await expect(dialog.getByText(/^Listed recurring price/)).toHaveCount(0);
	await dialog.getByRole("tab", { name: /^Annual/ }).click();
	await expect(dialog.getByText("Listed recurring price $86.40/year")).toBeVisible();
	annualCents = 9_100;
	await dialog.getByRole("button", { name: "Review change" }).click();

	const confirm = page.getByRole("dialog", { name: "Change billing term" });
	await expect(confirm.getByText("Sandbox · Annual", { exact: true })).toBeVisible();
	await expect(
		confirm.getByText("Your plan stays the same. From Aug 15, 2026 you pay $91.00 a year.", {
			exact: true,
		}),
	).toBeVisible();
	await expect(confirm.getByText("No charge today", { exact: true })).toBeVisible();
	await expect(
		confirm.getByText("$91.00 is charged on Aug 15, 2026, when your current term ends.", {
			exact: true,
		}),
	).toBeVisible();
	await expect(confirm).not.toContainText(/downgrade/i);
	await page.screenshot({
		path: testInfo.outputPath("annual-term.png"),
		animations: "disabled",
	});
	await confirm.getByRole("button", { name: "Change billing term", exact: true }).click();
	await expect(
		page.locator("[data-sonner-toast]").filter({ hasText: "Billing term change scheduled" }),
	).toContainText("Your current term runs until Aug 15, 2026.");
	expect(errors, `annual term: ${errors.join(" | ")}`).toEqual([]);
});

test("a scheduled term change is shown as a new term, not as another plan", async ({ page }) => {
	const deployment = {
		...walletActiveDeployment,
		compute_subscription: {
			...walletActiveDeployment.compute_subscription,
			pending_plan_slug: "compute_basic",
		},
	};
	await stubHostedApi(page, { deployments: [deployment], plans: [basicPlan] });
	await gotoHostedAgentSettings(page, fixtureAgentId(deployment), "Sandbox");
	const card = page.locator('[data-slot="compute-subscription-card"]');
	await expect(card.getByText("New billing term starts on Aug 15, 2026.")).toBeVisible();
	await expect(card).not.toContainText("Sandbox scheduled");
});

test("an agent on a plan nobody knows reads Compute and shows no catalog price", async ({
	page,
}) => {
	const errors = collectBrowserErrors(page);
	const unknownPlanDeployment = {
		...powerAgentDeployment,
		config_info: { ...powerAgentDeployment.config_info, compute_plan_slug: "compute_mystery" },
	};
	await stubHostedApi(page, {
		deployments: [unknownPlanDeployment],
		plans: [basicPlan, performancePlan, powerPlan],
	});

	await page.goto(`/agents/${fixtureAgentId(unknownPlanDeployment)}/settings`);
	const card = page.locator('[data-slot="compute-subscription-card"]');
	await expect(card.locator("h3")).toHaveText("Compute plan");
	await page.waitForLoadState("networkidle");
	await expect(card).not.toContainText("$");
	await expect(card.getByRole("button", { name: "Manage", exact: true })).toHaveCount(0);
	expect(errors, `unknown plan: ${errors.join(" | ")}`).toEqual([]);
});
