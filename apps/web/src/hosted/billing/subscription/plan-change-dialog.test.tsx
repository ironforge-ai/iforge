import { describe, expect, test } from "bun:test";
import { planChangeCopy } from "@iforge/shared/view";
import { renderToStaticMarkup } from "react-dom/server";
import type { Plan } from "@/hosted/billing/contracts";
import {
	FundingSourceSwitchSummary,
	PaymentMethodRequiredRecovery,
	planChangeDialogStep,
	planChangeManagementModes,
	planChangeTierItems,
} from "./plan-change-dialog";

test("falls back to payment source management when plan offers are unavailable", () => {
	expect(
		planChangeManagementModes({
			allowCombinedChange: false,
			paymentSourceOnly: false,
			hasUsablePlans: false,
		}),
	).toEqual({
		hasModePicker: true,
		initialMode: "payment-source",
		planBillingAvailable: false,
	});
});

describe("funding source switch quote", () => {
	test("shows zero due now and future-renewal semantics without debit copy", () => {
		const markup = renderToStaticMarkup(
			<FundingSourceSwitchSummary amountCents={0} fundingSource="wallet" />,
		);

		expect(markup).toContain("Due now");
		expect(markup).toContain("$0.00");
		expect(markup).toContain("Future renewals use wallet");
		expect(markup).toContain("does not debit your wallet today");
		expect(markup).not.toContain("Wallet balance");
		expect(markup).not.toContain("proration");
	});
});

describe("payment method recovery", () => {
	test("offers the portal without a quote and requires a fresh submission", () => {
		expect(
			planChangeDialogStep({
				hasAcceptedChange: false,
				hasQuote: false,
				paymentMethodRequired: true,
			}),
		).toBe("payment_method_required");
		const markup = renderToStaticMarkup(
			<PaymentMethodRequiredRecovery
				isManagingPaymentMethods={false}
				onClose={() => undefined}
				onManagePaymentMethods={() => undefined}
			/>,
		);

		expect(markup).toContain("Manage payment methods");
		expect(markup).toContain("does not complete this payment source change");
		expect(markup).toContain("request a fresh quote and submit it again");
		expect(markup).not.toContain("Update payment source");
		expect(markup).not.toContain("Confirm upgrade");
	});
});

// iforge (08.2): the dialog's options come from the tier table and the catalog.
describe("the tiers a plan change can name", () => {
	const sold = (slug: Plan["slug"]) => ({ slug }) as Plan;

	test("lists the tiers the catalog sells, in the table's order", () => {
		expect(
			planChangeTierItems([sold("compute_power"), sold("compute_basic")], "compute_power"),
		).toEqual([
			{ value: "compute_basic", label: "Sandbox" },
			{ value: "compute_power", label: "Power" },
		]);
	});

	test("always lists the current tier, sold or not", () => {
		expect(planChangeTierItems([sold("compute_basic")], "compute_power")).toEqual([
			{ value: "compute_basic", label: "Sandbox" },
			{ value: "compute_power", label: "Power" },
		]);
	});

	test("says that an agent stays on its tier", () => {
		expect(planChangeCopy.tierIsFixed).toBe(
			"An agent can't move to another tier. You can change the billing term here.",
		);
	});
});
