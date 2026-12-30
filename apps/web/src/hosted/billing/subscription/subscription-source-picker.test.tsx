import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReusableSubscription } from "@/hosted/billing/contracts";
import { SubscriptionSourcePicker } from "@/hosted/billing/subscription/subscription-source-picker";

const reusableSubscription: ReusableSubscription = {
	subscription_id: "csub_reusable",
	plan_slug: "compute_basic",
	billing_term_months: 1,
	funding_source: "wallet",
	status: "active",
	currency: "usd",
	price_cents: 1_000,
	current_period_end: "2026-09-17T00:00:00Z",
	entitled_until: "2026-09-17T00:00:00Z",
	cancel_at_period_end: false,
};

describe("SubscriptionSourcePicker", () => {
	test("renders the selected reusable subscription and included option", () => {
		const markup = renderToStaticMarkup(
			<SubscriptionSourcePicker
				value={{ mode: "existing", subscriptionId: reusableSubscription.subscription_id }}
				onChange={() => undefined}
				reusableSubscriptions={[reusableSubscription]}
				isLoading={false}
				error={null}
				onRetry={() => undefined}
				showIncluded
			/>,
		);

		expect(markup).toContain('aria-pressed="true"');
		expect(markup).toContain("Plan price");
		expect(markup).toContain("Included");
	});

	test("shows store subscriptions as unavailable on Web without card or price details", () => {
		const storeSubscription: ReusableSubscription = {
			...reusableSubscription,
			subscription_id: "csub_store",
			funding_source: "store",
			price_cents: null,
			store_management: {
				contract_id: "11111111-1111-4111-8111-111111111111",
				provider: "play_store",
				product_id: "ai.clawdi.app.compute.basic.monthly",
				management_url: null,
				auto_renews: true,
				renews_or_ends_at: "2026-10-17T00:00:00Z",
				state: "grace",
			},
		};
		const markup = renderToStaticMarkup(
			<SubscriptionSourcePicker
				value={null}
				onChange={() => undefined}
				reusableSubscriptions={[storeSubscription]}
				isLoading={false}
				error={null}
				onRetry={() => undefined}
			/>,
		);

		expect(markup).toContain("Available in the iforge app");
		expect(markup).toContain("Google Play");
		expect(markup).toContain("Grace period");
		// Disabled choices render without a button; only "New paid subscription" is selectable.
		expect(markup.match(/<button/g)).toHaveLength(1);
		// iforge (06.1 UI-REVIEW): a disabled choice card blocks pointer events and dims its parts
		// (not the whole card), so the badge that explains why stays legible.
		expect(markup).toContain("pointer-events-none");
		expect(markup).toContain("opacity-60");
		expect(markup).not.toContain("Card");
		expect(markup).not.toContain("Plan price");
		expect(markup).not.toContain("$0 due now");
	});

	test.each([
		["compute_basic", "Sandbox"],
		["compute_performance", "Builder"],
		["compute_power", "Power"],
	] as const)("titles a reusable %s subscription %s", (planSlug, title) => {
		const markup = renderToStaticMarkup(
			<SubscriptionSourcePicker
				value={null}
				onChange={() => undefined}
				reusableSubscriptions={[{ ...reusableSubscription, plan_slug: planSlug }]}
				isLoading={false}
				error={null}
				onRetry={() => undefined}
			/>,
		);

		expect(markup).toContain(`>${title}<`);
	});

	const choice = (planSlug: ReusableSubscription["plan_slug"]) =>
		renderToStaticMarkup(
			<SubscriptionSourcePicker
				value={null}
				onChange={() => undefined}
				reusableSubscriptions={[{ ...reusableSubscription, plan_slug: planSlug }]}
				isLoading={false}
				error={null}
				onRetry={() => undefined}
			/>,
		);

	test.each([
		["compute_basic", "bg-identity-3-bg", "lucide-cpu"],
		["compute_performance", "bg-identity-8-bg", "lucide-zap"],
		["compute_power", "bg-identity-5-bg", "lucide-rocket"],
	] as const)("draws a reusable %s subscription with its tier's glyph and tint", (...tier) => {
		const [planSlug, tint, glyph] = tier;
		const markup = choice(planSlug);

		expect(markup).toContain(tint);
		expect(markup).toContain(glyph);
	});

	test("gives a slug nobody knows no tier's name or tint", () => {
		const markup = choice("compute_mystery" as ReusableSubscription["plan_slug"]);

		expect(markup).toContain(">Compute<");
		expect(markup).not.toContain("identity-");
	});

	test("offers only the subscription of a plan that the next agent will use", () => {
		const markup = renderToStaticMarkup(
			<SubscriptionSourcePicker
				value={{ mode: "existing", subscriptionId: "csub_reusable" }}
				onChange={() => undefined}
				reusableSubscriptions={[
					{ ...reusableSubscription, subscription_id: "csub_newer" },
					{ ...reusableSubscription, subscription_id: "csub_late", status: "past_due" },
					reusableSubscription,
				]}
				isLoading={false}
				error={null}
				onRetry={() => undefined}
			/>,
		);

		// The usable subscription and "New paid subscription".
		expect(markup.match(/<button/g)).toHaveLength(2);
		expect(markup.match(/\$0 due now/g)).toHaveLength(1);
		expect(markup).toContain("Used after your other Sandbox subscription");
		expect(markup).toContain("Payment is past due");
	});
});
