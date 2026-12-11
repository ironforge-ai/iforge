import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as billingClientModule from "@/hosted/billing/billing-client";
import type { ComputeSubscriptionListItem } from "@/hosted/billing/contracts";
import { BillingApiError } from "@/hosted/billing/errors";
import { billingKeys } from "@/hosted/billing/query-keys";
import { renderedText } from "@/lib/rendered-text";

/**
 * Fork-owned pins for 06.5-26 (D-10, D-09, 06.1 D-10, T-06.5-54): the merged
 * dashboard has new callers of hosted `/v2` operations the iforge hosted service
 * does not serve. Each one must degrade without a broken screen:
 *
 * - `GET /v2/subscription/trial-offer` is never requested while the Sui channel
 *   gate holds, and a 404 leaves the wizard's `cardless_trial` reading false.
 * - The read-only store views (#1767) render nothing for a subscription with no
 *   store funding, which is all the iforge billing service returns (D-09).
 * - No web or CLI source imports the mobile-only store or deployment-mutation
 *   clients (D-09).
 *
 * `useTrialOffer` reads its client from `useBillingClient()`, which has no
 * provider to inject through, so this file swaps that one export for a stub with
 * `mock.module`, as `x402-card.deferred.iforge.test.tsx` does. The stub hands every
 * other caller the real hook. The file lives beside the billing code, not in an
 * upstream-tracked test, so an upstream merge cannot drop it (03.1 D-02).
 */

type BillingClient = billingClientModule.BillingClient;

const realBillingClient = { ...billingClientModule };
let recordingClient: BillingClient | null = null;

mock.module("@/hosted/billing/billing-client", () => ({
	...realBillingClient,
	useBillingClient: (): BillingClient => recordingClient ?? realBillingClient.useBillingClient(),
}));

const previousBypass = process.env.VITE_DEV_AUTH_BYPASS;
process.env.VITE_IFORGE_API_URL ??= "http://localhost:8000";
process.env.VITE_IFORGE_DEPLOY_API_URL ??= "http://localhost:50021";
process.env.VITE_CLERK_PUBLISHABLE_KEY ??= "pk_test_dummy";
process.env.VITE_DEV_AUTH_BYPASS = "true";
const { useTrialOffer } = await import("@/hosted/billing/hooks");
const { SubscriptionRow } = await import("@/hosted/billing/subscription/subscriptions-section");
if (previousBypass === undefined) delete process.env.VITE_DEV_AUTH_BYPASS;
else process.env.VITE_DEV_AUTH_BYPASS = previousBypass;

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	recordingClient = null;
});

afterAll(() => {
	recordingClient = null;
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function clientAnswering(respond: (request: Request) => Response) {
	const seen: Array<{ method: string; path: string }> = [];
	const client = realBillingClient.createBillingClient(async () => "test-token", {
		fetch: async (request) => {
			seen.push({ method: request.method, path: new URL(request.url).pathname });
			return respond(request);
		},
		operationPollLimit: 1,
		sleep: async () => undefined,
	});
	return { client, seen };
}

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Render a component that calls `useTrialOffer`, then mount its query like a browser would. */
function mountTrialOffer(channel: string | null, client: BillingClient) {
	recordingClient = client;
	const queryClient = new QueryClient();
	cleanups.push(() => queryClient.clear());
	const Probe = () => {
		useTrialOffer(channel);
		return null;
	};
	renderToStaticMarkup(
		createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)),
	);
	const query = queryClient
		.getQueryCache()
		.find({ queryKey: billingKeys.trialOffer(channel ?? "") });
	if (!query) throw new Error("useTrialOffer did not register its query");
	const observer = new QueryObserver(queryClient, { ...query.options, retry: false } as never);
	cleanups.push(observer.subscribe(() => undefined));
	return { query, enabled: (query.options as { enabled?: boolean }).enabled };
}

describe("06.5-26: GET /v2/subscription/trial-offer degrades", () => {
	test("a 404, 405 or 501 answer is a BillingApiError the query can hold, not a crash", async () => {
		for (const status of [404, 405, 501]) {
			const { client, seen } = clientAnswering(() =>
				jsonResponse({ detail: "not served" }, status),
			);
			const error = await client.getTrialOffer("sui").catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(BillingApiError);
			expect((error as BillingApiError).status).toBe(status);
			expect(seen).toEqual([{ method: "GET", path: "/v2/subscription/trial-offer" }]);
		}
	});

	test("with no plugin bundle channel the trial offer is never requested", async () => {
		const requested: string[] = [];
		const client = {
			getTrialOffer: async (channel: string) => {
				requested.push(channel);
				return { cardless_trial: true };
			},
		} as unknown as BillingClient;
		const mounted = mountTrialOffer(null, client);
		await settle();
		expect(mounted.enabled).toBe(false);
		expect(mounted.query.state.fetchStatus).toBe("idle");
		expect(requested).toEqual([]);
	});

	test("a 404 on the offer leaves cardless_trial reading false", async () => {
		const client = {
			getTrialOffer: async () => {
				throw new BillingApiError(404, "not served", undefined, null);
			},
		} as unknown as BillingClient;
		const mounted = mountTrialOffer("sui", client);
		await settle();
		await settle();
		expect(mounted.query.state.status).toBe("error");
		const data = mounted.query.state.data as { cardless_trial?: boolean } | undefined;
		// The wizard's only two reads, written exactly as the wizard writes them.
		expect(data?.cardless_trial === true).toBe(false);
	});

	test("the wizard keeps partner channels unreachable and reads the offer null-safely", () => {
		const code = readFileSync(new URL("./deploy/deploy-wizard.tsx", import.meta.url), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.split("\n")
			.map((line) => {
				const comment = line.indexOf("//");
				return comment === -1 ? line : line.slice(0, comment);
			})
			.join("\n");
		expect(code).toContain(
			"const channel = (false as boolean) ? resolveDeployChannel(search) : null;",
		);
		expect(code).toContain("const trialOffer = useTrialOffer(pluginBundle);");
		const reads = code.match(/\btrialOffer\.[A-Za-z]+/g) ?? [];
		expect(reads.length).toBeGreaterThan(0);
		for (const read of reads) expect(read).toBe("trialOffer.data");
		expect(code.match(/trialOffer\.data(?!\?\.cardless_trial === true)/g) ?? []).toEqual([]);
	});
});

function subscriptionPayload(items: unknown[]) {
	return { items, next_cursor: null };
}

function plainRow(
	overrides: Partial<ComputeSubscriptionListItem> = {},
): ComputeSubscriptionListItem {
	return {
		subscription_id: "csub_card",
		subscription_kind: "paid",
		plan_slug: "compute_basic",
		funding_source: "stripe",
		status: "active",
		price_cents: 1500,
		currency: "usd",
		billing_term_months: 1,
		current_period_end: "2026-11-07T12:00:00Z",
		cancel_at_period_end: false,
		deployment_id: "hdep_card",
		agent_name: "Card agent",
		is_orphan: false,
		payment_state: "ok",
		latest_failed_invoice_hosted_url: null,
		next_payment_attempt_at: null,
		recovery_action: null,
		pending_plan_slug: null,
		actions: { cancel: null, resume: false, command_state: null },
		...overrides,
	};
}

function renderRow(subscription: ComputeSubscriptionListItem): string {
	return renderedText(
		renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(SubscriptionRow, {
					subscription,
					management: { action: "hidden", target: null, unavailableReason: null },
					onPlanChange: () => {
						throw new Error("These rows must not open plan changes");
					},
					reusableSubscriptionIds: new Set<string>(),
					reusableInventoryUncertain: false,
				}),
			),
		),
	);
}

const STORE_COPY = [
	"App Store",
	"Google Play",
	"Test Store",
	"Billed through",
	"Manage it on your device",
];

describe("06.5-26: store views render nothing without store funding (D-09)", () => {
	test("a /v2/subscriptions payload with no store fields renders no store view", async () => {
		const { client } = clientAnswering(() =>
			jsonResponse(
				subscriptionPayload([
					plainRow(),
					plainRow({
						subscription_id: "csub_wallet",
						funding_source: "wallet",
						deployment_id: "hdep_wallet",
						agent_name: "Wallet agent",
					}),
				]),
			),
		);
		const page = await client.getSubscriptions(20, null);
		const items = (page.items ?? []) as ComputeSubscriptionListItem[];
		expect(items).toHaveLength(2);
		for (const item of items) {
			expect(item.funding_source).not.toBe("store");
			expect(item.store_management ?? null).toBeNull();
			const text = renderRow(item);
			expect(text.length).toBeGreaterThan(0);
			for (const copy of STORE_COPY) expect(text).not.toContain(copy);
		}
	});

	test("an explicit null store_management on a card row stays invisible", () => {
		const text = renderRow(plainRow({ store_management: null }));
		for (const copy of STORE_COPY) expect(text).not.toContain(copy);
	});

	test("a card row with a stray store_management still renders as a card row", () => {
		const text = renderRow(
			plainRow({
				store_management: {
					contract_id: "11111111-1111-4111-8111-111111111111",
					provider: "app_store",
					product_id: "unused",
					management_url: null,
					auto_renews: true,
					renews_or_ends_at: null,
					state: "active",
				},
			}),
		);
		// Funding source decides the view; the store block is read only for "store" rows.
		expect(text).not.toContain("Billed through");
	});
});

describe("06.5-26: mobile-only clients stay out of web and CLI (D-09)", () => {
	const roots = [
		fileURLToPath(new URL("../../", import.meta.url)),
		fileURLToPath(new URL("../../../../../packages/cli/src/", import.meta.url)),
	];

	function sources(directory: string): string[] {
		return readdirSync(directory, { withFileTypes: true, recursive: true })
			.filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
			.filter((entry) => !/\.test\.(ts|tsx)$/.test(entry.name))
			.map((entry) => `${entry.parentPath}/${entry.name}`)
			.filter((file) => !file.includes("/node_modules/"));
	}

	test("no web or CLI source imports store-client or createDeploymentMutationClient", () => {
		const scanned = roots.flatMap(sources);
		expect(scanned.length).toBeGreaterThan(100);
		const offenders = scanned.filter((file) =>
			/store-client|createDeploymentMutationClient|createStoreClient/.test(
				readFileSync(file, "utf8"),
			),
		);
		expect(offenders).toEqual([]);
	});
});
