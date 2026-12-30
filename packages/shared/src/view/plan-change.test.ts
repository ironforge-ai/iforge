import { describe, expect, test } from "bun:test";
import type { ComputePlanChangeQuoteResponse, ComputePlanChangeResult } from "../api";
import {
	isScheduledTermChange,
	planChangeCopy,
	planChangeQuoteDescription,
	planChangeResultNotice,
	planChangeScheduledDescription,
	quotedTermPriceCents,
} from "./plan-change";

// Every amount here is made up.
function quote(overrides: Partial<ComputePlanChangeQuoteResponse> = {}) {
	return {
		operation_id: "op_1",
		subscription_id: 7,
		funding_source: "wallet",
		current_plan_slug: "compute_power",
		target_plan_slug: "compute_power",
		current_billing_term_months: 1,
		target_billing_term_months: 12,
		// What billing answers for any change to a lower price a month, a year of the same plan too.
		change_kind: "scheduled_downgrade",
		billing_effect: "period_end",
		status: "quoted",
		effective_at: "2026-08-15T12:00:00Z",
		proration_date: "2026-08-15T12:00:00Z",
		expires_at: "2026-07-16T00:15:00Z",
		amount_cents: 0,
		amount_usd: "0.00",
		currency: "usd",
		...overrides,
	} as ComputePlanChangeQuoteResponse;
}
const toMonthly = quote({
	change_kind: "immediate_upgrade",
	billing_effect: "immediate_proration",
	current_billing_term_months: 12,
	target_billing_term_months: 1,
	amount_cents: 500,
});
const texts = (value: ComputePlanChangeQuoteResponse, termPriceCents: number | null) => [
	planChangeCopy.quoteTitle(value),
	planChangeCopy.confirmLabel(value),
	planChangeCopy.busyLabel(value),
	planChangeQuoteDescription(value, "wallet", termPriceCents),
	planChangeScheduledDescription(value, termPriceCents),
];

describe("a new billing term of the same plan", () => {
	test("is no downgrade, and names the price and the day it is charged", () => {
		expect(texts(quote(), 39_000)).toEqual([
			"Change billing term",
			"Change billing term",
			"Changing billing term…",
			"Your plan stays the same. From Aug 15, 2026 you pay $390.00 a year.",
			"$390.00 is charged on Aug 15, 2026, when your current term ends.",
		]);
	});

	test("back to a month is charged now, and is no upgrade", () => {
		expect(planChangeCopy.quoteTitle(toMonthly)).toBe("Change billing term");
		expect(planChangeQuoteDescription(toMonthly, "wallet", null)).toBe(
			"Your plan stays the same. The quoted amount is charged now, and the new term starts once the payment is confirmed.",
		);
	});

	test("its price is the target offer's, or unknown", () => {
		const plans = [
			{
				slug: "compute_power",
				offers: [
					{ billing_term_months: 1, price_cents: 3_900 },
					{ billing_term_months: 12, price_cents: 39_000 },
				],
			},
		] as unknown as Parameters<typeof quotedTermPriceCents>[0];
		expect(quotedTermPriceCents(plans, quote())).toBe(39_000);
		expect(quotedTermPriceCents([], quote())).toBeNull();
		expect(isScheduledTermChange(quote())).toBe(true);
		expect(isScheduledTermChange(toMonthly)).toBe(false);
		expect(isScheduledTermChange(quote({ target_plan_slug: "compute_basic" }))).toBe(false);
	});
});

test("another plan and another payment source keep their own texts", () => {
	expect(texts(quote({ target_plan_slug: "compute_basic" }), null)).toEqual([
		"Schedule downgrade",
		"Schedule downgrade",
		"Scheduling downgrade…",
		"The current plan remains active until Aug 15, 2026.",
		planChangeCopy.noChargeTodayDescription,
	]);
	const upgrade = { ...toMonthly, current_plan_slug: "compute_basic" };
	expect(planChangeCopy.quoteTitle(upgrade)).toBe("Confirm immediate upgrade");
	expect(planChangeQuoteDescription(upgrade, "wallet", null)).toBe(
		planChangeCopy.upgradeQuoteDescription,
	);
	const switched = quote({
		change_kind: "funding_source_switch",
		billing_effect: "future_renewals",
		target_billing_term_months: 1,
	});
	expect(planChangeCopy.quoteTitle(switched)).toBe("Confirm payment source change");
	expect(planChangeQuoteDescription(switched, "stripe", null)).toBe(
		"No payment is due now. Future renewals will use card.",
	);
});

test("the notice of an accepted change says what changed", () => {
	const result = (overrides: Partial<ComputePlanChangeResult>): ComputePlanChangeResult => ({
		kind: "scheduled",
		operationName: "operations/op_1",
		effectiveAt: "2026-08-15T12:00:00Z",
		changeKind: "scheduled_downgrade",
		billingEffect: "period_end",
		fundingSource: "wallet",
		keepsPlan: true,
		...overrides,
	});
	expect(planChangeResultNotice(result({}))).toEqual({
		title: "Billing term change scheduled",
		description: "Your current term runs until Aug 15, 2026.",
	});
	expect(planChangeResultNotice(result({ keepsPlan: false }))).toEqual({
		title: "Downgrade scheduled",
		description: "Your current plan remains active until Aug 15, 2026.",
	});
	const complete = { kind: "complete", changeKind: "immediate_upgrade" } as const;
	expect(planChangeResultNotice(result(complete)).title).toBe("Billing term changed");
	expect(planChangeResultNotice(result({ ...complete, keepsPlan: false })).title).toBe(
		"Plan changed",
	);
	expect(
		planChangeResultNotice(result({ kind: "complete", changeKind: "funding_source_switch" })),
	).toEqual({
		title: "Payment method updated",
		description: "Future renewals will use wallet.",
	});
});
