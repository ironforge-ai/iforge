import type { DeployComponents } from "../api";
import { HOSTED_WALLET_FUNDING_ERROR_COPY } from "../api/subscription-create";

type ReusableSubscription = DeployComponents["schemas"]["V2ComputeReusableSubscriptionItem"];
type SubscriptionQuoteRequest = DeployComponents["schemas"]["V2ComputeSubscriptionQuoteRequest"];

export type SubscriptionFundingSource = SubscriptionQuoteRequest["funding_source"];
export type SubscriptionBillingTermMonths = NonNullable<
	SubscriptionQuoteRequest["billing_term_months"]
>;

export function supportedBillingTerm(value: number): SubscriptionBillingTermMonths | null {
	return value === 1 || value === 12 ? value : null;
}

/** UI selection for the rail-neutral subscription creation flow. */
export type SubscriptionCreateSelection = {
	planSlug: ReusableSubscription["plan_slug"];
	billingTermMonths: SubscriptionBillingTermMonths;
	fundingSource: SubscriptionFundingSource;
};

export type SubscriptionSource =
	| { mode: "included" }
	| { mode: "existing"; subscriptionId: string }
	| { mode: "new" };

const NEW_SUBSCRIPTION_SOURCE: SubscriptionSource = { mode: "new" };

/**
 * Web assigns only card and Wallet subscriptions. Store subscriptions are bought and
 * assigned in the iforge app; server admission selects them without a Web choice.
 */
export function isWebSelectableSubscription(
	subscription: Pick<ReusableSubscription, "funding_source">,
): boolean {
	return subscription.funding_source === "stripe" || subscription.funding_source === "wallet";
}

/**
 * The subscriptions a new agent can start on now: of each plan, only the oldest free one.
 * The hosted create (`POST /v2/deployments`) names a plan, not a subscription, and spends the
 * plan's oldest; the list is newest first. A past-due one pays for no new agent.
 */
export function deployReadySubscriptions(
	reusableSubscriptions: readonly ReusableSubscription[],
): ReusableSubscription[] {
	const usable = reusableSubscriptions.filter(
		(subscription) =>
			isWebSelectableSubscription(subscription) && subscription.status !== "past_due",
	);
	return usable.filter(
		(subscription, index) =>
			!usable.slice(index + 1).some((older) => older.plan_slug === subscription.plan_slug),
	);
}

/** Paid furthest into the future and not ending; Basic when two are paid equally far. */
function preselectedSubscription(
	reusableSubscriptions: readonly ReusableSubscription[],
): ReusableSubscription | undefined {
	return deployReadySubscriptions(reusableSubscriptions)
		.filter(
			(subscription) => subscription.status !== "canceling" && !subscription.cancel_at_period_end,
		)
		.sort(
			(left, right) =>
				Date.parse(right.entitled_until) - Date.parse(left.entitled_until) ||
				left.plan_slug.localeCompare(right.plan_slug),
		)[0];
}

type SubscriptionInventory = {
	includedAvailable: boolean | undefined;
	reusableSubscriptions: readonly ReusableSubscription[] | undefined;
};

/**
 * Null means the owner has to choose. A purchase is the default only for an owner with nothing
 * to reuse, and a chosen subscription that is gone is never replaced by another or by a purchase.
 */
export function resolveSubscriptionSource({
	includedAvailable,
	reusableSubscriptions,
	selected,
}: SubscriptionInventory & { selected: SubscriptionSource | null }): SubscriptionSource | null {
	if (includedAvailable === undefined || reusableSubscriptions === undefined) return selected;
	if (selected?.mode === "existing") {
		const { subscriptionId } = selected;
		return deployReadySubscriptions(reusableSubscriptions).some(
			(subscription) => subscription.subscription_id === subscriptionId,
		)
			? selected
			: null;
	}
	if (selected?.mode === "included" && !includedAvailable) selected = null;
	if (selected) return selected;
	if (includedAvailable) return null;
	const preselected = preselectedSubscription(reusableSubscriptions);
	if (preselected) return { mode: "existing", subscriptionId: preselected.subscription_id };
	return reusableSubscriptions.some(isWebSelectableSubscription) ? null : NEW_SUBSCRIPTION_SOURCE;
}

/**
 * The default the form keeps while the owner has chosen nothing. Once it is a subscription, a
 * refetch does not swap it. Pass undefined for an inventory that is loading or failed to load.
 */
export function settleDefaultSubscriptionSource(
	current: SubscriptionSource | null,
	inventory: SubscriptionInventory,
): SubscriptionSource | null {
	if (
		current?.mode === "existing" ||
		inventory.includedAvailable === undefined ||
		inventory.reusableSubscriptions === undefined
	) {
		return current;
	}
	return resolveSubscriptionSource({ ...inventory, selected: null });
}

/** Web's "Choose a paid subscription" dialog copy, shared with the app's sheet. */
export const subscriptionCreateCopy = {
	title: "Choose a paid subscription",
	description: "Assign an available subscription or start a new one for this agent.",
	computePlan: "Compute plan",
	billingTerm: "Billing term",
	fundingSource: "Funding source",
	card: "Card",
	wallet: "Wallet",
	cancel: "Cancel",
	priceUnavailableTitle: "Plan price unavailable",
	priceUnavailableDescription: "Refresh the page before starting a paid subscription.",
	gettingQuote: "Getting the exact wallet debit…",
	quoteFailed: "Couldn’t get subscription quote",
	insufficientBalanceTitle: HOSTED_WALLET_FUNDING_ERROR_COPY.insufficientBalanceTitle,
	insufficientBalanceDescription: HOSTED_WALLET_FUNDING_ERROR_COPY.subscription.insufficientBalance,
	topUp: "Top up wallet",
	temporarilyUnavailable: "Temporarily unavailable",
	useSubscription: "Use subscription",
	payFromWallet: (amount: string) => `Pay ${amount} from wallet`,
	reviewWalletQuote: "Review wallet quote",
	continueToCardCheckout: "Continue to card checkout",
	assignedTitle: "Subscription assigned",
	startedTitle: "Subscription started",
	assignedDescription: "The agent's plan updates after the existing subscription is assigned.",
	walletPaidDescription: (amount: string) =>
		`${amount} was paid from your wallet. The agent's plan updates after payment is projected.`,
	cardPaidDescription:
		"Card payment was confirmed. The agent's plan updates after payment is projected.",
	checkoutFailedTitle: "Couldn’t start checkout",
	checkoutUrlMissing: "No checkout URL was returned. Try again.",
	unavailableTitle: "Subscription no longer available",
	unavailableDescription: "Choose a current reusable subscription or start a new one.",
	failedTitle: "Couldn’t start subscription",
} as const;
