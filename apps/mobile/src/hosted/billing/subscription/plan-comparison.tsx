import type { DeployComponents } from "@iforge/shared/api";
import { planComparisonClasses as styles } from "@iforge/shared/ui";
import {
	billingTermLabel,
	COMPUTE_PERFORMANCE_SLUG,
	COMPUTE_TIERS,
	cardTrialPricePresentation,
	computePlanComparisonView,
	planCapacityLabel,
	tierSubscriptionLabel,
} from "@iforge/shared/view";
import Check from "lucide-react-native/icons/check";
import { useState } from "react";
import { SettingsSection } from "@/components/settings/settings-panel-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { AppView } from "@/components/ui/view";
import { WebText, WebView, webView } from "@/components/ui/web-layout";
import { COMPUTE_TIER_ICONS } from "@/hosted/billing/compute-tier-icons";
import { ComputeCatalogGate } from "@/hosted/billing/deploy/compute-catalog-gate";
import { useI18n } from "@/lib/i18n";
import { NativeSegments } from "@/platform/navigation/segmented-control";
import { useStoreSurfaces } from "@/platform/store/store-provider";

type Plan = DeployComponents["schemas"]["V2PlanResponse"];

/** The one card with emphasis, as on the web. */
const FEATURED_TIER = COMPUTE_PERFORMANCE_SLUG;

/** One card for each compute tier the catalog sells. */
export function PlanComparison({
	plans,
	reloading,
	onReload,
}: {
	plans: Plan[];
	reloading: boolean;
	onReload: () => void;
}) {
	const t = useI18n();
	const [term, setTerm] = useState(1);
	const { cardBilling } = useStoreSurfaces();
	const {
		tiers,
		commonOffers: common,
		selectedTerm: selected,
		sharedPricingUnavailable,
	} = computePlanComparisonView(plans, term);

	return (
		<SettingsSection
			title={t("billingParity.plans")}
			description={t(
				sharedPricingUnavailable
					? "billingParity.sharedPricingUnavailable"
					: "billingParity.plansDescription",
			)}
			actions={
				common.length > 1 ? (
					// The actions row sizes to content; the native control needs the full width.
					<AppView className="w-full">
						<NativeSegments
							value={String(selected)}
							options={common.map((offer) => ({
								value: String(offer.billing_term_months),
								label: billingTermLabel(offer.billing_term_months),
							}))}
							onChange={(value) => {
								const offer = common.find((item) => String(item.billing_term_months) === value);
								if (offer) setTerm(offer.billing_term_months);
							}}
						/>
					</AppView>
				) : null
			}
		>
			<ComputeCatalogGate plans={plans} reloading={reloading} onReload={onReload}>
				<WebView recipe={styles.grid}>
					{tiers.map(({ slug, plan, offer, price }) => {
						const featured = slug === FEATURED_TIER;
						// Card trials have no store purchase equivalent.
						const trial =
							price && offer && cardBilling
								? cardTrialPricePresentation(price.primary, offer.card_trial_period_days)
								: null;
						return (
							<Card
								key={slug}
								size="sm"
								className={featured ? webView(styles.featuredCard) : undefined}
							>
								<CardHeader className={webView(styles.header)}>
									<WebView recipe={styles.title} className="flex-row">
										<Icon
											as={COMPUTE_TIER_ICONS[slug]}
											className={featured ? styles.featuredIcon : styles.icon}
										/>
										<CardTitle>{COMPUTE_TIERS[slug].label}</CardTitle>
									</WebView>
									<CardDescription>{COMPUTE_TIERS[slug].description}</CardDescription>
									<WebView recipe={styles.priceBlock}>
										<WebText recipe={styles.description}>{tierSubscriptionLabel(slug)}</WebText>
										<WebText recipe={price ? styles.price : styles.subheading}>
											{price?.primary ?? t("billingParity.pricingUnavailable")}
										</WebText>
										{price ? (
											<>
												<WebText recipe={styles.unit}>{trial?.label ?? price.secondary}</WebText>
												{trial && offer && offer.billing_term_months > 1 ? (
													<WebText recipe={styles.unit}>{price.secondary}</WebText>
												) : null}
											</>
										) : null}
									</WebView>
								</CardHeader>
								<CardContent>
									<WebView recipe={styles.features}>
										<WebView recipe={styles.feature} className="flex-row">
											<Icon as={Check} className={styles.featureIcon} />
											<WebText recipe={styles.feature}>{planCapacityLabel(plan)}</WebText>
										</WebView>
										{(["billingParity.chooseRuntime", "billingParity.byok"] as const).map(
											(copy) => (
												<WebView key={copy} recipe={styles.feature} className="flex-row">
													<Icon as={Check} className={styles.featureIcon} />
													<WebText recipe={styles.feature} className="flex-1">
														{t(copy)}
													</WebText>
												</WebView>
											),
										)}
									</WebView>
								</CardContent>
							</Card>
						);
					})}
				</WebView>
			</ComputeCatalogGate>
		</SettingsSection>
	);
}
