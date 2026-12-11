"use client";

import { planComparisonClasses } from "@iforge/shared/ui";
import {
	BILLING_ERROR_TITLES,
	billingCopy,
	computePlanComparisonView,
	planCapacityLabel,
} from "@iforge/shared/view";
import { Check, Cpu, Zap } from "lucide-react";
import { ApiErrorPanel } from "@/components/api-error-panel";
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
 * Basic and Performance are the two comparable compute plans. Managed AI is
 * wallet-funded usage, so it belongs in Wallet and Usage instead of a third,
 * semantically mismatched pricing card.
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
					<Skeleton className={planComparisonClasses.skeletonCard} />
					<Skeleton className={planComparisonClasses.skeletonCard} />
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

	const {
		basic,
		performance,
		commonOffers,
		selectedTerm,
		basicOffer,
		performanceOffer,
		basicPrice,
		performancePrice,
		sharedPricingUnavailable,
	} = computePlanComparisonView(plansQuery.data ?? [], term);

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
			<div>
				<div className={planComparisonClasses.grid}>
					{/* Basic */}
					<Card size="sm">
						<CardHeader className={planComparisonClasses.header}>
							<CardTitle className={planComparisonClasses.title}>
								<Cpu className={planComparisonClasses.icon} aria-hidden /> {billingCopy.basic}
							</CardTitle>
							<CardDescription>{billingCopy.basicDescription}</CardDescription>
							<div className={planComparisonClasses.priceBlock}>
								<p className={planComparisonClasses.description}>{billingCopy.basicSubscription}</p>
								{basicPrice && basicOffer ? (
									<PlanPrice offer={basicOffer} presentation={basicPrice} />
								) : (
									<p className={planComparisonClasses.subheading}>
										{billingCopy.pricingUnavailable}
									</p>
								)}
							</div>
						</CardHeader>
						<CardContent className={planComparisonClasses.stretch}>
							<ul className={planComparisonClasses.features}>
								{basic ? <FeatureRow>{planCapacityLabel(basic)}</FeatureRow> : null}
								<FeatureRow>{billingCopy.confidentialCompute}</FeatureRow>
								<FeatureRow>{billingCopy.byok}</FeatureRow>
							</ul>
						</CardContent>
						{/* iforge (06.3 L6): Choose Basic */}
						{onChoosePlan ? (
							<CardFooter>
								<Button
									className="w-full"
									variant={locked ? "default" : "outline"}
									disabled={!basicOffer || choosePlanDisabled}
									onClick={() => {
										if (basicOffer) onChoosePlan("compute_basic", basicOffer.billing_term_months);
									}}
								>
									{planChooseLabel("compute_basic")}
								</Button>
							</CardFooter>
						) : null}
					</Card>

					{/* Performance */}
					<Card size="sm" className={planComparisonClasses.featuredCard}>
						<CardHeader className={planComparisonClasses.header}>
							<CardTitle className={planComparisonClasses.title}>
								<Zap className={planComparisonClasses.featuredIcon} aria-hidden />{" "}
								{billingCopy.performance}
							</CardTitle>
							<CardDescription>{billingCopy.performanceDescription}</CardDescription>
							<div className={planComparisonClasses.priceBlock}>
								<p className={planComparisonClasses.description}>
									{billingCopy.performanceSubscription}
								</p>
								{performancePrice && performanceOffer ? (
									<PlanPrice offer={performanceOffer} presentation={performancePrice} />
								) : (
									<p className={planComparisonClasses.subheading}>
										{billingCopy.pricingUnavailable}
									</p>
								)}
							</div>
						</CardHeader>
						<CardContent className={planComparisonClasses.stretch}>
							<ul className={planComparisonClasses.features}>
								{performance ? <FeatureRow>{planCapacityLabel(performance)}</FeatureRow> : null}
								<FeatureRow>{billingCopy.confidentialCompute}</FeatureRow>
								<FeatureRow>{billingCopy.byok}</FeatureRow>
							</ul>
						</CardContent>
						{/* iforge (06.3 L6): Choose Performance */}
						{onChoosePlan ? (
							<CardFooter>
								<Button
									className="w-full"
									variant={locked ? "default" : "outline"}
									disabled={!performanceOffer || choosePlanDisabled}
									onClick={() => {
										if (performanceOffer) {
											onChoosePlan("compute_performance", performanceOffer.billing_term_months);
										}
									}}
								>
									{planChooseLabel("compute_performance")}
								</Button>
							</CardFooter>
						) : null}
					</Card>
				</div>
			</div>
		</SettingsSection>
	);
}
