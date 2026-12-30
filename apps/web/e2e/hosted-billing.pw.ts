import type { DeploymentRead } from "@iforge/shared/api";
import { expect, type Page, test } from "@playwright/test";
import {
	type DeploymentMutationFixture,
	fixtureAgentId,
	mutationDeploymentReadFixture,
} from "./hosted-stub-api";

import {
	_expectControlsDoNotOverlap,
	_gotoHostedSettingsDialog,
	basicPlan,
	collectBrowserErrors,
	DEPLOY_API,
	expectContainedInOwnerAndViewport,
	expectNoHorizontalOverflow,
	fulfillJson,
	gotoHostedAgentSettings,
	hostedOverviewSessionsPage,
	includedBasicDeployment,
	paidBasicDeployment,
	performancePlan,
	planChangeQuoteResponse,
	planChangeResponse,
	powerPlan,
	railHostedCloudAgent,
	railHostedDeployment,
	railHostedEnvironmentId,
	replaceInAppModule,
	stubCompletedStripeCheckout,
	stubHostedApi,
	stubWalletStripeSetup,
	terminalFallbackDeployment,
	walletState,
	walletSubscriptionQuote,
} from "./support/hosted-api-stub";

test("overview billing facts and shortcuts follow subscription authority", async ({ page }) => {
	// Twenty page loads on the dev server.
	test.setTimeout(180_000);
	await page.clock.setFixedTime(new Date("2026-09-07T12:00:00Z"));
	const included = includedBasicDeployment.compute_subscription;
	const paid = paidBasicDeployment.compute_subscription;
	if (!included || !paid) throw new Error("Missing subscription fixtures");
	const deployment = mutationDeploymentReadFixture({
		...railHostedDeployment,
		hermes_control_ui_url: "https://runtime.example/",
	});
	const commercial = deployment.commercial_display;
	const runtimeStatus = deployment.resource.status;
	if (!commercial || !runtimeStatus) throw new Error("Missing deployment projection");
	const future = "2027-07-15T00:00:00Z";
	const ended = "2026-08-15T00:00:00Z";
	const billingMutations: string[] = [];
	page.on("request", (request) => {
		if (
			["POST", "PUT", "PATCH", "DELETE"].includes(request.method()) &&
			new URL(request.url()).host === "127.0.0.1:8001"
		)
			billingMutations.push(request.url());
	});
	await stubHostedApi(page, {
		deployments: [deployment],
		cloudAgents: [railHostedCloudAgent],
		plans: [basicPlan, performancePlan],
		agentResourceFixtures: true,
		sessionsPage: hostedOverviewSessionsPage(3),
	});
	for (const scenario of [
		{
			name: "included",
			subscription: included,
			value: "Included with your plan",
			date: null,
			action: "Upgrade",
		},
		{
			name: "stopped",
			subscription: included,
			value: "Included with your plan",
			date: null,
			action: "Upgrade",
		},
		{
			name: "paid",
			subscription: paid,
			value: "Active",
			date: ["Next renewal", "Jul 15, 2027"],
			action: null,
		},
		{
			name: "canceling",
			subscription: { ...paid, cancel_at_period_end: true, cancel_at: future },
			value: "Canceling",
			date: ["Ends on", "Jul 15, 2027"],
			action: null,
		},
		{
			name: "trial",
			subscription: {
				...paid,
				status: "trialing",
				actions: { cancel: "end_trial", resume: false, command_state: null },
			},
			value: "Trial",
			date: ["Trial ends", "Jul 15, 2027"],
			action: null,
		},
		{
			name: "payment-retry",
			subscription: {
				...paid,
				payment_state: "past_due",
				recovery_action: "fix_payment",
				next_payment_attempt_at: "2026-09-08T12:00:00Z",
			},
			value: "Past due",
			date: ["Next payment attempt", "Sep 8, 2026"],
			action: "Fix payment",
		},
		{
			name: "missing-retry",
			subscription: {
				...paid,
				payment_state: "past_due",
				recovery_action: "fix_payment",
				next_payment_attempt_at: null,
			},
			value: "Past due",
			date: null,
			action: "Fix payment",
		},
		{
			name: "wallet-recovery",
			subscription: {
				...paid,
				funding_source: "wallet",
				payment_state: "past_due",
				recovery_action: "top_up",
			},
			value: "Past due",
			date: null,
			action: "Top up",
		},
		{
			name: "ended",
			subscription: {
				...paid,
				status: "canceled",
				canceled_at: ended,
				recovery_action: "start_new",
			},
			value: "Ended",
			date: ["Ended on", "Aug 15, 2026"],
			action: "Manage",
		},
		{
			name: "pending",
			subscription: { ...paid, recovery_blocked_reason: "authority_pending" },
			value: "Updating subscription",
			date: null,
			action: null,
		},
		{
			name: "missing-date",
			subscription: { ...paid, current_period_end: null },
			value: "Active",
			date: null,
			action: null,
		},
		{
			name: "unknown-subscription",
			subscription: { ...paid, status: "unrecognized" },
			value: "Status unavailable",
			date: null,
			action: null,
		},
		{
			name: "unknown-runtime",
			subscription: { ...paid, current_period_end: null },
			value: "Active",
			date: null,
			action: null,
		},
		{ name: "missing-subscription", subscription: null, value: null, date: null, action: null },
	] as const) {
		commercial.compute_subscription = scenario.subscription;
		deployment.resource.status =
			scenario.name === "unknown-runtime"
				? null
				: { ...runtimeStatus, summary_state: scenario.name === "stopped" ? "stopped" : "running" };
		deployment.upgrade_available = scenario.name === "included" || scenario.name === "stopped";
		for (const width of scenario.name === "payment-retry" || scenario.name === "included"
			? [1440, 390, 320]
			: scenario.name === "paid" || scenario.name === "ended"
				? [1440, 390]
				: [1440]) {
			await page.setViewportSize({
				width,
				height: width === 1440 ? 900 : width === 320 ? 800 : 844,
			});
			await page.goto(`/agents/${railHostedEnvironmentId}`);
			const compute = page.locator('[data-overview-status="compute"]');
			const body = compute.locator('[data-slot="card-content"]');
			await expect(body).toContainText("Sandbox plan");
			const row = body.locator("[data-overview-subscription-row]");
			if (scenario.value) await expect(row).toContainText(scenario.value);
			else await expect(row).toHaveCount(0);
			if (scenario.value === "Included with your plan") {
				await expect(row.getByText("Subscription:", { exact: true })).toHaveCount(0);
				await expect(row.getByText("Active", { exact: true })).toHaveCount(0);
			}
			const date = row.locator("xpath=following-sibling::div[1]");
			await expect(date).toHaveCount(scenario.date ? 1 : 0);
			if (scenario.date) for (const text of scenario.date) await expect(date).toContainText(text);
			const actions = body.getByRole("button");
			await expect(actions).toHaveCount(scenario.action ? 1 : 0);
			await expect(body.locator("dl [data-slot=button]")).toHaveCount(0);
			if (scenario.action) {
				await expect(actions).toHaveText(scenario.action);
				await expect(
					page.locator('main [data-slot="alert"]').getByRole("button", {
						name: /^(Fix payment|Top up|Start a new subscription)$/,
					}),
				).toHaveCount(0);
			}
			await expect(compute.locator("a a, a button, button a, [data-slot=badge]")).toHaveCount(0);
			if (scenario.action) {
				const target =
					scenario.action === "Top up"
						? `/agents/${railHostedEnvironmentId}?settings=billing-wallet`
						: `/agents/${railHostedEnvironmentId}/settings#compute-plan-controls`;
				await expect(actions).toHaveAttribute("href", target);
				await actions.click();
				await expect(page).toHaveURL(target);
				if (scenario.action === "Top up") await expect(page.getByRole("dialog")).toBeVisible();
				else await expect(page.locator("#compute-plan-controls")).toBeVisible();
				// "Manage" has nothing to offer here but the reason, so the reason must be in view.
				if (scenario.name === "ended") {
					await expect(
						page.getByText(
							"Starting a new subscription for an existing agent isn’t available yet.",
							{ exact: true },
						),
					).toBeInViewport();
				}
			}
		}
	}
	expect(billingMutations).toEqual([]);
});

test("header Wallet adapts long balances across narrow touch layouts", async ({
	page,
	browser,
	baseURL,
}) => {
	if (!baseURL) throw new Error("Playwright baseURL is required for the Wallet header test.");
	const longBalance = "$12,345,678,901,234,567,890.12";
	await stubHostedApi(page, {
		walletResponses: [
			{
				body: { ...walletState, balance_usd: "12345678901234567890.12" },
				status: 200,
			},
		],
	});

	await page.goto("/agents");
	const walletSlot = page.getByTestId("global-wallet-balance-slot");
	const walletControl = page.getByTestId("global-wallet-balance");
	await expect(walletControl).toContainText(longBalance);
	await expect(walletControl).toHaveAttribute(
		"aria-label",
		`Wallet balance ${longBalance}. Open Wallet settings`,
	);
	const balanceText = walletControl.locator("span").filter({ hasText: longBalance });
	expect(await balanceText.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
		true,
	);

	await page.setViewportSize({ width: 320, height: 568 });
	const header = page.locator("header");
	const sidebarTrigger = page.getByRole("button", { name: "Toggle Sidebar" });
	const separator = header.locator('[data-slot="separator"]');
	const breadcrumb = header.locator('[data-slot="breadcrumb-list"]');
	const notificationCenter = page.getByRole("button", { name: "Notifications", exact: true });
	await expectNoHorizontalOverflow(header, "Wallet header at 320px");
	await expectContainedInOwnerAndViewport(
		page,
		walletControl,
		walletSlot,
		"Wallet header control at 320px",
	);
	await _expectControlsDoNotOverlap(
		[sidebarTrigger, separator, breadcrumb, walletControl, notificationCenter],
		"Wallet header at 320px",
	);
	expect(await balanceText.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
		true,
	);

	const touchContext = await browser.newContext({
		baseURL,
		hasTouch: true,
		viewport: { width: 320, height: 568 },
	});
	const touchPage = await touchContext.newPage();
	try {
		await stubHostedApi(touchPage);
		await touchPage.goto("/agents");
		expect(await touchPage.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
		const walletControl = touchPage.getByTestId("global-wallet-balance");
		const balanceText = walletControl.locator("span").filter({ hasText: "$25.00" });
		await expect(walletControl).toContainText("$25.00");
		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 390, height: 844 },
		]) {
			await touchPage.setViewportSize(viewport);
			expect(
				await balanceText.evaluate((element) => element.scrollWidth <= element.clientWidth),
			).toBe(true);
			const header = touchPage.locator("header");
			const walletSlot = touchPage.getByTestId("global-wallet-balance-slot");
			await expectNoHorizontalOverflow(header, `Wallet header at ${viewport.width}px`);
			await expectContainedInOwnerAndViewport(
				touchPage,
				walletControl,
				walletSlot,
				`Wallet header control at ${viewport.width}px touch`,
			);
			await _expectControlsDoNotOverlap(
				[
					touchPage.getByRole("button", { name: "Toggle Sidebar" }),
					header.locator('[data-slot="separator"]'),
					header.locator('[data-slot="breadcrumb-list"]'),
					walletControl,
					touchPage.getByRole("button", { name: "Notifications", exact: true }),
				],
				`Wallet header at ${viewport.width}px touch`,
			);
		}
	} finally {
		await touchContext.close();
	}
});

test("Wallet auto-reload authorizes and replaces its dedicated card responsively", async ({
	page,
}) => {
	const errors = collectBrowserErrors(page);
	const walletSetupCreates: Array<{ body: string; idempotencyKey: string | null }> = [];
	const walletSetupFinalizes: string[] = [];
	await stubWalletStripeSetup(page);
	await stubHostedApi(page, {
		walletSetupCreates,
		walletSetupFinalizeFailures: 1,
		walletSetupFinalizes,
	});
	await page.setViewportSize({ width: 1280, height: 800 });
	const settingsDialog = await _gotoHostedSettingsDialog(page, "billing-wallet");
	const autoReload = settingsDialog.getByTestId("auto-reload-section");
	await expect(autoReload.getByRole("switch", { name: "Auto-reload" })).not.toBeChecked();
	await autoReload.getByRole("switch", { name: "Auto-reload" }).click();
	await autoReload.getByRole("button", { name: "Review and authorize" }).click();

	let setupDialog = page.getByRole("dialog", { name: "Authorize a card for auto-reload" });
	await expect(setupDialog).toContainText(
		"Each reload adds $25.00, plus any amount needed to bring a negative balance back to $0.",
	);
	await expect(setupDialog).toContainText(
		"charges it off-session when your balance drops below $5.00",
	);
	await expect(setupDialog).toContainText("You can disable auto-reload at any time.");
	await expect(setupDialog.getByText("Mock Wallet card form", { exact: true })).toBeVisible();
	await expectNoHorizontalOverflow(setupDialog, "desktop Wallet card setup");
	await _expectControlsDoNotOverlap(
		[
			setupDialog.getByRole("button", { name: "Cancel" }),
			setupDialog.getByRole("button", { name: "Authorize card and enable auto-reload" }),
		],
		"desktop Wallet card setup actions",
	);
	await expect.poll(() => walletSetupCreates.length).toBe(1);
	const firstStart = walletSetupCreates[0];
	expect(firstStart?.idempotencyKey).toBeTruthy();
	expect(JSON.parse(firstStart?.body ?? "{}")).toEqual({
		auto_reload_amount_cents: 2_500,
		auto_reload_monthly_cap_cents: 10_000,
		auto_reload_threshold_usd: "5",
		consent_version: "wallet_auto_reload_off_session_v2",
	});
	expect(await page.evaluate(() => window.__stripeWalletAppearanceThemes)).toContain("stripe");
	const initialClientSecrets = await page.evaluate(() => window.__stripeWalletClientSecrets ?? []);
	expect(new Set(initialClientSecrets)).toEqual(new Set(["seti_wallet_1_secret_mock_1"]));

	await page.locator("html").evaluate((element) => element.classList.add("dark"));
	await expect
		.poll(() => page.evaluate(() => window.__stripeWalletAppearanceThemes))
		.toContain("night");
	expect(await page.evaluate(() => window.__stripeWalletClientSecrets)).toHaveLength(
		initialClientSecrets.length,
	);
	await setupDialog.getByRole("button", { name: "Authorize card and enable auto-reload" }).click();
	await expect.poll(() => walletSetupFinalizes.length).toBe(1);
	await expect(
		setupDialog.getByRole("button", { name: "Retry enabling auto-reload" }),
	).toBeVisible();
	expect(await page.evaluate(() => window.__stripeWalletConfirmCalls)).toBe(1);
	await setupDialog.getByRole("button", { name: "Retry enabling auto-reload" }).click();
	await expect.poll(() => walletSetupFinalizes.length).toBe(2);
	await expect(setupDialog).toHaveCount(0);
	await expect(autoReload.getByText("Visa ending in 4242", { exact: true })).toBeVisible();
	await expect(autoReload.getByRole("button", { name: "Replace card" })).toBeVisible();
	expect(JSON.parse(walletSetupFinalizes[0] ?? "{}")).toEqual({
		setup_identity: `wsetup_${"a".repeat(64)}`,
		setup_intent_id: "seti_wallet_1",
	});
	expect(walletSetupFinalizes[1]).toBe(walletSetupFinalizes[0]);
	const firstReturnUrl = new URL(
		(await page.evaluate(() => window.__stripeWalletReturnUrls?.[0])) ?? "",
	);
	expect(firstReturnUrl.searchParams.get("wallet_setup_return")).toBe("1");
	expect(firstReturnUrl.searchParams.get("wallet_setup_id")).toBe(`wsetup_${"a".repeat(64)}`);
	expect(firstReturnUrl.search).not.toContain("secret");

	await page.setViewportSize({ width: 375, height: 700 });
	await autoReload.getByRole("button", { name: "Replace card" }).click();
	setupDialog = page.getByRole("dialog", { name: "Replace auto-reload card" });
	await expect(setupDialog.getByText("Mock Wallet card form", { exact: true })).toBeVisible();
	await expectNoHorizontalOverflow(page.locator("html"), "mobile Wallet settings document");
	await expectNoHorizontalOverflow(setupDialog, "mobile Wallet card setup");
	await _expectControlsDoNotOverlap(
		[
			setupDialog.getByRole("button", { name: "Cancel" }),
			setupDialog.getByRole("button", { name: "Authorize card and enable auto-reload" }),
		],
		"mobile Wallet card setup actions",
	);
	await expect.poll(() => walletSetupCreates.length).toBe(2);
	const secondStart = walletSetupCreates[1];
	expect(secondStart?.body).toBe(firstStart?.body);
	expect(secondStart?.idempotencyKey).toBeTruthy();
	expect(secondStart?.idempotencyKey).not.toBe(firstStart?.idempotencyKey);
	expect(new Set(await page.evaluate(() => window.__stripeWalletClientSecrets ?? []))).toEqual(
		new Set(["seti_wallet_1_secret_mock_1", "seti_wallet_2_secret_mock_2"]),
	);
	await setupDialog.getByRole("button", { name: "Authorize card and enable auto-reload" }).click();
	await expect.poll(() => walletSetupFinalizes.length).toBe(3);
	await expect(autoReload.getByText("Mastercard ending in 4444", { exact: true })).toBeVisible();
	expect(await page.evaluate(() => window.__stripeWalletConfirmCalls)).toBe(2);
	await autoReload.getByRole("switch", { name: "Auto-reload" }).click();
	await autoReload.getByRole("button", { name: "Disable auto-reload" }).click();
	await expect(autoReload.getByRole("switch", { name: "Auto-reload" })).not.toBeChecked();
	await expect(autoReload.getByText("Mastercard ending in 4444", { exact: true })).toHaveCount(0);
	await expect(autoReload.getByRole("button", { name: "Replace card" })).toHaveCount(0);
	await page.goto(
		"/channels?settings=billing-wallet&keep=1&wallet_payment_return=1&wallet_payment_flow=auto_reload&payment_intent=pi_auto_reload_return&payment_intent_client_secret=pi_auto_reload_return_secret_mock&redirect_status=succeeded#billing",
	);
	await expect(page.getByText("Auto-reload payment confirmed", { exact: true })).toBeVisible();
	await expect(page.getByText("Payment accepted", { exact: true })).toHaveCount(0);
	await expect
		.poll(() => page.evaluate(() => `${window.location.search}${window.location.hash}`))
		.toBe("?settings=billing-wallet&keep=1#billing");
	const expectedFinalizeErrors = errors.filter((error) =>
		error.includes("503 (Service Unavailable)"),
	);
	expect(expectedFinalizeErrors).toHaveLength(1);
	const unexpectedErrors = errors.filter((error) => !expectedFinalizeErrors.includes(error));
	expect(unexpectedErrors, `Wallet card authorization: ${unexpectedErrors.join(" | ")}`).toEqual(
		[],
	);
});

test("a partner link offers the ordinary card trial", async ({ page }) => {
	const trialOfferRequests: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/v2/subscription/trial-offer")
			trialOfferRequests.push(request.url());
	});
	await stubCompletedStripeCheckout(page);
	await stubHostedApi(page, {
		deployments: [includedBasicDeployment],
		plans: [
			{
				...basicPlan,
				offers: basicPlan.offers.map((offer) => ({ ...offer, card_trial_period_days: 7 })),
			},
		],
		checkoutResponses: [
			{
				status: 200,
				body: {
					flow_type: "checkout_session",
					funding_source: "stripe",
					action_url: null,
					checkout_url: "https://checkout.stripe.test/session",
					client_secret: "cs_test_partner_link_trial",
					trial_period_days: 7,
				},
			},
		],
	});
	await page.goto("/deploy?deploy_profile=sui");
	await page.getByRole("button", { name: /^Configure inside agent/ }).click();
	await expect(page.getByText("7-day free trial", { exact: true }).first()).toBeVisible();
	await expect(page.getByText("No card required", { exact: true })).toHaveCount(0);
	await expect(page.getByText("Preinstalled plugins", { exact: true })).toHaveCount(0);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const checkout = page.getByRole("dialog", { name: /Complete .* checkout/ });
	await expect(checkout.getByText("Mock secure payment form")).toBeVisible();
	expect(trialOfferRequests).toEqual([]);
});

test("cardless trial stays cardless during a pending Stripe update", async ({ page }) => {
	// Only a partner channel can offer a cardless trial, and iforge keeps those unreachable
	// (deploy-channel-gate.iforge.test.ts). The checkout code behind it is kept, so this test
	// opens the gate for its own page.
	await replaceInAppModule(
		page,
		"/src/hosted/billing/deploy/deploy-wizard.tsx",
		/\bfalse \? resolveDeployChannel\(/,
		"true ? resolveDeployChannel(",
	);
	await stubCompletedStripeCheckout(page, true);
	await stubHostedApi(page, {
		deployments: [includedBasicDeployment],
		plans: [
			{
				...basicPlan,
				offers: basicPlan.offers.map((offer) => ({ ...offer, card_trial_period_days: 7 })),
			},
		],
		checkoutResponses: [
			{
				status: 200,
				body: {
					flow_type: "checkout_session",
					funding_source: "stripe",
					action_url: null,
					checkout_url: "https://checkout.stripe.test/session",
					client_secret: "cs_test_cardless_trial",
					trial_period_days: 7,
				},
			},
		],
	});
	await page.route(`${DEPLOY_API}/v2/subscription/trial-offer?channel=sui`, (route) =>
		fulfillJson(route, { cardless_trial: true }),
	);
	await page.goto("/deploy?deploy_profile=sui");
	await page.getByRole("button", { name: /^Configure inside agent/ }).click();
	await expect(page.getByText("No card required", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const checkout = page.getByRole("dialog", { name: /Complete .* checkout/ });
	const startTrial = checkout.getByRole("button", { name: "Start free trial" });
	await expect(startTrial).toBeDisabled();
	await expect(checkout.getByText("Mock secure payment form")).toHaveCount(0);

	await page.evaluate(() => window.dispatchEvent(new Event("stripe-checkout-ready")));
	await expect(startTrial).toBeEnabled();
	await expect(checkout.getByText("Mock secure payment form")).toHaveCount(0);
});

for (const entry of ["inline", "return"] as const) {
	test(`rejected trial refreshes eligibility after ${entry} checkout`, async ({ page }) => {
		let rejected = false;
		const checkoutRequests: string[] = [];
		await stubCompletedStripeCheckout(page);
		await stubHostedApi(page, {
			checkoutRequests,
			checkoutResponses: [
				{
					status: 200,
					body: {
						flow_type: "checkout_session",
						funding_source: "stripe",
						action_url: null,
						checkout_url: "https://checkout.stripe.test/session",
						client_secret: "cs_test_rejected_trial",
						trial_period_days: 7,
					},
				},
			],
			deployments: [includedBasicDeployment],
			plans: [basicPlan],
		});
		await page.route("**/v2/subscription/plans", (route) =>
			fulfillJson(route, [
				{
					...basicPlan,
					offers: basicPlan.offers.map((offer) => ({
						...offer,
						card_trial_period_days: rejected ? null : 7,
					})),
				},
			]),
		);
		await page.route("**/v2/deployments/by-request/**", (route) => {
			rejected = true;
			return fulfillJson(route, {
				deploy_request_id: "rejected-trial",
				request_status: "failed",
				failure_code: "trial_ineligible",
				lineage_tail: null,
			});
		});
		await page.goto(
			entry === "return"
				? "/deploy?session_id=cs_trial&deploy_request_id=rejected-trial"
				: "/deploy",
		);
		if (entry === "inline") {
			await expect(page.getByText("7-day free trial", { exact: true }).first()).toBeVisible();
			await page.getByRole("button", { name: "Continue" }).click();
			await page
				.getByRole("dialog", { name: /Complete .* checkout/ })
				.getByRole("button", { name: "Subscribe", exact: true })
				.click();
		}
		await expect(page.getByText("Free trial unavailable", { exact: true })).toBeVisible();
		await expect(page.getByText("7-day free trial", { exact: true })).toHaveCount(0);
		await expect(page.getByText("Checkout status refreshed", { exact: true })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
	});
}

for (const runtime of ["openclaw", "hermes"] as const) {
	for (const fundingSource of ["stripe", "wallet"] as const) {
		test(`replayed ${runtime} ${fundingSource} checkout opens the authoritative Agent`, async ({
			page,
		}) => {
			const retryDetail = runtime === "openclaw" && fundingSource === "wallet";
			const created: DeploymentMutationFixture = {
				...paidBasicDeployment,
				id: "hdep_replayed_checkout",
				name: "Replayed Agent",
				status: "creating",
				config_info: { ...paidBasicDeployment.config_info, runtime },
			};
			const checkoutRequests: string[] = [];
			const detailRequests: string[] = [];
			await stubHostedApi(page, {
				deployments: [
					includedBasicDeployment,
					{ ...paidBasicDeployment, status: "stopped" },
					created,
				],
				plans: [basicPlan],
				walletState: { ...walletState, balance_usd: "500.00" },
				checkoutRequests,
				checkoutResponses: [
					{
						status: 202,
						body: {
							flow_type: "subscription_activation",
							funding_source: fundingSource,
							subscription_id: 42,
							deployment_id: created.id,
							agent_id: "00000000-0000-4000-8000-000000000000",
							deployment_name: created.name,
							metadata_generation: 1,
							checkout_url: "",
						},
					},
				],
				deploymentDetailRequests: detailRequests,
				deploymentDetailResponses: retryDetail
					? [
							// The wizard retries a busy read twice by itself before it asks the owner.
							...Array.from({ length: 3 }, () => ({
								status: 503,
								body: { detail: "Temporarily unavailable" },
							})),
							{ status: 200, body: created },
						]
					: [{ status: 200, body: created }],
				cloudAgentNotFoundIds: [fixtureAgentId(created)],
			});
			await page.goto("/deploy");
			await expect(
				page
					.getByTestId("app-sidebar-agent-rail")
					.getByRole("button", { name: created.name, exact: true }),
			).toBeVisible();
			if (runtime === "openclaw") await page.getByRole("button", { name: /OpenClaw/i }).click();
			if (fundingSource === "wallet")
				await page
					.locator("form")
					.getByRole("button", { name: /Wallet balance/ })
					.click();
			await page
				.getByTestId("deploy-action-bar")
				.getByRole("button", {
					name: fundingSource === "wallet" ? "Pay & deploy" : "Continue",
					exact: true,
				})
				.click();
			if (retryDetail) {
				await expect(
					page.getByText("Retrying loads the deployed agent without creating another one."),
				).toBeVisible();
				await page.getByTestId("deploy-action-bar").getByRole("button", { name: /Retry/ }).click();
			}
			await expect(page).toHaveURL(`/agents/${fixtureAgentId(created)}`);
			await expect(page.getByRole("heading", { name: "Deploy an Agent" })).toHaveCount(0);
			await expect(page.getByTestId("hosted-initial-deployment-panel")).toBeVisible();
			await expect(page.getByText("Agent couldn’t be opened", { exact: true })).toHaveCount(0);
			expect(checkoutRequests).toHaveLength(1);
			expect(JSON.parse(checkoutRequests[0] ?? "{}")).toMatchObject({
				funding_source: fundingSource,
				deploy_config: { runtime },
			});
			expect(detailRequests).toEqual(Array(retryDetail ? 4 : 1).fill(created.id));
		});
	}
}

test("paid checkout waits for deployment membership before navigation without LRO convergence", async ({
	page,
}) => {
	let releaseDetail = () => {};
	const detailGate = new Promise<void>((resolve) => {
		releaseDetail = resolve;
	});
	const checkoutRequests: string[] = [];
	const deploymentDetailRequests: string[] = [];
	const deploymentRequestReads: string[] = [];
	const operationPollRequests: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (path.startsWith("/v2/operations/")) operationPollRequests.push(path);
	});
	await stubCompletedStripeCheckout(page);
	const startingDeployment: DeploymentMutationFixture = {
		...paidBasicDeployment,
		id: "hdep_created",
		name: "Created Basic",
		status: "creating",
	};
	await stubHostedApi(page, {
		checkoutRequests,
		checkoutResponses: [
			{
				status: 200,
				body: {
					flow_type: "checkout_session",
					funding_source: "stripe",
					action_url: null,
					checkout_url: "https://checkout.stripe.test/session",
					client_secret: "cs_test_paid_checkout",
				},
			},
		],
		deploymentDetailRequests,
		deploymentRequestReads,
		deployments: [includedBasicDeployment],
		deploymentDetailResponses: [{ status: 200, body: startingDeployment }],
		deploymentDetailResponseGates: [detailGate],
		cloudAgentNotFoundIds: [fixtureAgentId(startingDeployment)],
		plans: [basicPlan],
		unfinishedDeploymentRequests: true,
	});
	await page.goto("/deploy");

	await page.getByRole("button", { name: "Continue" }).click();
	await expect.poll(() => checkoutRequests.length).toBe(1);
	expect(JSON.parse(checkoutRequests[0] ?? "{}")).toMatchObject({ ui_mode: "custom" });
	const checkoutDialog = page.getByRole("dialog", { name: /Complete .* checkout/ });
	await expect(checkoutDialog.getByText("Mock secure payment form", { exact: true })).toBeVisible();
	await checkoutDialog.getByRole("button", { name: "Subscribe", exact: true }).click();

	await expect.poll(() => deploymentRequestReads).toHaveLength(1);
	await expect.poll(() => deploymentDetailRequests).toEqual([startingDeployment.id]);
	await expect(page).toHaveURL("/deploy");
	releaseDetail();
	await expect(page).toHaveURL(`/agents/${fixtureAgentId(startingDeployment)}`);
	await expect(page.getByText("Setting up your agent…", { exact: true })).toBeVisible();
	await expect(page.getByTestId("hosted-initial-deployment-panel")).toBeVisible();
	// The overview behind the setup card is an inert preview, not reachable yet.
	await expect(page.getByRole("button", { name: "Chat on the web" })).toHaveCount(0);
	await expect(page.getByRole("link", { name: "Chat on the web" })).toHaveCount(0);
	expect(operationPollRequests).toEqual([]);
	await expect(page.getByText("Couldn’t deploy", { exact: true })).toHaveCount(0);
});

test("paid card subscription confirms an immediate quoted upgrade", async ({ page }) => {
	const errors = collectBrowserErrors(page);
	const planChangeRequests: string[] = [];
	const planQuoteRequests: string[] = [];
	await stubHostedApi(page, {
		deployments: [paidBasicDeployment],
		planChangeRequests,
		planChangeResponses: [
			planChangeResponse({
				operationId: "op_paid_card",
				subscriptionId: 42,
				fundingSource: "stripe",
				currentPlanSlug: "compute_basic",
				targetPlanSlug: "compute_performance",
				targetBillingTermMonths: 12,
				status: "awaiting_projection",
				effectiveAt: "2026-07-16T00:00:00Z",
			}),
		],
		planChangeOperationResponses: [
			{
				...planChangeResponse({
					operationId: "op_paid_card",
					subscriptionId: 42,
					fundingSource: "stripe",
					currentPlanSlug: "compute_basic",
					targetPlanSlug: "compute_performance",
					targetBillingTermMonths: 12,
					status: "complete",
					effectiveAt: "2026-07-16T00:00:00Z",
				}),
				status: 200,
				delayMs: 3_000,
			},
		],
		planQuoteRequests,
		planQuoteResponses: [
			planChangeQuoteResponse({
				operationId: "op_paid_card",
				subscriptionId: 42,
				fundingSource: "stripe",
				currentPlanSlug: "compute_basic",
				targetPlanSlug: "compute_performance",
				currentBillingTermMonths: 12,
				targetBillingTermMonths: 12,
				changeKind: "immediate_upgrade",
				effectiveAt: "2026-07-16T00:00:00Z",
				amountCents: 9_360,
				amountUsd: null,
			}),
		],
		plans: [basicPlan, performancePlan],
	});
	await gotoHostedAgentSettings(page, fixtureAgentId(paidBasicDeployment), "Sandbox");

	await page
		.locator('[data-slot="compute-subscription-card"]')
		.getByRole("button", { name: "Manage", exact: true })
		.click();
	const changeDialog = page.getByRole("dialog");
	await expect(changeDialog).toHaveAccessibleName("Manage compute subscription");
	await expect(
		changeDialog.getByRole("button", { name: "Plan & billing", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
	await changeDialog.getByRole("combobox", { name: "Compute plan" }).click();
	await page.getByRole("option", { name: "Builder", exact: true }).click();
	await changeDialog.getByRole("button", { name: "Review change" }).click();
	await expect.poll(() => planQuoteRequests.length).toBe(1);
	await expect(changeDialog.getByText("$93.60", { exact: true })).toBeVisible();
	await changeDialog.getByRole("button", { name: "Confirm upgrade" }).click();

	expect(JSON.parse(planQuoteRequests[0] ?? "{}")).toEqual({
		deployment_id: "hdep_paid",
		target_plan_slug: "compute_performance",
		target_billing_term_months: 12,
		funding_source: "stripe",
	});
	await expect.poll(() => planChangeRequests.length).toBe(1);
	expect(JSON.parse(planChangeRequests[0] ?? "{}")).toEqual({
		operation_id: "op_paid_card",
	});
	await expect(
		changeDialog.getByText("Still waiting for confirmation", { exact: true }),
	).toBeVisible();
	await changeDialog.getByRole("button", { name: "Close", exact: true }).last().click();
	await expect(changeDialog).not.toBeVisible();
	await expect(
		page
			.locator('[data-slot="compute-subscription-card"]')
			.getByRole("button", { name: "Manage", exact: true }),
	).toBeVisible();
	await expect(page.getByText("Plan changed", { exact: true })).toBeVisible();
	expect(errors, `paid card upgrade: ${errors.join(" | ")}`).toEqual([]);
});

test("paid card subscription switches future renewals to Wallet", async ({ page }) => {
	const errors = collectBrowserErrors(page);
	const planChangeRequests: string[] = [];
	const planQuoteRequests: string[] = [];
	await stubHostedApi(page, {
		deployments: [paidBasicDeployment],
		planChangeRequests,
		planChangeResponses: [
			planChangeResponse({
				operationId: "op_card_to_wallet",
				subscriptionId: 42,
				fundingSource: "wallet",
				currentPlanSlug: "compute_basic",
				targetPlanSlug: "compute_basic",
				targetBillingTermMonths: 12,
				changeKind: "funding_source_switch",
				status: "complete",
				effectiveAt: "2026-07-16T00:00:00Z",
			}),
		],
		planQuoteRequests,
		planQuoteResponses: [
			planChangeQuoteResponse({
				operationId: "op_card_to_wallet",
				subscriptionId: 42,
				fundingSource: "wallet",
				currentPlanSlug: "compute_basic",
				targetPlanSlug: "compute_basic",
				currentBillingTermMonths: 12,
				targetBillingTermMonths: 12,
				changeKind: "funding_source_switch",
				effectiveAt: "2026-07-16T00:00:00Z",
				amountCents: 0,
				amountUsd: "0.00",
			}),
		],
		plans: [basicPlan, performancePlan],
	});
	await gotoHostedAgentSettings(page, fixtureAgentId(paidBasicDeployment), "Sandbox");

	await page
		.locator('[data-slot="compute-subscription-card"]')
		.getByRole("button", { name: "Manage", exact: true })
		.click();
	const changeDialog = page.getByRole("dialog");
	await expect(changeDialog).toHaveAccessibleName("Manage compute subscription");
	await changeDialog.getByRole("button", { name: "Payment source", exact: true }).click();
	await changeDialog.getByRole("button", { name: "Wallet", exact: true }).click();
	await changeDialog.getByRole("button", { name: "Review change" }).click();

	await expect.poll(() => planQuoteRequests.length).toBe(1);
	expect(JSON.parse(planQuoteRequests[0] ?? "{}")).toEqual({
		deployment_id: "hdep_paid",
		target_plan_slug: "compute_basic",
		target_billing_term_months: 12,
		funding_source: "wallet",
	});
	await expect(changeDialog.getByText("$0.00", { exact: true })).toBeVisible();
	await expect(changeDialog.getByText("Future renewals use wallet", { exact: true })).toBeVisible();
	await changeDialog.getByRole("button", { name: "Update payment source" }).click();

	await expect.poll(() => planChangeRequests.length).toBe(1);
	expect(JSON.parse(planChangeRequests[0] ?? "{}")).toEqual({
		operation_id: "op_card_to_wallet",
	});
	await expect(page.getByText("Payment method updated", { exact: true })).toBeVisible();
	await expect(page.getByText("Future renewals will use wallet.", { exact: true })).toBeVisible();
	expect(errors, `card to Wallet switch: ${errors.join(" | ")}`).toEqual([]);
});

test("accepted plan change recovers from the deployment projection after refresh", async ({
	page,
}) => {
	const errors = collectBrowserErrors(page);
	const planChangeRequests: string[] = [];
	const operation = (status: "awaiting_projection" | "complete") =>
		planChangeResponse({
			operationId: "op_recovered_card",
			subscriptionId: 42,
			fundingSource: "stripe",
			currentPlanSlug: "compute_basic",
			targetPlanSlug: "compute_performance",
			targetBillingTermMonths: 12,
			status,
			effectiveAt: "2026-07-16T00:00:00Z",
		});
	const pendingOperation = operation("awaiting_projection").body;
	const failedOperation: NonNullable<DeploymentRead["accepted_operation"]> = {
		...pendingOperation,
		done: true,
		error: { code: 9, message: "Plan change failed", details: [] },
	};
	const projectedDeployment = mutationDeploymentReadFixture(terminalFallbackDeployment);
	projectedDeployment.accepted_operation = {
		...pendingOperation,
		metadata: { ...pendingOperation.metadata, deploymentId: projectedDeployment.resource.id },
	};
	const terminalDeployment = {
		...projectedDeployment,
		accepted_operation: {
			...failedOperation,
			metadata: { ...failedOperation.metadata, deploymentId: projectedDeployment.resource.id },
		},
	};
	const deployments: DeploymentRead[] = [projectedDeployment];

	await stubHostedApi(page, {
		deployments,
		planChangeRequests,
		plans: [basicPlan, performancePlan],
	});
	await page.route(`${DEPLOY_API}/v2/${pendingOperation.name}`, async (route) => {
		deployments[0] = terminalDeployment;
		await fulfillJson(route, terminalDeployment.accepted_operation);
	});
	await gotoHostedAgentSettings(page, fixtureAgentId(terminalFallbackDeployment), "Sandbox");
	await page.reload();

	await page.getByRole("button", { name: "Check subscription change status" }).click();
	const recoveryDialog = page.getByRole("dialog", { name: "Check subscription change status" });
	await expect(
		recoveryDialog.getByText(
			"This subscription change was already accepted. Checking its status will not submit another request or charge.",
			{ exact: true },
		),
	).toBeVisible();
	await recoveryDialog.getByRole("button", { name: "Check status", exact: true }).click();
	await expect(page.getByText("Couldn’t update subscription", { exact: true })).toBeVisible();
	await expect(recoveryDialog).toBeHidden();
	await expect(
		page.getByText("Starting a new subscription for an existing agent isn’t available yet.", {
			exact: true,
		}),
	).toBeVisible();
	expect(planChangeRequests).toEqual([]);
	expect(errors, `recovered plan change: ${errors.join(" | ")}`).toEqual([]);
});

// ── Plans page: one card for each tier the catalog sells ─────────────────────

const PLANS_PAGE = "/channels?settings=billing-plan";

const planCards = (page: Page) =>
	page.getByTestId("settings-dialog").locator('[data-testid^="plan-card-"]');
const choosePlan = (page: Page) =>
	page.getByTestId("settings-dialog").getByRole("button", { name: /^Choose / });

test("the plans page sells three tiers, and Power is bought without an agent", async ({ page }) => {
	const checkoutRequests: string[] = [];
	const subscriptionQuoteRequests: string[] = [];
	// Out of table order: the page orders the cards, not the catalog.
	await stubHostedApi(page, {
		plans: [powerPlan, basicPlan, performancePlan],
		checkoutRequests,
		subscriptionQuoteRequests,
	});
	await page.goto(PLANS_PAGE);
	await expect(choosePlan(page)).toHaveText(["Choose Sandbox", "Choose Builder", "Choose Power"]);

	const tiers = [
		{
			slug: "compute_basic",
			label: "Sandbox",
			capacity: "Up to 2 vCPU · 4 GB RAM · 20 GB storage",
			monthly: "$10.00/mo",
			annual: "$100.00/yr",
			annualMonthly: "$8.33/mo",
		},
		{
			slug: "compute_performance",
			label: "Builder",
			capacity: "Up to 4 vCPU · 8 GB RAM · 40 GB storage",
			monthly: "$20.00/mo",
			annual: "$200.00/yr",
			annualMonthly: "$16.66/mo",
		},
		{
			slug: "compute_power",
			label: "Power",
			capacity: "Up to 8 vCPU · 16 GB RAM · 80 GB storage",
			monthly: "$40.00/mo",
			annual: "$400.00/yr",
			annualMonthly: "$33.33/mo",
		},
	];
	await expect(planCards(page)).toHaveCount(tiers.length);
	for (const [index, tier] of tiers.entries()) {
		const card = planCards(page).nth(index);
		await expect(card).toHaveAttribute("data-testid", `plan-card-${tier.slug}`);
		await expect(card.getByText(tier.label, { exact: true })).toBeVisible();
		await expect(card.getByText(`${tier.label} subscription`, { exact: true })).toBeVisible();
		await expect(card.getByText(tier.capacity, { exact: true })).toBeVisible();
		await expect(card.getByText("Choose OpenClaw or Hermes", { exact: true })).toBeVisible();
		await expect(card.getByText(tier.monthly, { exact: true })).toBeVisible();
	}

	await page.getByRole("tab", { name: "Annual", exact: true }).click();
	for (const [index, tier] of tiers.entries()) {
		const card = planCards(page).nth(index);
		await expect(card.getByText(tier.annual, { exact: true })).toBeVisible();
		await expect(card.getByText(tier.annualMonthly, { exact: true })).toBeVisible();
	}

	await page.getByRole("button", { name: "Choose Power" }).click();
	const checkout = page.getByRole("dialog", { name: "Subscribe to Compute Power" });
	await expect(checkout.getByText("Power · Annual", { exact: true })).toBeVisible();
	await expect(checkout.getByText("$400.00/yr", { exact: true })).toBeVisible();

	await checkout.getByRole("button", { name: "Wallet" }).click();
	await expect(checkout.getByRole("button", { name: "Pay $400.00 from Wallet" })).toBeVisible();
	expect(JSON.parse(subscriptionQuoteRequests[0] ?? "{}")).toMatchObject({
		plan_slug: "compute_power",
		billing_term_months: 12,
	});

	await checkout.getByRole("button", { name: "Card" }).click();
	await checkout.getByRole("button", { name: "Continue to card checkout" }).click();
	await expect.poll(() => checkoutRequests.length).toBe(1);
	const request = JSON.parse(checkoutRequests[0] ?? "{}");
	expect(request).toMatchObject({
		plan_slug: "compute_power",
		billing_term_months: 12,
		funding_source: "stripe",
		subscription_selection: { mode: "new" },
	});
	// A plan alone: no deploy config, upgrade target or agent.
	expect(Object.keys(request).sort()).toEqual([
		"billing_term_months",
		"funding_source",
		"plan_slug",
		"subscription_selection",
		"ui_mode",
	]);
});

test("a catalog with two tiers shows two plan cards and no gap", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await stubHostedApi(page, { plans: [basicPlan, powerPlan] });
	await page.goto(PLANS_PAGE);
	await expect(choosePlan(page)).toHaveText(["Choose Sandbox", "Choose Power"]);
	await expect(planCards(page)).toHaveCount(2);
	const gaps = await planCards(page).evaluateAll((cards) => {
		const grid = cards[0]?.parentElement?.getBoundingClientRect();
		const first = cards[0]?.getBoundingClientRect();
		const last = cards.at(-1)?.getBoundingClientRect();
		if (!grid || !first || !last) return null;
		return [first.left - grid.left, grid.right - last.right, last.top - first.top];
	});
	expect(gaps?.map((gap) => Math.round(Math.abs(gap)))).toEqual([0, 0, 0]);
});

test("a catalog with no plan says so on the plans page and reloads", async ({ page }) => {
	await stubHostedApi(page);
	let sold: unknown[] = [];
	await page.route("**/v2/subscription/plans", (route) => fulfillJson(route, sold));
	await page.goto(PLANS_PAGE);
	const dialog = page.getByTestId("settings-dialog");
	await expect(
		dialog.getByText("No compute plans are available right now", { exact: true }),
	).toBeVisible();
	await expect(
		dialog.getByText("Reload the plans, or try again in a few minutes.", { exact: true }),
	).toBeVisible();
	await expect(choosePlan(page)).toHaveCount(0);
	await expect(dialog.getByRole("tab", { name: "Annual", exact: true })).toHaveCount(0);

	sold = [basicPlan, performancePlan, powerPlan];
	await dialog.getByRole("button", { name: "Reload plans" }).click();
	await expect(choosePlan(page)).toHaveCount(3);
	await expect(
		dialog.getByText("No compute plans are available right now", { exact: true }),
	).toHaveCount(0);
});

for (const { width, rows } of [
	{ width: 390, rows: 3 },
	{ width: 1280, rows: 1 },
]) {
	test(`the three plan cards show every figure at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 1600 });
		await stubHostedApi(page, { plans: [basicPlan, performancePlan, powerPlan] });
		await page.goto(PLANS_PAGE);
		await page.getByRole("tab", { name: "Annual", exact: true }).click();
		await expect(planCards(page)).toHaveCount(3);
		// The dialog stops at 820px; the screenshot shall hold all three cards.
		await page.addStyleTag({
			content: '[data-testid="settings-dialog"] { height: calc(100dvh - 2rem) !important; }',
		});

		const boxes = await planCards(page).evaluateAll((cards) =>
			cards.map((card) => {
				const box = card.getBoundingClientRect();
				return { top: Math.round(box.top), height: Math.round(box.height) };
			}),
		);
		expect(new Set(boxes.map((box) => box.top)).size).toBe(rows);
		if (rows === 1) expect(new Set(boxes.map((box) => box.height)).size).toBe(1);

		// Nothing is cut off: no card, text or page scrolls sideways.
		const clipped = await planCards(page).evaluateAll((cards) =>
			cards.flatMap((card) =>
				[card, ...card.querySelectorAll("*")]
					.filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth)
					.map((node) => node.textContent),
			),
		);
		expect(clipped).toEqual([]);
		await expectNoHorizontalOverflow(
			page.getByTestId("settings-dialog"),
			`plans page at ${width}px`,
		);
		await planCards(page).last().scrollIntoViewIfNeeded();
		await page.screenshot({
			path: testInfo.outputPath(`plans-${width}.png`),
			animations: "disabled",
		});
	});
}

// ── The price an owner reads is the price that is charged (08.2 review, WR-01) ───────────────
// Every amount here is made up.

/** Sandbox, sold by the month only, at `cents`. */
const sandboxAt = (cents: number) => ({
	...basicPlan,
	price_cents: cents,
	offers: [
		{
			billing_term_months: 1,
			price_cents: cents,
			effective_monthly_price_cents: cents,
			discount_percent: 0,
		},
	],
});

const cardSession = (clientSecret: string) => ({
	status: 200,
	body: {
		flow_type: "checkout_session",
		funding_source: "stripe",
		action_url: null,
		checkout_url: "",
		client_secret: clientSecret,
	},
});

/** The checkout requests a page sends, with the key each was sent under. */
function recordCheckouts(page: Page) {
	const sent: { key: string | undefined; body: Record<string, unknown> }[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname !== "/v2/subscription/checkout") return;
		if (request.method() !== "POST") return;
		sent.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
	});
	return sent;
}

/** The owner comes back to the tab after the plans have gone stale. */
async function returnAfterSixMinutes(page: Page) {
	await page.clock.fastForward("06:00");
	await page.evaluate(() =>
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
	);
}

const priceChanged = (page: Page) =>
	page.locator("[data-sonner-toast]").filter({ hasText: "The price has changed" });
/** A message stays while the pointer is on it, and it lies over the form's own button. */
async function messagesGone(page: Page) {
	await page.mouse.move(0, 0);
	await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
}
const cardForm = (page: Page) => page.getByText("Mock secure payment form", { exact: true });
const dueNow = (page: Page) => page.getByTestId("checkout-due-now");

test("a card checkout left open before a price change is not used after it", async ({ page }) => {
	await page.clock.install();
	const sent = recordCheckouts(page);
	await stubCompletedStripeCheckout(page, false, { cs_test_old: 1_000, cs_test_new: 1_400 });
	await stubHostedApi(page, {
		deployments: [],
		checkoutResponses: [
			cardSession("cs_test_old"),
			cardSession("cs_test_old"),
			cardSession("cs_test_new"),
		],
	});
	let cents = 1_000;
	await page.route("**/v2/subscription/plans", (route) => fulfillJson(route, [sandboxAt(cents)]));
	await page.goto("/deploy");
	const next = page.getByTestId("deploy-action-bar").getByRole("button", { name: "Continue" });
	const checkout = page.getByRole("dialog", { name: /Complete .* checkout/ });

	for (const _visit of [1, 2]) {
		await next.click();
		await expect(cardForm(page)).toBeVisible();
		await expect(dueNow(page)).toHaveText("Due now$10.00");
		await checkout.getByRole("button", { name: "Close" }).click();
		await expect(checkout).toHaveCount(0);
	}
	expect(sent[1]?.key).toBe(sent[0]?.key);

	cents = 1_400;
	await returnAfterSixMinutes(page);
	await expect(page.getByTestId("deploy-amount")).toContainText("$14.00");
	await next.click();
	await expect(cardForm(page)).toBeVisible();
	await expect(dueNow(page)).toHaveText("Due now$14.00");
	await expect(checkout.getByText("$14.00/mo", { exact: true })).toBeVisible();
	// No agent is included in any plan, so a first one is not an additional one.
	await expect(
		checkout.getByText("Per Cloud Agent on Sandbox, billed monthly.", { exact: true }),
	).toBeVisible();
	await expect(checkout.getByRole("button", { name: "Subscribe", exact: true })).toBeEnabled();
	expect(sent).toHaveLength(3);
	expect(sent[2]?.key).not.toBe(sent[0]?.key);
});

for (const surface of ["deploy form", "plans page"] as const) {
	test(`the ${surface} stops a card checkout that bills another price than it showed`, async ({
		page,
	}) => {
		const sent = recordCheckouts(page);
		await stubCompletedStripeCheckout(page, false, { cs_test_moved: 1_400, cs_test_again: 1_400 });
		await stubHostedApi(page, {
			deployments: [],
			checkoutResponses: [cardSession("cs_test_moved"), cardSession("cs_test_again")],
		});
		// The price moves after the page has read it, and before the session is made.
		await page.route("**/v2/subscription/plans", (route) =>
			fulfillJson(route, [sandboxAt(sent.length ? 1_400 : 1_000)]),
		);
		const start = async () => {
			if (surface === "deploy form") {
				await page
					.getByTestId("deploy-action-bar")
					.getByRole("button", { name: "Continue" })
					.click();
				return;
			}
			await choosePlan(page).click();
			await page.getByRole("button", { name: "Continue to card checkout" }).click();
		};
		await page.goto(surface === "deploy form" ? "/deploy" : PLANS_PAGE);
		await start();
		await expect(priceChanged(page)).toContainText("Review the current price, then try again.");
		await expect(cardForm(page)).toHaveCount(0);
		await expect(page.getByRole("button", { name: /^Subscribe/ })).toHaveCount(0);
		await expect(
			surface === "deploy form"
				? page.getByTestId("deploy-amount")
				: page.getByTestId("plan-card-compute_basic"),
		).toContainText("$14.00");

		await messagesGone(page);
		await start();
		await expect(cardForm(page)).toBeVisible();
		await expect(dueNow(page)).toHaveText("Due now$14.00");
		expect(sent).toHaveLength(2);
		expect(sent[1]?.key).not.toBe(sent[0]?.key);
	});

	test(`the ${surface} asks again before the wallet pays another price than it showed`, async ({
		page,
	}) => {
		const sent = recordCheckouts(page);
		let cents = 1_000;
		let quotes = 0;
		await stubHostedApi(page, {
			deployments: [],
			// The first send is never answered in a way that says whether it was paid.
			checkoutResponses: [{ status: 500, body: { detail: "No answer" } }],
		});
		await page.route("**/v2/subscription/plans", (route) => fulfillJson(route, [sandboxAt(cents)]));
		await page.route("**/v2/subscription/quote", (route) => {
			quotes += 1;
			return fulfillJson(route, {
				...walletSubscriptionQuote({
					planSlug: "compute_basic",
					billingTermMonths: 1,
					termPriceCents: cents,
					debitAmountUsd: (cents / 100).toFixed(2),
					balanceBeforeUsd: "50.00",
					balanceAfterUsd: (50 - cents / 100).toFixed(2),
				}),
				// Like the service: every quote has its own expiry.
				expires_at: `2099-01-01T00:00:${String(quotes).padStart(2, "0")}Z`,
			});
		});
		let pay = page.getByRole("button", { name: "Pay & deploy" });
		const shown = page.getByTestId("deploy-amount");
		if (surface === "deploy form") {
			await page.goto("/deploy");
			await page
				.locator("form")
				.getByRole("button", { name: /Wallet balance/ })
				.click();
			await expect(shown).toContainText("$10.00");
		} else {
			await page.goto(PLANS_PAGE);
			await choosePlan(page).click();
			await page.getByRole("dialog").getByRole("button", { name: "Wallet", exact: true }).click();
			pay = page.getByRole("button", { name: /^Pay .* from Wallet$/ });
			await expect(pay).toHaveText("Pay $10.00 from Wallet");
		}
		await expect(pay).toBeEnabled();

		cents = 1_400;
		await pay.click();
		await expect(priceChanged(page)).toBeVisible();
		await expect(surface === "deploy form" ? shown : pay).toContainText("$14.00");
		expect(sent).toEqual([]);

		await messagesGone(page);
		await pay.click();
		await expect.poll(() => sent.length).toBe(1);
		expect(sent[0]?.body).toMatchObject({
			funding_source: "wallet",
			quote: { term_price_cents: 1_400 },
		});
		await expect(pay).toBeEnabled();
		await messagesGone(page);
		// The same request again: a changed body under the same key is refused, and a new key pays twice.
		await pay.click();
		await expect.poll(() => sent.length).toBe(2);
		expect(sent[1]).toEqual(sent[0]);
	});
}

test("a card checkout is never shown in a local currency", async ({ page }) => {
	await stubCompletedStripeCheckout(page);
	await stubHostedApi(page, {
		deployments: [],
		plans: [basicPlan],
		checkoutResponses: [cardSession("cs_test_currency")],
	});
	await page.goto("/deploy");
	await page.getByTestId("deploy-action-bar").getByRole("button", { name: "Continue" }).click();
	await expect(cardForm(page)).toBeVisible();
	expect(await page.evaluate(() => window.__stripeAdaptivePricing)).toEqual({ allowed: false });
});

// ── An owner cannot leave while a payment is prepared, or it is not sent ─────────────────────

/** Lets a test keep back the answers of one path until it says so. */
async function answersHeldBack(page: Page, url: string) {
	let hold = false;
	let waiting = 0;
	let release = () => {};
	let released = Promise.resolve();
	await page.route(url, async (route) => {
		if (hold) {
			waiting += 1;
			await released;
		}
		return route.fallback();
	});
	return {
		start: () => {
			hold = true;
			released = new Promise<void>((resolve) => {
				release = resolve;
			});
		},
		held: () => expect.poll(() => waiting).toBeGreaterThan(0),
		release: () => {
			hold = false;
			release();
		},
	};
}
/** Another page opens without a reload, as a link or the browser's Back does it. */
async function leaveFor(page: Page, path: string) {
	await page.evaluate((to) => window.history.pushState({}, "", to), path);
	await expect(page.getByRole("heading", { name: "Sessions", exact: true }).first()).toBeVisible();
}
const ACCESS = `${DEPLOY_API}/v1/me`;
const QUOTE = `${DEPLOY_API}/v2/subscription/quote`;

async function openWalletPlanCheckout(page: Page) {
	await page.goto(PLANS_PAGE);
	await choosePlan(page).click();
	const dialog = page.getByRole("dialog", { name: "Subscribe to Compute Sandbox" });
	await dialog.getByRole("button", { name: "Wallet", exact: true }).click();
	const pay = dialog.getByRole("button", { name: /^Pay .* from Wallet$/ });
	await expect(pay).toBeEnabled();
	return { dialog, pay };
}

for (const [step, url] of [
	["access is checked", ACCESS],
	["the wallet is quoted again", QUOTE],
] as const) {
	test(`the plan checkout cannot be left while ${step}`, async ({ page }) => {
		const sent = recordCheckouts(page);
		await stubHostedApi(page, { deployments: [], plans: [basicPlan] });
		const answers = await answersHeldBack(page, url);
		const { dialog, pay } = await openWalletPlanCheckout(page);
		answers.start();
		await pay.click();
		await answers.held();
		await expect(dialog.getByRole("button", { name: "Back to plans" })).toBeDisabled();
		await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(dialog).toBeVisible();
		expect(sent).toEqual([]);
		answers.release();
		await expect.poll(() => sent.length).toBe(1);
		await expect(dialog).toHaveCount(0);
	});
}

test("a plan checkout that has closed pays nothing", async ({ page }) => {
	const sent = recordCheckouts(page);
	await stubHostedApi(page, { deployments: [], plans: [basicPlan] });
	const answers = await answersHeldBack(page, QUOTE);
	const { dialog, pay } = await openWalletPlanCheckout(page);
	answers.start();
	await pay.click();
	await answers.held();
	// The browser's own Back closes it, whatever the dialog allows.
	await leaveFor(page, "/sessions");
	await expect(dialog).toHaveCount(0);
	const answered = page.waitForResponse(QUOTE);
	answers.release();
	await answered;
	await page.waitForTimeout(500);
	expect(sent).toEqual([]);
});

test("a deploy form that was left pays nothing", async ({ page }) => {
	const sent = recordCheckouts(page);
	await stubHostedApi(page, { deployments: [], plans: [basicPlan] });
	const answers = await answersHeldBack(page, QUOTE);
	await page.goto("/deploy");
	await page
		.locator("form")
		.getByRole("button", { name: /Wallet balance/ })
		.click();
	const pay = page.getByRole("button", { name: "Pay & deploy" });
	await expect(pay).toBeEnabled();
	answers.start();
	await pay.click();
	await answers.held();
	await leaveFor(page, "/sessions");
	const answered = page.waitForResponse(QUOTE);
	answers.release();
	await answered;
	await page.waitForTimeout(500);
	expect(sent).toEqual([]);
});

/** The plan change dialog of an agent, with a change to a month quoted and ready to confirm. */
async function openQuotedChange(page: Page, planChangeRequests: string[]) {
	const change = {
		operationId: "op_held",
		subscriptionId: 42,
		fundingSource: "stripe",
		currentPlanSlug: "compute_basic",
		targetPlanSlug: "compute_basic",
		targetBillingTermMonths: 1,
		effectiveAt: "2026-07-16T00:00:00Z",
	} as const;
	await stubHostedApi(page, {
		deployments: [paidBasicDeployment],
		plans: [basicPlan],
		planChangeRequests,
		planChangeResponses: [planChangeResponse({ ...change, status: "complete" })],
		planQuoteResponses: [
			planChangeQuoteResponse({
				...change,
				currentBillingTermMonths: 12,
				changeKind: "immediate_upgrade",
				amountCents: 500,
				amountUsd: null,
			}),
		],
	});
	const answers = await answersHeldBack(page, ACCESS);
	await gotoHostedAgentSettings(page, fixtureAgentId(paidBasicDeployment), "Sandbox");
	await page
		.locator('[data-slot="compute-subscription-card"]')
		.getByRole("button", { name: "Manage", exact: true })
		.click();
	const manage = page.getByRole("dialog", { name: "Manage compute subscription" });
	await manage.getByRole("tab", { name: /^Monthly/ }).click();
	const review = manage.getByRole("button", { name: "Review change" });
	return { answers, manage, review };
}

test("the plan change dialog cannot be left while access is checked", async ({ page }) => {
	const planChangeRequests: string[] = [];
	const { answers, manage, review } = await openQuotedChange(page, planChangeRequests);
	answers.start();
	await review.click();
	await answers.held();
	await expect(manage.getByRole("button", { name: "Cancel" })).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(manage).toBeVisible();
	answers.release();

	const confirm = page.getByRole("dialog", { name: "Change billing term" });
	await expect(confirm).toBeVisible();
	answers.start();
	await confirm.getByRole("button", { name: "Change billing term", exact: true }).click();
	await expect(confirm.getByRole("button", { name: "Back" })).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(confirm).toBeVisible();
	expect(planChangeRequests).toEqual([]);
	answers.release();
	await expect.poll(() => planChangeRequests.length).toBe(1);
});

test("a plan change whose page was left is not sent", async ({ page }) => {
	const planChangeRequests: string[] = [];
	const { answers, review } = await openQuotedChange(page, planChangeRequests);
	await review.click();
	const confirm = page.getByRole("dialog", { name: "Change billing term" });
	await expect(confirm).toBeVisible();
	answers.start();
	await confirm.getByRole("button", { name: "Change billing term", exact: true }).click();
	await answers.held();
	await leaveFor(page, "/sessions");
	await expect(confirm).toHaveCount(0);
	const answered = page.waitForResponse(ACCESS);
	answers.release();
	await answered;
	await page.waitForTimeout(500);
	expect(planChangeRequests).toEqual([]);
});
