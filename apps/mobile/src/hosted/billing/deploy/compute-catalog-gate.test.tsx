import { beforeEach, expect, mock, test } from "bun:test";
import type { HostedDeployPlan } from "@iforge/shared/api";
import { deployFormCopy, noComputePlansCopy } from "@iforge/shared/view";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// React Native cannot load under Bun: render the gate with plain primitives.
// `test:internal` runs each file with `--isolate`, so these module mocks stay in this file.
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const buttons: { disabled?: boolean; onPress: () => void }[] = [];
mock.module("lucide-react-native/icons/inbox", () => ({ default: () => null }));
mock.module("@/components/ui/web-layout", () => ({
	WebContent: passthrough,
	WebIcon: () => null,
	WebText: passthrough,
	WebView: passthrough,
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

const { ComputeCatalogGate } = await import("@/hosted/billing/deploy/compute-catalog-gate");

const starter: HostedDeployPlan = {
	slug: "compute_basic",
	name: "Starter",
	price_cents: 1000,
	vcpu: 2,
	ram_gb: 4,
	disk_size: 20,
	signup_grant_usd: "0",
};

function render(
	plans: HostedDeployPlan[] | undefined,
	reloading = false,
	onReload = () => {},
	chosenTier: "compute_basic" | "compute_power" | null = null,
) {
	return renderToStaticMarkup(
		<ComputeCatalogGate
			plans={plans}
			chosenTier={chosenTier}
			reloading={reloading}
			onReload={onReload}
		>
			term switcher, cards and fixed-tier sentence
		</ComputeCatalogGate>,
	);
}

beforeEach(() => {
	buttons.length = 0;
});

test("a catalog that sells no tier says so in place of the choices, and reloads", () => {
	let reloads = 0;
	for (const plans of [[], [{ ...starter, slug: "compute_unknown" }]]) {
		buttons.length = 0;
		const markup = render(plans as HostedDeployPlan[], false, () => {
			reloads += 1;
		});
		expect(markup).toContain(noComputePlansCopy.title);
		expect(markup).toContain(noComputePlansCopy.description);
		expect(markup).toContain(noComputePlansCopy.reload);
		expect(markup).not.toContain("cards");
		expect(buttons).toHaveLength(1);
		expect(buttons[0]?.disabled).toBe(false);
		buttons[0]?.onPress();
	}
	expect(reloads).toBe(2);
	render([], true);
	expect(buttons.at(-1)?.disabled).toBe(true);
});

test("a sold tier shows the choices and no empty state", () => {
	const markup = render([starter]);
	expect(markup).toBe("term switcher, cards and fixed-tier sentence");
});

test("a catalog that has not answered shows neither", () => {
	expect(render(undefined)).toBe("");
});

test("a chosen tier that left the catalog is said to be gone, above the choices", () => {
	const gone = render([starter], false, undefined, "compute_power");
	expect(gone).toBe(
		`${deployFormCopy.tierWithdrawn("Power")}term switcher, cards and fixed-tier sentence`,
	);
	expect(render([starter], false, undefined, "compute_basic")).not.toContain("no longer available");
	// With nothing left to choose, the empty state says it all.
	expect(render([], false, undefined, "compute_power")).not.toContain("no longer available");
});
