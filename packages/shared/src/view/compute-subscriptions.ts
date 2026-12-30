import type { ComputeRecoveryTarget, DeployComponents, DeploymentRead } from "../api";
import type { AgentTile } from "./agent-tiles";
import { shouldBlockQueryError } from "./query-state";

type Schemas = DeployComponents["schemas"];
type BillingOffer = Schemas["V2BillingOfferResponse"];
type ComputePlanSlug = Schemas["V2HostedDeployRequest"]["compute_plan_slug"];
export type ComputeSubscriptionActionResult = Schemas["V2ComputeSubscriptionActionResponse"];
type ComputeSubscriptionListItem = Schemas["V2ComputeSubscriptionListItem"];
type Plan = Schemas["V2PlanResponse"];
type HostedComputeSubscription = NonNullable<
	NonNullable<DeploymentRead["commercial_display"]>["compute_subscription"]
>;
const COMPUTE_BASIC_SLUG = "compute_basic";
const COMPUTE_PERFORMANCE_SLUG = "compute_performance";
const COMPUTE_POWER_SLUG = "compute_power";

export { COMPUTE_BASIC_SLUG, COMPUTE_PERFORMANCE_SLUG, COMPUTE_POWER_SLUG };

type ComputeTier = {
	label: string;
	description: string;
	tint: string;
	/** `explicit` sells only the offers the plans API lists; `derived` also sells a monthly one. */
	offers: "explicit" | "derived";
};

/** Every client's tier names and order. The slugs are stored by billing; only labels change. */
export const COMPUTE_TIERS = {
	[COMPUTE_BASIC_SLUG]: {
		label: "Sandbox",
		description: "Balanced capacity for everyday workloads.",
		tint: "bg-identity-3-bg text-identity-3-fg",
		offers: "explicit",
	},
	[COMPUTE_PERFORMANCE_SLUG]: {
		label: "Builder",
		description: "Higher capacity for production workloads.",
		tint: "bg-identity-8-bg text-identity-8-fg",
		offers: "derived",
	},
	[COMPUTE_POWER_SLUG]: {
		label: "Power",
		description: "Maximum capacity for the heaviest workloads.",
		tint: "bg-identity-5-bg text-identity-5-fg",
		offers: "derived",
	},
} as const satisfies Record<ComputePlanSlug, ComputeTier>;

export const COMPUTE_TIER_SLUGS = Object.keys(COMPUTE_TIERS) as ComputePlanSlug[];

/** What the included plan upgrades to. */
export const INCLUDED_PLAN_UPGRADE_SLUG = COMPUTE_PERFORMANCE_SLUG;

export function isComputePlanSlug(value: string | null | undefined): value is ComputePlanSlug {
	return value != null && Object.hasOwn(COMPUTE_TIERS, value);
}

export const COMPUTE_BILLING_RECOVERY_POLL_MS = 30_000;

export function computeSubscriptionsRecoveryRefetchInterval(
	items:
		| readonly Pick<ComputeSubscriptionListItem, "actions" | "recovery_blocked_reason">[]
		| null
		| undefined,
): number | false {
	return items?.some(
		(subscription) =>
			subscription.actions?.command_state != null ||
			subscription.recovery_blocked_reason === "payment_pending",
	)
		? COMPUTE_BILLING_RECOVERY_POLL_MS
		: false;
}

export type ResolvedBillingOffer = {
	offer: BillingOffer;
	billingTermMonths: number;
};

export function isHistoricalAccountSubscription(
	subscription: Pick<ComputeSubscriptionListItem, "status" | "recovery_action" | "actions">,
): boolean {
	return (
		subscription.actions?.command_state == null && subscription.recovery_action === "start_new"
	);
}

/** Web's Compute list copy: subscription identity, history toggle and recovery notices. */
export const computeSubscriptionListCopy = {
	availableForNewAgent: "Available for a new agent",
	deletedAgent: "Deleted agent",
	noAgent: "No agent",
	agentFallback: "Agent",
	openAgentSettings: "Open agent settings",
	loadMore: "Load more",
	loading: "Loading…",
	loadingSubscriptions: "Loading subscriptions",
	loadingAvailability: "Loading subscription availability",
	hideHistory: "Hide history",
	showHistory: (endedCount: number) => `Show history${endedCount ? ` (${endedCount})` : ""}`,
	noCurrentSubscriptions: "No current subscriptions",
	endedHidden: "Ended subscriptions are hidden. Show history to view them.",
	loadMoreToFind: "Load more records to find current subscriptions.",
} as const;

/** Card notice for a subscription's payment recovery, or null when it has none to explain. */
export function computeSubscriptionRecoveryNotice(
	target: ComputeRecoveryTarget | null,
	{ canStartNew }: { canStartNew: boolean },
): string | null {
	switch (target?.kind) {
		case "top_up":
			return "Top up wallet to settle the outstanding balance. Payment source changes apply to future renewals.";
		case "invoice":
		case "fix_payment":
			return "Resolve the outstanding payment to restore this subscription. Payment source changes apply to future renewals.";
		case "start_new":
			return canStartNew ? "Start a new subscription from agent settings." : null;
		case undefined:
			return null;
	}
}

export type ComputeSubscriptionAssignment = "available" | "assigned" | "unavailable";

export function computeSubscriptionAssignment(
	subscription: Pick<
		ComputeSubscriptionListItem,
		"deployment_id" | "is_orphan" | "subscription_id" | "subscription_kind"
	>,
	reusableSubscriptionIds: ReadonlySet<string>,
): ComputeSubscriptionAssignment {
	if (subscription.subscription_kind === "included_basic") {
		return subscription.deployment_id && !subscription.is_orphan ? "assigned" : "unavailable";
	}
	if (reusableSubscriptionIds.has(subscription.subscription_id)) return "available";
	return subscription.deployment_id && !subscription.is_orphan ? "assigned" : "unavailable";
}

/** Who a subscription card says it is used by. */
export type ComputeSubscriptionIdentity =
	| {
			kind: "agent";
			name: string;
			agentType: string | null;
			avatarUrl?: string | null;
			href?: string;
	  }
	| { kind: "available"; label: string }
	| { kind: "unavailable"; label: string };

export function computeSubscriptionIdentity(
	subscription: Pick<
		ComputeSubscriptionListItem,
		"agent_name" | "deployment_id" | "subscription_kind"
	>,
	assignment: ComputeSubscriptionAssignment,
	agentTile: Pick<AgentTile, "name" | "agentType" | "avatarUrl"> | undefined,
	href: string | null,
	inventoryUncertain = false,
): ComputeSubscriptionIdentity | undefined {
	if (subscription.subscription_kind === "included_basic" && assignment !== "assigned") {
		return undefined;
	}
	if (assignment === "available") {
		return { kind: "available", label: computeSubscriptionListCopy.availableForNewAgent };
	}
	if (assignment === "unavailable") {
		if (inventoryUncertain) return undefined;
		// iforge: no deployment on the subscription means none was recorded (e.g. one never
		// assigned to an agent), not that one was deleted, as 14a679bac did for Transactions.
		// "Deleted agent" stays for a recorded deployment that is gone.
		return {
			kind: "unavailable",
			label: subscription.deployment_id
				? computeSubscriptionListCopy.deletedAgent
				: computeSubscriptionListCopy.noAgent,
		};
	}
	return {
		kind: "agent",
		name: agentTile?.name ?? subscription.agent_name ?? computeSubscriptionListCopy.agentFallback,
		agentType: agentTile?.agentType ?? null,
		avatarUrl: agentTile?.avatarUrl,
		href: href ?? undefined,
	};
}

function subscriptionStatusPriority(status: string): number {
	switch (status) {
		case "trialing":
		case "active":
			return 0;
		case "past_due":
			return 1;
		case "canceling":
			return 2;
		case "canceled":
			return 3;
		default:
			return 4;
	}
}

/** Current subscriptions first, keeping the server's order within each status. */
export function sortLoadedSubscriptions<T extends Pick<ComputeSubscriptionListItem, "status">>(
	subscriptions: readonly T[],
): T[] {
	return subscriptions
		.map((subscription, index) => ({ subscription, index }))
		.sort(
			(a, b) =>
				subscriptionStatusPriority(a.subscription.status) -
					subscriptionStatusPriority(b.subscription.status) || a.index - b.index,
		)
		.map(({ subscription }) => subscription);
}

type ReusablePage<Item> = { items?: Item[]; has_more: boolean; next_cursor?: string | null };

/** Every reusable subscription, in cursor order; a failed or looping page rejects the whole load. */
export async function loadReusableSubscriptions<Item>(
	getPage: (limit: number, cursor: string | undefined) => Promise<ReusablePage<Item>>,
): Promise<Item[]> {
	const items: Item[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	while (true) {
		const page = await getPage(100, cursor);
		items.push(...(page.items ?? []));
		if (!page.has_more) return items;
		const nextCursor = page.next_cursor?.trim();
		if (!nextCursor || seenCursors.has(nextCursor)) {
			throw new Error("Reusable subscription pagination returned an invalid cursor.");
		}
		seenCursors.add(nextCursor);
		cursor = nextCursor;
	}
}

/** Whether the reusable-subscription inventory can decide "Available for a new agent". */
export function reusableInventoryState(
	error: unknown,
	data: readonly unknown[] | undefined,
): "loading" | "error" | "ready" {
	if (shouldBlockQueryError(error, data)) return "error";
	return data === undefined ? "loading" : "ready";
}

export function isComputeSubscriptionActionUnconfirmed(
	result: ComputeSubscriptionActionResult,
): boolean {
	return result.action_state === "pending" || result.action_state === "reconciling";
}

export function computeSubscriptionCancellationCopy({
	isTrial,
	periodEndLabel,
	hasRetainedDeployment,
}: {
	isTrial: boolean;
	periodEndLabel: string | null;
	hasRetainedDeployment: boolean;
}): { description: string; confirmLabel: string; dismissLabel: string } {
	if (isTrial) {
		return {
			description: hasRetainedDeployment
				? "The trial ends immediately and the agent stops. Your saved data is kept."
				: "The trial ends immediately. This cannot restore a deleted agent.",
			confirmLabel: "End trial now",
			dismissLabel: "Keep trial",
		};
	}
	const ending = periodEndLabel
		? `The subscription will stop renewing and remain active through ${periodEndLabel}.`
		: "The subscription will stop renewing at the end of the current billing period.";
	return {
		description: hasRetainedDeployment
			? `${ending} The agent stops when the period ends. Your saved data is kept.`
			: `${ending} This cannot restore a deleted agent.`,
		confirmLabel: "Cancel at period end",
		// Dismissing keeps the subscription; a bare "Cancel" reads like the confirm action.
		dismissLabel: "Keep subscription",
	};
}

export function computeSubscriptionCancellationSuccessCopy({
	isTrial,
	cancelAtPeriodEnd,
	periodEndLabel,
	hasRetainedDeployment,
}: {
	isTrial: boolean;
	cancelAtPeriodEnd: boolean;
	periodEndLabel: string | null;
	hasRetainedDeployment: boolean;
}): string {
	if (!cancelAtPeriodEnd) {
		const ending = isTrial ? "The trial has ended." : "The subscription has ended.";
		return hasRetainedDeployment
			? `${ending} The agent will stop. Your saved data is kept.`
			: ending;
	}
	if (!hasRetainedDeployment) {
		return periodEndLabel
			? `The subscription remains active through ${periodEndLabel} and will not renew.`
			: "The subscription will not renew after the current billing period.";
	}
	return periodEndLabel
		? `The subscription remains active through ${periodEndLabel}. The agent will then stop. Your saved data is kept.`
		: "The agent will stop when the current billing period ends. Your saved data is kept.";
}

export function resolvePlan(
	plans: readonly Plan[] | undefined,
	slug: ComputePlanSlug,
): Plan | undefined {
	return plans?.find((plan) => plan.slug === slug);
}

/** The tiers the catalog sells, in the table's order. */
export function offeredTiers(plans: readonly Plan[] | undefined): ComputePlanSlug[] {
	return COMPUTE_TIER_SLUGS.filter((slug) => resolvePlan(plans, slug));
}

/**
 * The tier an owner chose, once the catalog sells others but no longer that one. An agent keeps
 * its tier for life, so the owner chooses again; no client picks another tier in its place.
 */
export function withdrawnTier(
	plans: readonly Plan[] | undefined,
	chosen: ComputePlanSlug | null,
): ComputePlanSlug | null {
	const sold = offeredTiers(plans);
	return chosen !== null && sold.length > 0 && !sold.includes(chosen) ? chosen : null;
}

export function isBasicCompute(planSlug: string | null | undefined): boolean {
	return planSlug === COMPUTE_BASIC_SLUG;
}

export type ComputeFundingMode = "included_basic" | "subscription" | "unknown";

type ComputeFundingSubscription = Pick<HostedComputeSubscription, "funding_source" | "price_cents">;

export function isIncludedBasicSubscription(
	planSlug: string | null | undefined,
	computeSubscription: ComputeFundingSubscription | null | undefined,
): boolean {
	return (
		isBasicCompute(planSlug) &&
		computeSubscription != null &&
		computeSubscription.funding_source == null &&
		computeSubscription.price_cents === 0
	);
}

export function computeFundingMode(
	planSlug: string | null | undefined,
	computeSubscription: ComputeFundingSubscription | null | undefined,
): ComputeFundingMode {
	const source = computeFundingSource(planSlug, computeSubscription);
	if (source === "included_basic") return "included_basic";
	return source === "stripe" || source === "wallet" || source === "store"
		? "subscription"
		: "unknown";
}

export type ComputeFundingSource = "included_basic" | "stripe" | "wallet" | "store" | "unknown";

export function computeFundingSource(
	planSlug: string | null | undefined,
	computeSubscription: ComputeFundingSubscription | null | undefined,
): ComputeFundingSource {
	if (isIncludedBasicSubscription(planSlug, computeSubscription)) return "included_basic";
	if (computeSubscription?.funding_source === "stripe") return "stripe";
	if (computeSubscription?.funding_source === "wallet") return "wallet";
	if (computeSubscription?.funding_source === "store") return "store";
	// Pre-wallet deployment projections can omit Card funding. A positive paid price
	// disambiguates that legacy shape from Included Basic and malformed null funding.
	if (computeSubscription?.funding_source == null && (computeSubscription?.price_cents ?? 0) > 0) {
		return "stripe";
	}
	return "unknown";
}

export function computeSubscriptionId(
	subscription: HostedComputeSubscription | null | undefined,
): number | null {
	if (!subscription) return null;
	return typeof subscription.subscription_id === "number" &&
		Number.isInteger(subscription.subscription_id) &&
		subscription.subscription_id > 0
		? subscription.subscription_id
		: null;
}

export function pendingComputePlanSlug(
	subscription: Pick<HostedComputeSubscription, "pending_plan_slug"> | null | undefined,
): ComputePlanSlug | null {
	if (!subscription) return null;
	return isComputePlanSlug(subscription.pending_plan_slug) ? subscription.pending_plan_slug : null;
}

/**
 * The tier a new subscription opens on: the prior one while it is sold, else Builder, else the
 * first tier sold. With nothing sold it is the prior tier, or Builder.
 */
export function resolveSubscriptionCreatePlanSlug(
	priorPlanSlug: string | null | undefined,
	available: ReadonlySet<ComputePlanSlug>,
): ComputePlanSlug {
	const prior = isComputePlanSlug(priorPlanSlug) ? priorPlanSlug : null;
	if (prior && available.has(prior)) return prior;
	if (available.has(COMPUTE_PERFORMANCE_SLUG)) return COMPUTE_PERFORMANCE_SLUG;
	return (
		COMPUTE_TIER_SLUGS.find((slug) => available.has(slug)) ?? prior ?? COMPUTE_PERFORMANCE_SLUG
	);
}

const COMPUTE_RENEWING_STATUSES = new Set(["trialing", "active", "past_due"]);

export function isComputeSubscriptionRenewing(
	subscription: HostedComputeSubscription | null | undefined,
): boolean {
	if (!subscription || subscription.cancel_at_period_end) return false;
	return (
		COMPUTE_RENEWING_STATUSES.has(subscription.status.toLowerCase()) &&
		subscription.payment_state !== "unpaid"
	);
}

export type ComputeSubscriptionLifecycle = {
	badgeLabel: string;
	badgeTone: "success" | "warning" | "destructive" | "neutral";
	dateAt: string | null;
	dateVerb: string | null;
	renews: boolean;
};

type ComputeSubscriptionLifecycleInput = {
	lifecycle_status?: string | null;
	status: string;
	cancel_at_period_end: boolean;
	current_period_end?: string | null;
	cancel_at?: string | null;
	canceled_at?: string | null;
	pending_plan_slug?: string | null;
};

export function computeSubscriptionLifecycle(
	subscription: ComputeSubscriptionLifecycleInput,
): ComputeSubscriptionLifecycle {
	const status = (subscription.lifecycle_status ?? subscription.status).toLowerCase();
	const canceledAt = subscription.canceled_at ?? subscription.current_period_end ?? null;
	if (
		status === "canceling" ||
		(subscription.cancel_at_period_end && COMPUTE_RENEWING_STATUSES.has(status))
	) {
		return {
			badgeLabel: "Canceling",
			badgeTone: "warning",
			dateAt: subscription.cancel_at ?? subscription.current_period_end ?? null,
			dateVerb: "Ends",
			renews: false,
		};
	}
	if (status === "active") {
		return {
			badgeLabel: "Active",
			badgeTone: subscription.pending_plan_slug ? "warning" : "success",
			dateAt: subscription.current_period_end ?? null,
			dateVerb: "Renews",
			renews: true,
		};
	}
	if (status === "trialing") {
		return {
			badgeLabel: "Trial",
			badgeTone: subscription.pending_plan_slug ? "warning" : "success",
			dateAt: subscription.current_period_end ?? null,
			dateVerb: "Renews",
			renews: true,
		};
	}
	if (status === "past_due") {
		return {
			badgeLabel: "Past due",
			badgeTone: "destructive",
			dateAt: null,
			dateVerb: null,
			renews: true,
		};
	}
	if (status === "unpaid") {
		return {
			badgeLabel: "Unpaid",
			badgeTone: "destructive",
			dateAt: null,
			dateVerb: null,
			renews: false,
		};
	}
	if (status === "paused") {
		return {
			badgeLabel: "Paused",
			badgeTone: "neutral",
			dateAt: null,
			dateVerb: null,
			renews: false,
		};
	}
	if (status === "incomplete") {
		return {
			badgeLabel: "Setup incomplete",
			badgeTone: "warning",
			dateAt: null,
			dateVerb: null,
			renews: false,
		};
	}
	if (status === "canceled") {
		return {
			badgeLabel: "Ended",
			badgeTone: "neutral",
			dateAt: null,
			dateVerb: null,
			renews: false,
		};
	}
	if (status === "expired" || status === "incomplete_expired") {
		return {
			badgeLabel: "Expired",
			badgeTone: "neutral",
			dateAt: canceledAt,
			dateVerb: "Expired",
			renews: false,
		};
	}
	return {
		badgeLabel: "Status unavailable",
		badgeTone: "neutral",
		dateAt: null,
		dateVerb: null,
		renews: false,
	};
}

/** A change held for the period end. One to the plan the owner already has is a new billing term. */
export function pendingPlanScheduleCopy(
	planSlug: ComputePlanSlug,
	currentPlanSlug: string | null | undefined,
	effectiveAt: string | null | undefined,
	dateLabel: string,
): string {
	const when = effectiveAt ? dateLabel : "the next billing date";
	return planSlug === currentPlanSlug
		? `New billing term starts on ${when}.`
		: `${computeTierLabel(planSlug)} scheduled for ${when}.`;
}

/** `Compute` for a slug the table does not know: never the name of another tier. */
export function computeTierLabel(planSlug: string | null | undefined): string {
	return isComputePlanSlug(planSlug) ? COMPUTE_TIERS[planSlug].label : "Compute";
}

/**
 * The plan's offer for a billing term, with a synthetic monthly offer when the
 * backend returns no offers — so callers always have a price to show.
 */
export function planOffers(plan: Plan): BillingOffer[] {
	return plan.offers?.length
		? plan.offers
		: [
				{
					billing_term_months: 1,
					price_cents: plan.price_cents,
					effective_monthly_price_cents: plan.price_cents,
					discount_percent: 0,
				},
			];
}

/** Offers explicitly advertised by the plans API; an empty list is not purchasable. */
export function explicitPlanOffers(plan: Plan): BillingOffer[] {
	return plan.offers ?? [];
}

/** The offers the plan's tier sells, by the table's offer rule. */
export function tierOffers(plan: Plan): BillingOffer[] {
	return isComputePlanSlug(plan.slug) && COMPUTE_TIERS[plan.slug].offers === "derived"
		? planOffers(plan)
		: explicitPlanOffers(plan);
}

/**
 * Explicit offers from the first plan whose terms are also explicitly offered
 * by every other plan. Prices remain plan-specific; callers use this list only
 * to drive a synchronized billing-term control.
 */
export function commonExplicitBillingOffers(plans: readonly Plan[]): BillingOffer[] {
	const [firstPlan, ...otherPlans] = plans;
	if (!firstPlan || otherPlans.length === 0) return [];

	const firstOffers = explicitPlanOffers(firstPlan);
	const otherTermSets = otherPlans.map(
		(plan) => new Set(explicitPlanOffers(plan).map((offer) => offer.billing_term_months)),
	);
	if (firstOffers.length === 0 || otherTermSets.some((terms) => terms.size === 0)) return [];

	const seenTerms = new Set<number>();
	return firstOffers
		.filter((offer) => {
			const term = offer.billing_term_months;
			if (seenTerms.has(term) || !otherTermSets.every((terms) => terms.has(term))) return false;
			seenTerms.add(term);
			return true;
		})
		.sort((a, b) => a.billing_term_months - b.billing_term_months);
}

export function selectExplicitOfferForTerm(plan: Plan, term: number): ResolvedBillingOffer | null {
	const offers = explicitPlanOffers(plan);
	const offer = offers.find((candidate) => candidate.billing_term_months === term) ?? offers[0];
	return offer ? { offer, billingTermMonths: offer.billing_term_months } : null;
}

export function selectOfferForTerm(plan: Plan, term: number): ResolvedBillingOffer {
	const offers = planOffers(plan);
	const offer = offers.find((o) => o.billing_term_months === term) ?? offers[0];
	return { offer, billingTermMonths: offer.billing_term_months };
}
