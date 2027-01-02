import { beforeEach, expect, mock, test } from "bun:test";
import type { ComputePlanChangeQuoteResponse } from "@iforge/shared/api";
import { planChangeCopy } from "@iforge/shared/view";
import type { ReactNode } from "react";
import * as React from "react";
import { hostedDeploymentFixture } from "../../../../../../packages/shared/src/view/hosted-deployment.test-fixture";

/*
 * React Native cannot load under Bun, and a static render cannot press anything. So the route
 * and the sheet are called as plain functions, with state kept here by call order, and the
 * returned element tree is read: the controls are the elements themselves.
 */
const states: unknown[] = [];
let cursor = 0;
mock.module("react", () => ({
	...React,
	useState: <T,>(initial: T | (() => T)) => {
		const index = cursor++;
		if (!(index in states))
			states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
		const set = (next: T | ((value: T) => T)) => {
			states[index] =
				typeof next === "function" ? (next as (value: T) => T)(states[index] as T) : next;
		};
		return [states[index] as T, set] as const;
	},
	useMemo: <T,>(create: () => T) => create(),
	useEffect: () => {},
}));

const named = (name: string) => {
	const Component = () => null;
	Component.displayName = name;
	return Component;
};
const parts = {
	Alert: named("Alert"),
	SheetPage: named("SheetPage"),
	Text: named("Text"),
	AppView: named("AppView"),
	Button: named("Button"),
	ChoiceSelect: named("ChoiceSelect"),
	NativeSegments: named("NativeSegments"),
};

for (const icon of [
	"calendar-clock",
	"credit-card",
	"refresh-cw",
	"triangle-alert",
	"wallet-cards",
])
	mock.module(`lucide-react-native/icons/${icon}`, () => ({ default: named(icon) }));
mock.module("react-native", () => ({ Alert: { alert: () => undefined } }));
mock.module("expo-router", () => ({ useLocalSearchParams: () => ({ id: AGENT_ID }) }));
mock.module("expo-web-browser", () => ({ openBrowserAsync: async () => undefined }));
mock.module("@/components/api-error-panel", () => ({ ApiErrorPanel: named("ApiErrorPanel") }));
mock.module("@/components/ui/alert", () => ({ Alert: parts.Alert }));
mock.module("@/components/ui/button", () => ({ Button: parts.Button }));
mock.module("@/components/ui/feedback", () => ({ LoadingScreen: named("LoadingScreen") }));
mock.module("@/components/ui/icon", () => ({ Icon: named("Icon") }));
mock.module("@/components/ui/input", () => ({ Label: named("Label") }));
mock.module("@/components/ui/sheet-page", () => ({ SheetPage: parts.SheetPage }));
mock.module("@/components/ui/text", () => ({ Text: parts.Text }));
mock.module("@/components/ui/view", () => ({ AppView: parts.AppView }));
mock.module("@/components/dashboard/controls", () => ({ ChoiceSelect: parts.ChoiceSelect }));
mock.module("@/platform/navigation/segmented-control", () => ({
	NativeSegments: parts.NativeSegments,
}));
mock.module("@/platform/navigation/use-sheet", () => ({
	useSheet: () => ({ close: async () => undefined }),
}));
mock.module("@/platform/store/store-provider", () => ({
	useStoreSurfaces: () => ({ cardBilling: true }),
}));
mock.module("@/hosted/billing/components/wallet-debit-equation", () => ({
	WalletDebitEquation: named("WalletDebitEquation"),
}));
mock.module("@/hosted/billing/wallet/balance-card", () => ({
	WalletTopUpAction: named("WalletTopUpAction"),
}));

const AGENT_ID = "4e2e5000-0005-4c00-8000-000000000005";
const account = {
	accountKey: "account",
	generation: 1,
	isReady: true,
	isCurrent: () => true,
	signal: { aborted: false },
};
mock.module("@/platform/account-lifecycle", () => ({
	accountQueryKey: (_scope: unknown, ...key: string[]) => key,
	useAccountScope: () => account,
	useAccountRead: () => (run: (signal: undefined) => unknown) => run(undefined),
}));
const actions: Promise<unknown>[] = [];
mock.module("@/platform/auth/use-auth-action", () => ({
	useAuthAction: () => ({
		busy: false,
		error: false,
		run: (work: (owns: () => boolean) => Promise<unknown>) => {
			actions.push(work(() => true));
		},
	}),
}));

const quoteRequests: unknown[] = [];
let quote: ComputePlanChangeQuoteResponse;
mock.module("@/lib/api-provider", () => ({
	useMobileApi: () => ({
		compute: {
			getProductCapabilities: async () => ({ can_use_v2: true }),
			listPlans: async () => freshPlans ?? plans,
			quotePlanChange: async (body: unknown) => {
				quoteRequests.push(body);
				return quote;
			},
		},
		hosted: null,
	}),
}));

// Made-up sizes and amounts.
function plan(slug: string, monthly: number, annual: number) {
	return {
		slug,
		name: slug,
		price_cents: monthly,
		signup_grant_usd: "0",
		vcpu: 1,
		ram_gb: 2,
		disk_size: 10,
		offers: [
			{
				billing_term_months: 1,
				price_cents: monthly,
				effective_monthly_price_cents: monthly,
				discount_percent: 0,
			},
			{
				billing_term_months: 12,
				price_cents: annual,
				effective_monthly_price_cents: Math.round(annual / 12),
				discount_percent: 17,
			},
		],
	};
}
const starter = plan("compute_basic", 900, 9000);
const builder = plan("compute_performance", 1900, 19000);
const power = plan("compute_power", 3900, 39000);

let plans: ReturnType<typeof plan>[] = [];
/** What the catalog answers now, when it is no longer what the sheet was opened with. */
let freshPlans: ReturnType<typeof plan>[] | null = null;
let status = "active";
const powerAgent = () =>
	hostedDeploymentFixture({
		id: "hdep_power",
		agentId: AGENT_ID,
		currentPlanSlug: "compute_power",
		computeSubscription: {
			subscription_id: 7,
			funding_source: "wallet",
			price_cents: 3900,
			currency: "usd",
			billing_term_months: 1,
			status,
			payment_state: status === "past_due" ? "past_due" : "ok",
			cancel_at_period_end: false,
		},
	});
mock.module("@tanstack/react-query", () => ({
	useQuery: () => ({ data: powerAgent(), isPending: false, error: null }),
	useQueryClient: () => ({ invalidateQueries: async () => undefined }),
}));
mock.module("@/hooks/use-dashboard-agents", () => ({
	useDashboardDeployments: () => ({
		data: [{ agent_id: AGENT_ID, resource: { id: "hdep_power" } }],
		isPending: false,
		error: null,
	}),
	useProductCapabilities: () => ({ data: { can_use_v2: true } }),
}));
mock.module("@/hosted/billing/hooks", () => ({
	usePlans: () => ({ data: plans, isPending: false }),
	useWallet: () => ({ data: { balance_usd: "500.00" } }),
}));

const { default: PlanChangeRoute } = await import("./plan-change-sheet");
const { PlanField, TermField } = await import("./subscription-sheet-controls");

type Element = React.ReactElement<Record<string, unknown>>;

/** Every element of a tree, those passed as props other than children included. */
function elements(node: unknown, found: Element[] = []): Element[] {
	if (Array.isArray(node)) for (const child of node) elements(child, found);
	else if (React.isValidElement(node)) {
		const element = node as Element;
		found.push(element);
		for (const value of Object.values(element.props)) elements(value, found);
	}
	return found;
}

/** Renders the route, then the sheet it returns, then the sheet's own field components. */
function render() {
	cursor = 0;
	const route = PlanChangeRoute() as Element;
	const sheet = (route.type as (props: unknown) => ReactNode)(route.props);
	const page = elements(sheet);
	const fields = page.filter((element) => element.type === PlanField || element.type === TermField);
	const inFields = fields.flatMap((field) =>
		elements((field.type as (props: unknown) => ReactNode)(field.props)),
	);
	const all = [...page, ...inFields];
	const of = (type: unknown) => all.filter((element) => element.type === type);
	const text = (element: Element) =>
		([element.props.children].flat(3) as unknown[])
			.filter((child) => typeof child === "string" || typeof child === "number")
			.join("");
	return {
		title: page[0]?.props.title,
		description: page[0]?.props.description,
		alerts: of(parts.Alert).map((alert) => [alert.props.title, text(alert)]),
		texts: of(parts.Text).map(text),
		planSelect: of(parts.ChoiceSelect)[0]?.props as
			| { value: string; options: { value: string; label: string }[] }
			| undefined,
		termOptions: of(TermField)[0]?.props as
			| { offers: { price_cents: number }[]; onChange: (months: number) => void }
			| undefined,
		press: (label: string) => {
			const button = of(parts.Button).find((element) =>
				elements(element.props.children).some((child) => text(child) === label),
			);
			if (!button) throw new Error(`no button labelled ${label}`);
			expect(button.props.disabled).toBe(false);
			(button.props.onPress as () => void)();
		},
	};
}

beforeEach(() => {
	states.length = 0;
	actions.length = 0;
	quoteRequests.length = 0;
	plans = [starter, builder, power];
	freshPlans = null;
	status = "active";
});

test("the sheet of a Power agent opens on Power, with Power's own terms", () => {
	const view = render();
	expect(view.planSelect?.value).toBe("compute_power");
	expect(view.planSelect?.options).toEqual([
		{ value: "compute_basic", label: "Starter" },
		{ value: "compute_performance", label: "Builder" },
		{ value: "compute_power", label: "Power" },
	]);
	expect(view.termOptions?.offers.map((offer) => offer.price_cents)).toEqual([3900, 39000]);
	// The plan an owner has keeps its own price, so the catalog's is shown for another choice only.
	expect(view.texts).not.toContain(planChangeCopy.listedPrice("$39.00", 1));
	expect(view.texts).toContain(planChangeCopy.tierIsFixed);
});

test("a year of Power is no downgrade, and names its price and the day it is charged", async () => {
	quote = {
		operation_id: "op_1",
		// Billing's own answer for it: a year costs less a month, and nothing is due today.
		change_kind: "scheduled_downgrade",
		billing_effect: "period_end",
		effective_at: "2026-08-15T12:00:00Z",
		funding_source: "wallet",
		current_plan_slug: "compute_power",
		current_billing_term_months: 1,
		target_plan_slug: "compute_power",
		target_billing_term_months: 12,
		amount_cents: 0,
		amount_usd: "0.00",
	} as ComputePlanChangeQuoteResponse;
	render().termOptions?.onChange(12);
	expect(render().texts).toContain(planChangeCopy.listedPrice("$390.00", 12));
	// The price moved after the sheet was opened: the confirmation shows what the quote holds.
	freshPlans = [plan("compute_power", 4100, 41000)];
	render().press(planChangeCopy.reviewChange);
	await Promise.all(actions);
	expect(quoteRequests).toEqual([
		{
			deployment_id: "hdep_power",
			target_plan_slug: "compute_power",
			target_billing_term_months: 12,
			funding_source: "wallet",
		},
	]);
	const confirm = render();
	expect(confirm.texts).toContain("Power · Annual");
	expect(confirm.title).toBe("Change billing term");
	expect(confirm.description).toBe(
		"Your plan stays the same. From Aug 15, 2026 you pay $410.00 a year.",
	);
	expect(confirm.alerts).toEqual([
		["No charge today", "$410.00 is charged on Aug 15, 2026, when your current term ends."],
	]);
});

test("a year whose price cannot be read is not offered for confirmation", async () => {
	freshPlans = [starter];
	render().termOptions?.onChange(12);
	render().press(planChangeCopy.reviewChange);
	await Promise.all(actions);
	const view = render();
	expect(view.title).toBe(planChangeCopy.manageTitle);
	expect(view.texts).toContain(planChangeCopy.quoteMismatchTitle);
});

test("the plan field lists the tiers the catalog sells, and always the current one", () => {
	plans = [starter];
	const view = render();
	expect(view.planSelect?.options.map((option) => option.label)).toEqual(["Starter", "Power"]);
	expect(view.planSelect?.value).toBe("compute_power");
});

test("the payment-source step, where no tier can be chosen, says nothing about tiers", () => {
	status = "past_due";
	const view = render();
	expect(view.planSelect).toBeUndefined();
	expect(view.texts).not.toContain(planChangeCopy.tierIsFixed);
});
