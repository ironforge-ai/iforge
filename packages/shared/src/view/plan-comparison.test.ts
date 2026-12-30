import { expect, test } from "bun:test";
import type { DeployComponents } from "../api";
import { computePlanComparisonView } from "./plan-comparison";

type Plan = DeployComponents["schemas"]["V2PlanResponse"];
function plan(slug: string, term: number, price: number): Plan {
	return {
		slug,
		name: slug,
		price_cents: price,
		signup_grant_usd: "0",
		vcpu: 1,
		ram_gb: 2,
		disk_size: 10,
		offers: [
			{
				billing_term_months: term,
				price_cents: price,
				effective_monthly_price_cents: price / term,
				discount_percent: 0,
			},
		],
	};
}
test("comparison does not show unrelated-term prices when plans have no common offer", () => {
	const view = computePlanComparisonView(
		[plan("compute_basic", 1, 900), plan("compute_performance", 12, 19000)],
		1,
	);
	expect(view.sharedPricingUnavailable).toBe(true);
	expect(view.tiers.map((tier) => tier.price)).toEqual([null, null]);
});
test("a stale selected term falls back to an explicit common offer for both plans", () => {
	const view = computePlanComparisonView(
		[plan("compute_basic", 1, 900), plan("compute_performance", 1, 1900)],
		12,
	);
	expect(view.selectedTerm).toBe(1);
	expect(view.tiers.map((tier) => tier.price?.primary)).toEqual(["$9.00/mo", "$19.00/mo"]);
});

const sandbox = plan("compute_basic", 1, 900);
const builder = plan("compute_performance", 1, 1900);
const power = plan("compute_power", 1, 3900);

test("the sold tiers are listed in table order, each with its own plan, offers and price", () => {
	const view = computePlanComparisonView([power, sandbox, builder], 1);
	expect(view.tiers.map((tier) => tier.slug)).toEqual([
		"compute_basic",
		"compute_performance",
		"compute_power",
	]);
	expect(view.tiers.map((tier) => tier.plan)).toEqual([sandbox, builder, power]);
	expect(view.tiers.map((tier) => tier.offers)).toEqual([
		sandbox.offers ?? [],
		builder.offers ?? [],
		power.offers ?? [],
	]);
	expect(view.tiers.map((tier) => tier.offer?.price_cents)).toEqual([900, 1900, 3900]);
	expect(view.tiers.map((tier) => tier.price?.primary)).toEqual([
		"$9.00/mo",
		"$19.00/mo",
		"$39.00/mo",
	]);
});

test("three plans without a common term show no price", () => {
	const view = computePlanComparisonView([sandbox, builder, plan("compute_power", 12, 39000)], 1);
	expect(view.tiers.map((tier) => tier.price)).toEqual([null, null, null]);
	expect(view.sharedPricingUnavailable).toBe(true);
});

test("one sold tier alone shows its own terms and price", () => {
	const alone: Plan = {
		...power,
		offers: [
			{
				billing_term_months: 12,
				price_cents: 39000,
				effective_monthly_price_cents: 3250,
				discount_percent: 17,
			},
			...(power.offers ?? []),
		],
	};
	const view = computePlanComparisonView([alone], 12);
	expect(view.commonOffers.map((offer) => offer.billing_term_months)).toEqual([1, 12]);
	expect(view.selectedTerm).toBe(12);
	expect(view.tiers.map((tier) => tier.price?.primary)).toEqual(["$390.00/yr"]);
	expect(view.sharedPricingUnavailable).toBe(false);
});

test("a tier the catalog does not sell has no entry, and an empty catalog has none", () => {
	expect(computePlanComparisonView([power, sandbox], 1).tiers.map((tier) => tier.slug)).toEqual([
		"compute_basic",
		"compute_power",
	]);
	expect(computePlanComparisonView([], 1).tiers).toEqual([]);
});
