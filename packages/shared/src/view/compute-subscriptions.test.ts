import { describe, expect, test } from "bun:test";
import type { DeployComponents, DeploymentRead } from "../api";
import {
	deployFormCopy,
	noComputePlansCopy,
	subscriptionSourceCopy,
} from "./subscription-source-picker";

type BillingOffer = DeployComponents["schemas"]["V2BillingOfferResponse"];
type Plan = DeployComponents["schemas"]["V2PlanResponse"];
type HostedComputeSubscription = NonNullable<
	NonNullable<DeploymentRead["commercial_display"]>["compute_subscription"]
>;

import {
	COMPUTE_BASIC_SLUG,
	COMPUTE_PERFORMANCE_SLUG,
	COMPUTE_POWER_SLUG,
	COMPUTE_TIER_SLUGS,
	COMPUTE_TIERS,
	commonExplicitBillingOffers,
	computeFundingMode,
	computeFundingSource,
	computeSubscriptionCancellationCopy,
	computeSubscriptionCancellationSuccessCopy,
	computeSubscriptionId,
	computeSubscriptionLifecycle,
	computeSubscriptionsRecoveryRefetchInterval,
	computeTierLabel,
	isBasicCompute,
	isComputePlanSlug,
	isComputeSubscriptionRenewing,
	isHistoricalAccountSubscription,
	isIncludedBasicSubscription,
	offeredTiers,
	pendingComputePlanSlug,
	pendingPlanScheduleCopy,
	resolvePlan,
	resolveSubscriptionCreatePlanSlug,
	selectExplicitOfferForTerm,
	selectOfferForTerm,
	tierOffers,
	withdrawnTier,
} from "./compute-subscriptions";

function offer(term: number, priceCents: number): BillingOffer {
	return {
		billing_term_months: term,
		price_cents: priceCents,
		effective_monthly_price_cents: Math.round(priceCents / term),
		discount_percent: 0,
	};
}

function plan(overrides: Partial<Plan> & Pick<Plan, "slug" | "price_cents">): Plan {
	const { slug, price_cents: priceCents, ...rest } = overrides;
	return {
		slug,
		name: slug,
		price_cents: priceCents,
		signup_grant_usd: "0",
		vcpu: 1,
		ram_gb: 1,
		disk_size: 10,
		...rest,
	};
}

function subscription(): HostedComputeSubscription {
	return {
		status: "active",
		funding_source: "stripe",
		payment_state: "ok",
		billing_term_months: 1,
		price_cents: 900,
		currency: "usd",
		cancel_at_period_end: false,
	};
}

function includedSubscription(): HostedComputeSubscription {
	return {
		...subscription(),
		subscription_id: 7,
		funding_source: null,
		price_cents: 0,
	};
}

describe("the deploy form's words", () => {
	test("say that a tier is for good", () => {
		expect(deployFormCopy.tierIsFixed).toBe(
			"An agent stays on the tier you choose here. To change tier later, delete the agent and deploy a new one.",
		);
	});

	test("hold no old tier name, the free slot's included", () => {
		const words = JSON.stringify([deployFormCopy, subscriptionSourceCopy, noComputePlansCopy]);
		expect(words).not.toMatch(/\b(Basic|Performance|Sandbox)\b/);
		expect(subscriptionSourceCopy.includedTitle).toBe("Starter plan");
	});
});

describe("compute plan resolvers", () => {
	test("resolvePlan selects only the canonical slug", () => {
		const otherPaid = plan({ slug: "legacy_paid", price_cents: 1900 });
		const canonical = plan({ slug: COMPUTE_PERFORMANCE_SLUG, price_cents: 0 });

		expect(resolvePlan([otherPaid, canonical], COMPUTE_PERFORMANCE_SLUG)).toBe(canonical);
	});

	test("resolvePlan does not infer a tier from a positive price", () => {
		const basic = plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900 });
		const paid = plan({ slug: "paid", price_cents: 1900 });

		expect(resolvePlan([basic, paid], COMPUTE_PERFORMANCE_SLUG)).toBeUndefined();
	});

	test("resolvePlan selects the plan of the slug", () => {
		const basic = plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900 });
		const power = plan({ slug: COMPUTE_POWER_SLUG, price_cents: 2900 });

		expect(resolvePlan([basic, power], COMPUTE_POWER_SLUG)).toBe(power);
		expect(resolvePlan([basic], COMPUTE_POWER_SLUG)).toBeUndefined();
		expect(resolvePlan(undefined, COMPUTE_BASIC_SLUG)).toBeUndefined();
	});

	test("offeredTiers follows the table, not the order of the answer", () => {
		const basic = plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900 });
		const performance = plan({ slug: COMPUTE_PERFORMANCE_SLUG, price_cents: 1900 });
		const power = plan({ slug: COMPUTE_POWER_SLUG, price_cents: 2900 });
		const unknown = plan({ slug: "compute_unknown", price_cents: 100 });

		expect(offeredTiers([power, unknown, basic, performance])).toEqual([
			COMPUTE_BASIC_SLUG,
			COMPUTE_PERFORMANCE_SLUG,
			COMPUTE_POWER_SLUG,
		]);
		expect(offeredTiers([performance, basic])).toEqual([
			COMPUTE_BASIC_SLUG,
			COMPUTE_PERFORMANCE_SLUG,
		]);
		expect(offeredTiers(undefined)).toEqual([]);
	});

	test("tierOffers derives a monthly offer for every tier but Starter", () => {
		const monthly = (priceCents: number) => [
			{
				billing_term_months: 1,
				price_cents: priceCents,
				effective_monthly_price_cents: priceCents,
				discount_percent: 0,
			},
		];

		expect(tierOffers(plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900 }))).toEqual([]);
		expect(tierOffers(plan({ slug: COMPUTE_PERFORMANCE_SLUG, price_cents: 1900 }))).toEqual(
			monthly(1900),
		);
		expect(tierOffers(plan({ slug: COMPUTE_POWER_SLUG, price_cents: 2900 }))).toEqual(
			monthly(2900),
		);
		// A plan the table does not know sells only what the answer lists.
		expect(tierOffers(plan({ slug: "compute_unknown", price_cents: 100 }))).toEqual([]);
		const annual = offer(12, 9600);
		expect(
			tierOffers(plan({ slug: COMPUTE_POWER_SLUG, price_cents: 2900, offers: [annual] })),
		).toEqual([annual]);
	});
});

describe("compute tier naming", () => {
	test("names Starter, Builder and Power in this order", () => {
		expect(COMPUTE_TIER_SLUGS).toEqual([
			COMPUTE_BASIC_SLUG,
			COMPUTE_PERFORMANCE_SLUG,
			COMPUTE_POWER_SLUG,
		]);
		expect(COMPUTE_TIER_SLUGS.map((slug) => COMPUTE_TIERS[slug].label)).toEqual([
			"Starter",
			"Builder",
			"Power",
		]);
		expect(COMPUTE_TIER_SLUGS.map((slug) => computeTierLabel(slug))).toEqual([
			"Starter",
			"Builder",
			"Power",
		]);
	});

	test("never names a tier for a slug nobody knows", () => {
		for (const slug of [null, undefined, "compute_unknown", "toString"]) {
			expect(computeTierLabel(slug)).toBe("Compute");
		}
	});

	test("accepts exactly the three plan slugs", () => {
		for (const slug of [COMPUTE_BASIC_SLUG, COMPUTE_PERFORMANCE_SLUG, COMPUTE_POWER_SLUG]) {
			expect(isComputePlanSlug(slug)).toBe(true);
		}
		for (const slug of ["compute_unknown", "toString", null, undefined]) {
			expect(isComputePlanSlug(slug)).toBe(false);
		}
	});

	test("recognizes the Basic slug without inferring its funding source", () => {
		expect(isBasicCompute(COMPUTE_BASIC_SLUG)).toBe(true);
		expect(isBasicCompute(COMPUTE_PERFORMANCE_SLUG)).toBe(false);
	});
});

describe("compute funding", () => {
	test("derives included and paid Basic from the generated funding projection", () => {
		expect(computeFundingMode(COMPUTE_BASIC_SLUG, includedSubscription())).toBe("included_basic");
		expect(computeFundingMode(COMPUTE_BASIC_SLUG, subscription())).toBe("subscription");
		expect(isIncludedBasicSubscription(COMPUTE_BASIC_SLUG, includedSubscription())).toBe(true);
	});

	test("does not resurrect the deleted null subscription projection", () => {
		expect(computeFundingMode(COMPUTE_BASIC_SLUG, null)).toBe("unknown");
		expect(computeFundingSource(COMPUTE_BASIC_SLUG, null)).toBe("unknown");
		expect(isIncludedBasicSubscription(COMPUTE_BASIC_SLUG, null)).toBe(false);
	});

	test("does not infer included funding for Performance without subscription state", () => {
		expect(computeFundingMode(COMPUTE_PERFORMANCE_SLUG, subscription())).toBe("subscription");
		expect(computeFundingMode(COMPUTE_PERFORMANCE_SLUG, null)).toBe("unknown");
	});

	test("distinguishes Stripe and Wallet subscription funding", () => {
		expect(computeFundingSource(COMPUTE_BASIC_SLUG, includedSubscription())).toBe("included_basic");
		expect(computeFundingSource(COMPUTE_BASIC_SLUG, subscription())).toBe("stripe");
		expect(
			computeFundingSource(COMPUTE_BASIC_SLUG, { ...subscription(), funding_source: "wallet" }),
		).toBe("wallet");
		expect(
			computeFundingSource(COMPUTE_BASIC_SLUG, { ...subscription(), funding_source: "store" }),
		).toBe("store");
	});

	test("reads additive wallet subscription metadata only when valid", () => {
		const withMetadata = {
			...subscription(),
			subscription_id: 42,
			pending_plan_slug: COMPUTE_BASIC_SLUG,
		};
		expect(computeSubscriptionId(withMetadata)).toBe(42);
		expect(pendingComputePlanSlug(withMetadata)).toBe(COMPUTE_BASIC_SLUG);
		expect(computeSubscriptionId(subscription())).toBeNull();
	});

	test("sees a pending change to Power, and none to a slug nobody knows", () => {
		expect(pendingComputePlanSlug({ pending_plan_slug: COMPUTE_POWER_SLUG })).toBe(
			COMPUTE_POWER_SLUG,
		);
		expect(pendingComputePlanSlug({ pending_plan_slug: "compute_unknown" })).toBeNull();
	});
});

describe("compute subscription cancellation copy", () => {
	test("describes trial, paid, and deleted deployment cancellation outcomes", () => {
		expect(
			computeSubscriptionCancellationCopy({
				isTrial: true,
				periodEndLabel: "Sep 12, 2026",
				hasRetainedDeployment: true,
			}),
		).toEqual({
			description: "The trial ends immediately and the agent stops. Your saved data is kept.",
			confirmLabel: "End trial now",
			dismissLabel: "Keep trial",
		});
		expect(
			computeSubscriptionCancellationCopy({
				isTrial: false,
				periodEndLabel: "Sep 12, 2026",
				hasRetainedDeployment: true,
			}),
		).toEqual({
			description:
				"The subscription will stop renewing and remain active through Sep 12, 2026. The agent stops when the period ends. Your saved data is kept.",
			confirmLabel: "Cancel at period end",
			dismissLabel: "Keep subscription",
		});
		expect(
			computeSubscriptionCancellationSuccessCopy({
				isTrial: true,
				cancelAtPeriodEnd: false,
				periodEndLabel: null,
				hasRetainedDeployment: true,
			}),
		).toBe("The trial has ended. The agent will stop. Your saved data is kept.");
		expect(
			computeSubscriptionCancellationSuccessCopy({
				isTrial: false,
				cancelAtPeriodEnd: true,
				periodEndLabel: "Sep 12, 2026",
				hasRetainedDeployment: true,
			}),
		).toBe(
			"The subscription remains active through Sep 12, 2026. The agent will then stop. Your saved data is kept.",
		);
		expect(
			computeSubscriptionCancellationSuccessCopy({
				isTrial: false,
				cancelAtPeriodEnd: false,
				periodEndLabel: null,
				hasRetainedDeployment: true,
			}),
		).toBe("The subscription has ended. The agent will stop. Your saved data is kept.");
		expect(
			computeSubscriptionCancellationCopy({
				isTrial: false,
				periodEndLabel: null,
				hasRetainedDeployment: false,
			}),
		).toEqual({
			description:
				"The subscription will stop renewing at the end of the current billing period. This cannot restore a deleted agent.",
			confirmLabel: "Cancel at period end",
			dismissLabel: "Keep subscription",
		});
		expect(
			computeSubscriptionCancellationCopy({
				isTrial: true,
				periodEndLabel: "Sep 12, 2026",
				hasRetainedDeployment: false,
			}),
		).toEqual({
			description: "The trial ends immediately. This cannot restore a deleted agent.",
			confirmLabel: "End trial now",
			dismissLabel: "Keep trial",
		});
	});
});

describe("selectOfferForTerm", () => {
	test("returns the requested offer and canonical term for a valid term", () => {
		const annual = offer(12, 19_000);
		const selected = selectOfferForTerm(
			plan({
				slug: COMPUTE_PERFORMANCE_SLUG,
				price_cents: 1900,
				offers: [offer(1, 1900), annual],
			}),
			12,
		);

		expect(selected.offer).toBe(annual);
		expect(selected.billingTermMonths).toBe(12);
	});

	test("falls back to the first offer and returns its canonical term for a missing term", () => {
		const monthly = offer(1, 1900);
		const selected = selectOfferForTerm(
			plan({
				slug: COMPUTE_PERFORMANCE_SLUG,
				price_cents: 1900,
				offers: [monthly, offer(12, 19_000)],
			}),
			3,
		);

		expect(selected.offer).toBe(monthly);
		expect(selected.billingTermMonths).toBe(1);
	});

	test("uses a synthetic monthly offer when the plan has empty offers", () => {
		const selected = selectOfferForTerm(
			plan({
				slug: COMPUTE_PERFORMANCE_SLUG,
				price_cents: 1900,
				offers: [],
			}),
			12,
		);

		expect(selected).toEqual({
			offer: {
				billing_term_months: 1,
				price_cents: 1900,
				effective_monthly_price_cents: 1900,
				discount_percent: 0,
			},
			billingTermMonths: 1,
		});
	});
});

describe("selectExplicitOfferForTerm", () => {
	test("selects only offers advertised by the plans API", () => {
		const annual = offer(12, 8_640);
		const selected = selectExplicitOfferForTerm(
			plan({
				slug: COMPUTE_BASIC_SLUG,
				price_cents: 900,
				offers: [offer(1, 900), annual],
			}),
			12,
		);

		expect(selected).toEqual({ offer: annual, billingTermMonths: 12 });
	});

	test("returns null instead of synthesizing a purchasable offer", () => {
		expect(
			selectExplicitOfferForTerm(
				plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900, offers: [] }),
				1,
			),
		).toBeNull();
	});
});

describe("commonExplicitBillingOffers", () => {
	test("keeps only terms explicitly offered by both compute plans", () => {
		const monthly = offer(1, 1_234);
		const annual = offer(12, 12_345);
		const shared = commonExplicitBillingOffers([
			plan({
				slug: COMPUTE_BASIC_SLUG,
				price_cents: 1_234,
				offers: [annual, monthly],
			}),
			plan({
				slug: COMPUTE_PERFORMANCE_SLUG,
				price_cents: 5_678,
				offers: [offer(1, 5_678)],
			}),
		]);

		expect(shared).toEqual([monthly]);
	});

	test("returns no shared term for disjoint non-empty explicit offer sets", () => {
		expect(
			commonExplicitBillingOffers([
				plan({
					slug: COMPUTE_BASIC_SLUG,
					price_cents: 1_234,
					offers: [offer(1, 1_234)],
				}),
				plan({
					slug: COMPUTE_PERFORMANCE_SLUG,
					price_cents: 5_678,
					offers: [offer(12, 54_324)],
				}),
			]),
		).toEqual([]);
	});
});

describe("account subscription history", () => {
	test("uses finalized recovery for history regardless of the coarse list status", () => {
		const ended = {
			status: "canceled" as const,
			recovery_action: "start_new" as const,
			cancel_at_period_end: false,
			current_period_end: "2099-08-12T12:00:00Z",
		};

		expect(isHistoricalAccountSubscription(ended)).toBe(true);
		expect(isHistoricalAccountSubscription({ ...ended, recovery_action: null })).toBe(false);
		expect(
			isHistoricalAccountSubscription({
				...ended,
				actions: { cancel: null, resume: false, command_state: "pending" },
			}),
		).toBe(false);
	});
});

describe("compute subscription lifecycle presentation", () => {
	test("keeps a trial scheduled to cancel distinct from an ended trial", () => {
		const trial = {
			...subscription(),
			status: "trialing",
			cancel_at_period_end: true,
			current_period_end: "2026-09-12T00:00:00Z",
		};

		expect(computeSubscriptionLifecycle(trial)).toEqual({
			badgeLabel: "Canceling",
			badgeTone: "warning",
			dateAt: trial.current_period_end,
			dateVerb: "Ends",
			renews: false,
		});
		expect(isComputeSubscriptionRenewing(trial)).toBe(false);
	});

	test("only renewing states present as renewing", () => {
		for (const status of ["active", "trialing", "past_due"]) {
			expect(isComputeSubscriptionRenewing({ ...subscription(), status }), status).toBe(true);
		}
		for (const status of ["unpaid", "paused", "incomplete", "canceled", "expired"]) {
			expect(isComputeSubscriptionRenewing({ ...subscription(), status }), status).toBe(false);
		}
		expect(isComputeSubscriptionRenewing({ ...subscription(), cancel_at_period_end: true })).toBe(
			false,
		);
	});

	test("labels terminal and non-entitled states honestly", () => {
		expect(
			computeSubscriptionLifecycle({
				...subscription(),
				status: "canceling",
				cancel_at: "2026-07-15T00:00:00Z",
			}),
		).toMatchObject({
			badgeLabel: "Canceling",
			badgeTone: "warning",
			dateAt: "2026-07-15T00:00:00Z",
			dateVerb: "Ends",
			renews: false,
		});
		expect(computeSubscriptionLifecycle({ ...subscription(), status: "paused" })).toMatchObject({
			badgeLabel: "Paused",
			renews: false,
		});
		expect(
			computeSubscriptionLifecycle({
				...subscription(),
				status: "past_due",
			}),
		).toMatchObject({
			badgeLabel: "Past due",
			dateAt: null,
			dateVerb: null,
			renews: true,
		});
		expect(computeSubscriptionLifecycle({ ...subscription(), status: "incomplete" })).toMatchObject(
			{ badgeLabel: "Setup incomplete", renews: false },
		);
		expect(computeSubscriptionLifecycle({ ...subscription(), status: "canceled" })).toMatchObject({
			badgeLabel: "Ended",
			dateAt: null,
			dateVerb: null,
			renews: false,
		});
		expect(computeSubscriptionLifecycle({ ...subscription(), status: "expired" })).toMatchObject({
			badgeLabel: "Expired",
			renews: false,
		});
		expect(
			computeSubscriptionLifecycle({ ...subscription(), status: "future_internal_status" }),
		).toMatchObject({ badgeLabel: "Status unavailable", renews: false });
	});

	test("describes the server-projected schedule without local renewal state", () => {
		const schedule = (current: string, at: string | null) =>
			pendingPlanScheduleCopy("compute_basic", current, at, "Jul 1, 2026");
		expect(schedule("compute_performance", "2026-07-01T00:00:00Z")).toBe(
			"Starter scheduled for Jul 1, 2026.",
		);
		expect(schedule("compute_performance", null)).toBe(
			"Starter scheduled for the next billing date.",
		);
		// The same plan on another term: billing marks it with the plan the owner already has.
		expect(schedule("compute_basic", "2026-07-01T00:00:00Z")).toBe(
			"New billing term starts on Jul 1, 2026.",
		);
		expect(schedule("compute_basic", null)).toBe(
			"New billing term starts on the next billing date.",
		);
	});
});

test("subscription lists poll pending commands and payments until they settle", () => {
	type Item = NonNullable<
		Parameters<typeof computeSubscriptionsRecoveryRefetchInterval>[0]
	>[number];
	const settled: Item = { actions: null, recovery_blocked_reason: null };
	for (const [items, expected] of [
		[undefined, false],
		[null, false],
		[[], false],
		[[settled], false],
		[[{ actions: { cancel: null, resume: false, command_state: "pending" } }], 30_000],
		[[{ actions: { cancel: null, resume: false, command_state: "reconciling" } }], 30_000],
		[[settled, { recovery_blocked_reason: "payment_pending" }], 30_000],
		[[{ recovery_blocked_reason: "paused" }], false],
	] satisfies [readonly Item[] | null | undefined, number | false][]) {
		expect(computeSubscriptionsRecoveryRefetchInterval(items)).toBe(expected);
	}
});

describe("the plan of a new subscription", () => {
	const all = new Set(["compute_basic", "compute_performance", "compute_power"] as const);
	const without = (slug: string) => new Set([...all].filter((sold) => sold !== slug));

	test("a sold prior tier is kept, Power too", () => {
		for (const slug of all) expect(resolveSubscriptionCreatePlanSlug(slug, all)).toBe(slug);
	});

	test("a prior tier that is not sold gives Builder, else the first sold tier in table order", () => {
		expect(resolveSubscriptionCreatePlanSlug("compute_power", without("compute_power"))).toBe(
			"compute_performance",
		);
		expect(resolveSubscriptionCreatePlanSlug("compute_basic", without("compute_basic"))).toBe(
			"compute_performance",
		);
		expect(
			resolveSubscriptionCreatePlanSlug("compute_performance", without("compute_performance")),
		).toBe("compute_basic");
		expect(
			resolveSubscriptionCreatePlanSlug("compute_power", new Set(["compute_basic"] as const)),
		).toBe("compute_basic");
	});

	test("an unknown prior gives Builder, else the first sold tier in table order", () => {
		for (const prior of ["compute_unknown", null, undefined]) {
			expect(resolveSubscriptionCreatePlanSlug(prior, all)).toBe("compute_performance");
			expect(
				resolveSubscriptionCreatePlanSlug(
					prior,
					new Set(["compute_power", "compute_basic"] as const),
				),
			).toBe("compute_basic");
		}
	});

	test("with nothing sold it is the prior tier, else Builder", () => {
		expect(resolveSubscriptionCreatePlanSlug("compute_power", new Set())).toBe("compute_power");
		expect(resolveSubscriptionCreatePlanSlug("compute_unknown", new Set())).toBe(
			"compute_performance",
		);
	});
});

test("a chosen tier the catalog stopped selling is named, never replaced", () => {
	const sold = [
		plan({ slug: COMPUTE_BASIC_SLUG, price_cents: 900 }),
		plan({ slug: COMPUTE_PERFORMANCE_SLUG, price_cents: 1900 }),
	];
	expect(withdrawnTier(sold, COMPUTE_POWER_SLUG)).toBe(COMPUTE_POWER_SLUG);
	expect(withdrawnTier(sold, COMPUTE_BASIC_SLUG)).toBeNull();
	// Nothing chosen yet, or a catalog that has not answered.
	expect(withdrawnTier(sold, null)).toBeNull();
	expect(withdrawnTier(undefined, COMPUTE_POWER_SLUG)).toBeNull();
	expect(deployFormCopy.tierWithdrawn("Power")).toBe(
		"Power is no longer available. Choose another plan.",
	);
});
