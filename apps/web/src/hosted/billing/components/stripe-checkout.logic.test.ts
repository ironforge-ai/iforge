import { describe, expect, test } from "bun:test";
import type { StripeCheckoutSession, StripeCheckoutStatus } from "@stripe/stripe-js";
import type { CheckoutOperationResult } from "@/hosted/billing/billing-client";
import {
	checkoutBillsOffer,
	checkoutRedirectUrl,
	checkoutUiModeForPublishableKey,
	completedCheckoutPaymentStatus,
} from "@/hosted/billing/components/stripe-checkout.logic";

describe("stripe checkout logic", () => {
	function checkoutResult(
		overrides: Partial<Extract<CheckoutOperationResult, { flow_type: "checkout_session" }>>,
	): CheckoutOperationResult {
		return {
			flow_type: "checkout_session",
			funding_source: "stripe",
			action_url: null,
			checkout_url: "",
			client_secret: null,
			...overrides,
		};
	}

	test("prefers the action_url for hosted Checkout redirects", () => {
		const result = checkoutResult({
			action_url: "https://checkout.stripe.com/primary",
			checkout_url: "https://checkout.stripe.com/secondary",
		});

		expect(checkoutRedirectUrl(result)).toBe("https://checkout.stripe.com/primary");
	});

	test("reads payment settlement only from a completed Checkout Session", () => {
		const cases: ReadonlyArray<
			[StripeCheckoutStatus, ReturnType<typeof completedCheckoutPaymentStatus>]
		> = [
			[{ type: "open" }, null],
			[{ type: "expired" }, null],
			[{ type: "complete", paymentStatus: "paid" }, "paid"],
			[{ type: "complete", paymentStatus: "unpaid" }, "unpaid"],
			[{ type: "complete", paymentStatus: "no_payment_required" }, "no_payment_required"],
		];

		for (const [status, expected] of cases) {
			expect(completedCheckoutPaymentStatus(status)).toBe(expected);
		}
	});

	test("starts with hosted Checkout when Stripe.js cannot be configured", () => {
		expect(checkoutUiModeForPublishableKey(undefined)).toBe("hosted");
		expect(checkoutUiModeForPublishableKey("pk_test_browser")).toBe("custom");
	});
});

// WR-01 (08.2): the session bills a Stripe price, the form showed the catalog's. Made-up amounts.
describe("whether a session bills the offer the owner read", () => {
	type Item = StripeCheckoutSession["lineItems"][number];
	const session = (
		{
			cents = 1_400,
			interval = "month",
			intervalCount = 1,
			quantity = 1,
		}: {
			cents?: number;
			interval?: "day" | "week" | "month" | "year";
			intervalCount?: number;
			quantity?: number;
		} = {},
		overrides: Partial<StripeCheckoutSession> = {},
	) =>
		({
			currency: "usd",
			lineItems: [
				{
					quantity,
					recurring: { interval, intervalCount, usageType: "licensed" },
					unitAmount: { amount: "", minorUnitsAmount: cents },
				} as Item,
			],
			...overrides,
		}) as StripeCheckoutSession;
	const monthly = { priceCents: 1_400, billingTermMonths: 1 };

	test("the same amount on the same term does, a year in either of its forms", () => {
		expect(checkoutBillsOffer(session(), monthly)).toBe(true);
		const annual = { priceCents: 14_000, billingTermMonths: 12 };
		expect(checkoutBillsOffer(session({ cents: 14_000, interval: "year" }), annual)).toBe(true);
		expect(checkoutBillsOffer(session({ cents: 14_000, intervalCount: 12 }), annual)).toBe(true);
	});

	test("anything else does not", () => {
		for (const other of [
			session({ cents: 1_000 }),
			session({ interval: "year" }),
			session({ interval: "week" }),
			session({ intervalCount: 2 }),
			session({ quantity: 2 }),
			session({}, { currency: "eur" }),
			session({}, { lineItems: [] }),
			session({}, { lineItems: [...session().lineItems, ...session().lineItems] }),
			session({}, { lineItems: [{ ...session().lineItems[0], recurring: null } as Item] }),
		])
			expect(checkoutBillsOffer(other, monthly)).toBe(false);
	});
});
