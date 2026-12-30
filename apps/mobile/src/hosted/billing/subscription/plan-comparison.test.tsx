import { beforeEach, expect, mock, test } from "bun:test";
import type { DeployComponents } from "@iforge/shared/api";
import { COMPUTE_TIERS, noComputePlansCopy } from "@iforge/shared/view";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// React Native cannot load under Bun: render the screen with plain primitives.
// `test:internal` runs each file with `--isolate`, so these module mocks stay in this file.
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const tag =
	(name: string) =>
	({ children }: { children?: ReactNode }) => <div data-part={name}>{children}</div>;
const icon = (name: string) => () => <i data-icon={name} />;
const buttons: { disabled?: boolean; onPress: () => void }[] = [];

for (const name of ["check", "cpu", "zap", "rocket", "inbox"])
	mock.module(`lucide-react-native/icons/${name}`, () => ({ default: icon(name) }));
mock.module("@/components/settings/settings-panel-header", () => ({
	SettingsSection: ({ actions, children }: { actions?: ReactNode; children?: ReactNode }) => (
		<>
			<div data-part="actions">{actions}</div>
			{children}
		</>
	),
}));
mock.module("@/components/ui/card", () => ({
	Card: tag("card"),
	CardContent: passthrough,
	CardDescription: passthrough,
	CardHeader: passthrough,
	CardTitle: tag("title"),
}));
mock.module("@/components/ui/icon", () => ({
	Icon: ({ as: As }: { as: () => ReactNode }) => <As />,
}));
mock.module("@/components/ui/view", () => ({ AppView: passthrough }));
mock.module("@/components/ui/web-layout", () => ({
	WebContent: passthrough,
	WebIcon: () => null,
	WebText: passthrough,
	WebView: passthrough,
	webView: () => "",
}));
mock.module("@/components/dashboard/controls", () => ({
	ActionButton: ({
		label,
		...button
	}: {
		label: string;
		disabled?: boolean;
		onPress: () => void;
	}) => {
		buttons.push(button);
		return <>{label}</>;
	},
}));
mock.module("@/lib/i18n", () => ({ useI18n: () => (key: string) => key }));
mock.module("@/platform/navigation/segmented-control", () => ({
	NativeSegments: () => <div data-part="terms" />,
}));
mock.module("@/platform/store/store-provider", () => ({
	useStoreSurfaces: () => ({ cardBilling: true }),
}));

const { PlanComparison } = await import("./plan-comparison");

type Plan = DeployComponents["schemas"]["V2PlanResponse"];

// Made-up sizes and amounts.
function plan(slug: string, price: number, vcpu: number): Plan {
	return {
		slug,
		name: slug,
		price_cents: price,
		signup_grant_usd: "0",
		vcpu,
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
const sandbox = plan("compute_basic", 900, 1);
const builder = plan("compute_performance", 1900, 2);
const power = plan("compute_power", 3900, 3);

function render(plans: Plan[], reloading = false, onReload = () => {}) {
	return renderToStaticMarkup(
		<PlanComparison plans={plans} reloading={reloading} onReload={onReload} />,
	);
}

const cards = (markup: string) => markup.split('data-part="card"').slice(1);

beforeEach(() => {
	buttons.length = 0;
});

test("one card for each sold tier, in table order, with its own name, glyph, size and price", () => {
	const shown = cards(render([power, sandbox, builder]));
	expect(shown).toHaveLength(3);
	for (const [index, [slug, glyph, price, vcpu]] of (
		[
			["compute_basic", "cpu", "$9.00/mo", 1],
			["compute_performance", "zap", "$19.00/mo", 2],
			["compute_power", "rocket", "$39.00/mo", 3],
		] as const
	).entries()) {
		const card = shown[index] ?? "";
		expect(card).toContain(`<div data-part="title">${COMPUTE_TIERS[slug].label}</div>`);
		expect(card).toContain(COMPUTE_TIERS[slug].description);
		expect(card).toContain(`${COMPUTE_TIERS[slug].label} subscription`);
		expect(card).toContain(`data-icon="${glyph}"`);
		expect(card).toContain(price);
		expect(card).toContain(`Up to ${vcpu} vCPU`);
		expect(card).toContain("billingParity.chooseRuntime");
	}
});

test("a tier the catalog does not sell has no card", () => {
	const markup = render([sandbox, power]);
	expect(cards(markup)).toHaveLength(2);
	expect(markup).not.toContain(COMPUTE_TIERS.compute_performance.label);
	expect(markup).not.toContain(noComputePlansCopy.title);
});

test("a catalog that sells no tier says so in place of the cards, and reloads", () => {
	let reloads = 0;
	const markup = render([], false, () => {
		reloads += 1;
	});
	expect(markup).toContain(noComputePlansCopy.title);
	expect(markup).toContain(noComputePlansCopy.description);
	expect(markup).toContain(noComputePlansCopy.reload);
	expect(cards(markup)).toHaveLength(0);
	expect(markup).toContain('<div data-part="actions"></div>');
	expect(buttons).toHaveLength(1);
	expect(buttons[0]?.disabled).toBe(false);
	buttons[0]?.onPress();
	expect(reloads).toBe(1);
	render([], true);
	expect(buttons.at(-1)?.disabled).toBe(true);
});
