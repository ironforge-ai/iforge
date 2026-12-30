"use client";

import { planComparisonClasses } from "@iforge/shared/ui";
import {
	BILLING_ERROR_TITLES,
	billingCopy,
	COMPUTE_TIER_SLUGS,
	COMPUTE_TIERS,
	computePlanComparisonView,
	noComputePlansCopy,
	planCapacityLabel,
	tierSubscriptionLabel,
} from "@iforge/shared/view";
import { Check } from "lucide-react";
import { ApiErrorPanel } from "@/components/api-error-panel";
import { EmptyState } from "@/components/empty-state";
import { SettingsSection } from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { COMPUTE_TIER_ICONS } from "@/hosted/billing/components/compute-tier-icons";
import { TermSwitcher } from "@/hosted/billing/components/term-switcher";
import type { BillingOffer, ComputePlanSlug } from "@/hosted/billing/contracts";
import {
	type ComputePricePresentation,
	cardTrialPricePresentation,
} from "@/hosted/billing/deploy/deploy-price-presentation";
import { billingErrorNormalizer } from "@/hosted/billing/errors";
import { usePlans } from "@/hosted/billing/hooks";
import { planChooseLabel } from "@/hosted/billing/subscription/plan-checkout.logic";
import { shouldBlockQueryError } from "@/lib/query-state";

/** The one card with emphasis. */
const FEATURED_TIER: ComputePlanSlug = "compute_performance";

function FeatureRow({ children }: { children: React.ReactNode }) {
	return (
		<li className={planComparisonClasses.feature}>
			<Check className={planComparisonClasses.featureIcon} aria-hidden />
			<span>{children}</span>
		</li>
	);
}

function PlanPrice({
	offer,
	presentation,
}: {
	offer: BillingOffer;
	presentation: ComputePricePresentation;
}) {
	const trial = cardTrialPricePresentation(presentation.primary, offer.card_trial_period_days);
	return (
		<>
			<p className={planComparisonClasses.price}>{presentation.primary}</p>
			<p className={planComparisonClasses.unit}>{trial?.label ?? presentation.secondary}</p>
			{trial && offer.billing_term_months > 1 ? (
				<p className={planComparisonClasses.unit}>{presentation.secondary}</p>
			) : null}
		</>
	);
}

/**
 * One card for each compute tier the catalog sells. Managed AI is wallet-funded
 * usage, so it belongs in Wallet and Usage instead of another, semantically
 * mismatched pricing card.
 *
 * iforge (06.3 L6): with `onChoosePlan` each card gains a full-width
 * "Choose {plan}" CTA that opens the plan-only checkout for that card's plan and
 * the selected term. `locked` emphasizes it (default variant) and
 * `choosePlanDisabled` holds it while an unlock is confirming. Without
 * `onChoosePlan` the render is upstream's.
 */
export function PlanComparison({
	term,
	onTermChange,
	onChoosePlan,
	locked = false,
	choosePlanDisabled = false,
}: {
	term: number;
	onTermChange: (term: number) => void;
	onChoosePlan?: (planSlug: ComputePlanSlug, billingTermMonths: number) => void;
	locked?: boolean;
	choosePlanDisabled?: boolean;
}) {
	const plansQuery = usePlans();

	if (plansQuery.isLoading) {
		return (
			<SettingsSection
				headingLevel={3}
				title={billingCopy.plans}
				description={billingCopy.plansDescription}
			>
				<div className={planComparisonClasses.grid}>
					{COMPUTE_TIER_SLUGS.map((slug) => (
						<Skeleton key={slug} className={planComparisonClasses.skeletonCard} />
					))}
				</div>
			</SettingsSection>
		);
	}

	if (shouldBlockQueryError(plansQuery.error, plansQuery.data)) {
		return (
			<SettingsSection
				headingLevel={3}
				title={billingCopy.plans}
				description={billingCopy.plansDescription}
			>
				<ApiErrorPanel
					normalizer={billingErrorNormalizer}
					error={plansQuery.error}
					onRetry={() => void plansQuery.refetch()}
					title={BILLING_ERROR_TITLES.loadPlans}
				/>
			</SettingsSection>
		);
	}

	const { tiers, commonOffers, selectedTerm, sharedPricingUnavailable } = computePlanComparisonView(
		plansQuery.data ?? [],
		term,
	);
	// The catalog answered and sells no tier: said as such, not as a failed load.
	const catalogEmpty = plansQuery.data !== undefined && tiers.length === 0;

	return (
		<SettingsSection
			data-hosted="true"
			headingLevel={3}
			title={billingCopy.plans}
			actions={
				commonOffers.length > 1 && selectedTerm !== null ? (
					<div className={planComparisonClasses.skeletonTitle}>
						<TermSwitcher
							offers={commonOffers}
							value={selectedTerm}
							onChange={onTermChange}
							showDiscount={false}
							ariaLabel={billingCopy.plansTermLabel}
						/>
					</div>
				) : null
			}
			description={
				sharedPricingUnavailable
					? billingCopy.sharedPricingUnavailable
					: billingCopy.plansDescription
			}
		>
			{catalogEmpty ? (
				<EmptyState
					variant="inset"
					title={noComputePlansCopy.title}
					description={noComputePlansCopy.description}
					action={
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={plansQuery.isFetching}
							onClick={() => void plansQuery.refetch()}
						>
							{noComputePlansCopy.reload}
						</Button>
					}
				/>
			) : (
				<div className={planComparisonClasses.grid}>
					{tiers.map(({ slug, plan, offer, price }) => {
						const TierIcon = COMPUTE_TIER_ICONS[slug];
						const featured = slug === FEATURED_TIER;
						return (
							<Card
								key={slug}
								size="sm"
								data-testid={`plan-card-${slug}`}
								className={featured ? planComparisonClasses.featuredCard : undefined}
							>
								<CardHeader className={planComparisonClasses.header}>
									<CardTitle className={planComparisonClasses.title}>
										<TierIcon
											className={
												featured ? planComparisonClasses.featuredIcon : planComparisonClasses.icon
											}
											aria-hidden
										/>{" "}
										{COMPUTE_TIERS[slug].label}
									</CardTitle>
									<CardDescription>{COMPUTE_TIERS[slug].description}</CardDescription>
									<div className={planComparisonClasses.priceBlock}>
										<p className={planComparisonClasses.description}>
											{tierSubscriptionLabel(slug)}
										</p>
										{price && offer ? (
											<PlanPrice offer={offer} presentation={price} />
										) : (
											<p className={planComparisonClasses.subheading}>
												{billingCopy.pricingUnavailable}
											</p>
										)}
									</div>
								</CardHeader>
								<CardContent className={planComparisonClasses.stretch}>
									<ul className={planComparisonClasses.features}>
										<FeatureRow>{planCapacityLabel(plan)}</FeatureRow>
										<FeatureRow>{billingCopy.chooseRuntime}</FeatureRow>
										<FeatureRow>{billingCopy.byok}</FeatureRow>
									</ul>
								</CardContent>
								{/* iforge (06.3 L6): Choose {tier} */}
								{onChoosePlan ? (
									<CardFooter>
										<Button
											className="w-full"
											variant={locked ? "default" : "outline"}
											disabled={!offer || choosePlanDisabled}
											onClick={() => {
												if (offer) onChoosePlan(slug, offer.billing_term_months);
											}}
										>
											{planChooseLabel(slug)}
										</Button>
									</CardFooter>
								) : null}
							</Card>
						);
					})}
				</div>
			)}
		</SettingsSection>
	);
}
