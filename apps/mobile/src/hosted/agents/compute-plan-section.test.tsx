import { beforeEach, expect, mock, test } from "bun:test";
import type { ComputeSubscriptionAction, ComputeSubscriptionCardView } from "@iforge/shared/view";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hostedDeploymentFixture } from "../../../../../packages/shared/src/view/hosted-deployment.test-fixture";

// React Native cannot load under Bun: capture what the card and its actions are given.
// `test:internal` runs each file with `--isolate`, so these module mocks stay in this file.
const none = () => null;
let card: { view: ComputeSubscriptionCardView; actions?: ReactNode } | undefined;
let offered: { actions: ComputeSubscriptionAction[]; cancelTitle: string } | undefined;

mock.module("@/components/settings-section", () => ({
	SettingsSection: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("@/components/ui/badge", () => ({ Badge: none }));
mock.module("@/components/ui/text", () => ({ Text: none }));
mock.module("@/components/ui/view", () => ({ AppView: none }));
mock.module("@/hosted/billing/store/compute-store", () => ({
	StoreSubscriptionActions: none,
	StoreSubscriptionNotice: none,
	StoreUpgradeAction: none,
}));
mock.module("@/hosted/billing/subscription/compute-subscription-card", () => ({
	ComputeSubscriptionCard: (props: NonNullable<typeof card>) => {
		card = props;
		return <>{props.actions}</>;
	},
}));
mock.module("@/hosted/billing/subscription/subscription-row", () => ({
	ComputeSubscriptionActions: (props: NonNullable<typeof offered>) => {
		offered = props;
		return null;
	},
}));
mock.module("@/hosted/billing/wallet/balance-card", () => ({ WalletTopUpAction: none }));
mock.module("@/platform/store/store-provider", () => ({
	useStoreSurfaces: () => ({ cardBilling: true }),
}));
mock.module("@/lib/api-provider", () => ({ useMobileApi: () => ({}) }));
mock.module("@/platform/account-lifecycle", () => ({
	accountQueryKey: () => [],
	useAccountRead: () => undefined,
	useAccountScope: () => ({}),
}));
mock.module("@tanstack/react-query", () => ({ useQuery: () => ({}) }));
mock.module("@/hooks/use-dashboard-agents", () => ({
	useDashboardDeployments: () => ({}),
	useProductCapabilities: () => ({ data: { can_use_v2: true } }),
}));

// Made-up sizes and amounts.
function plan(slug: string, price: number) {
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
				billing_term_months: 1,
				price_cents: price,
				effective_monthly_price_cents: price,
				discount_percent: 0,
			},
		],
	};
}
mock.module("@/hosted/billing/hooks", () => ({
	usePlans: () => ({
		data: [
			plan("compute_basic", 900),
			plan("compute_performance", 1900),
			plan("compute_power", 3900),
		],
		isPending: false,
	}),
}));

const { ComputePlanSection } = await import("./compute-plan-section");

/** A paid agent whose subscription carries no price of its own, so the catalog's is shown. */
function render(planSlug: string) {
	const deployment = hostedDeploymentFixture({
		id: "hdep_paid",
		currentPlanSlug: planSlug,
		computeSubscription: {
			subscription_id: 7,
			funding_source: "wallet",
			currency: "usd",
			billing_term_months: 1,
			status: "active",
			payment_state: "ok",
			cancel_at_period_end: false,
		} as never,
	});
	renderToStaticMarkup(<ComputePlanSection deployment={deployment} />);
	return {
		plan: card?.view.plan,
		price: card?.view.commercialFacts.find((fact) => fact.label === "Price")?.value,
		actions: offered?.actions.map((action) => action.kind) ?? [],
		cancelTitle: offered?.cancelTitle,
	};
}

beforeEach(() => {
	card = undefined;
	offered = undefined;
});

test("a Power agent has Power's plan, catalog price, manage action and cancel title", () => {
	const shown = render("compute_power");
	expect(shown.plan).toBe("Power plan");
	expect(shown.price).toBe("$39.00/mo");
	expect(shown.actions).toContain("manage");
	expect(shown.cancelTitle).toBe("Cancel Power subscription?");
});

test("every tier takes its own catalog price", () => {
	expect(render("compute_basic")).toMatchObject({ plan: "Starter plan", price: "$9.00/mo" });
	expect(render("compute_performance")).toMatchObject({ plan: "Builder plan", price: "$19.00/mo" });
});

test("a plan nobody knows has no tier's name or price, and no manage action", () => {
	const shown = render("compute_unknown");
	expect(shown.plan).toBe("Compute plan");
	expect(shown.price).toBe("Unavailable");
	expect(shown.actions).not.toContain("manage");
});
