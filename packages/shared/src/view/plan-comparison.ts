import type { DeployComponents } from "../api";
import { computePricePresentation } from "./compute-price";
import {
	commonExplicitBillingOffers,
	explicitPlanOffers,
	offeredTiers,
	resolvePlan,
} from "./compute-subscriptions";

type Plan = DeployComponents["schemas"]["V2PlanResponse"];

/** Web's comparable plans and shared billing term, independent of fetching or purchase actions. */
export function computePlanComparisonView(plans: Plan[], term: number) {
	const sold = offeredTiers(plans).flatMap((slug) => {
		const plan = resolvePlan(plans, slug);
		return plan ? [{ slug, plan, offers: explicitPlanOffers(plan) }] : [];
	});
	// A tier sold alone has no other to share a term with: its own terms are the choice.
	const [only, ...others] = sold;
	const commonOffers =
		only && others.length === 0
			? [...only.offers].sort((a, b) => a.billing_term_months - b.billing_term_months)
			: commonExplicitBillingOffers(sold.map((tier) => tier.plan));
	const selectedTerm =
		commonOffers.find((offer) => offer.billing_term_months === term)?.billing_term_months ??
		commonOffers[0]?.billing_term_months ??
		null;
	const tiers = sold.map((tier) => {
		const offer =
			selectedTerm === null
				? null
				: (tier.offers.find((candidate) => candidate.billing_term_months === selectedTerm) ?? null);
		return { ...tier, offer, price: offer ? computePricePresentation(offer, tier.offers) : null };
	});
	return {
		tiers,
		commonOffers,
		selectedTerm,
		sharedPricingUnavailable: tiers.length > 1 && selectedTerm === null,
	};
}

/** A plan's capacity feature line, e.g. "Up to 2 vCPU · 4 GB RAM · 40 GB storage". */
export function planCapacityLabel(plan: Pick<Plan, "vcpu" | "ram_gb" | "disk_size">): string {
	return `Up to ${plan.vcpu} vCPU · ${plan.ram_gb} GB RAM · ${plan.disk_size} GB storage`;
}
