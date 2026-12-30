"use client";

import { validateHostedDeployPersona } from "@iforge/shared/api";
import { deployWizardClasses } from "@iforge/shared/ui";
import {
	agentSurfaceCopy,
	billingCopy,
	COMPUTE_TIERS,
	computeTierLabel,
	DEPLOY_CHANNEL_COPY,
	deployComputeResourceLabels,
	deployConfigurationSummary,
	deployFormCopy,
	INCLUDED_PLAN_UPGRADE_SLUG,
	noComputePlansCopy,
	offeredTiers,
	resolveDeployChannel,
	resolvePlan,
	tierOffers,
	withdrawnTier,
} from "@iforge/shared/view";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
	CreditCard,
	Package,
	RefreshCw,
	Rocket,
	Settings2,
	TriangleAlert,
	WalletCards,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { type ApiErrorNormalizer, ApiErrorPanel } from "@/components/api-error-panel";
import { EmptyState } from "@/components/empty-state";
import {
	ENTITY_CHOICE_GRID_CLASS,
	EntityAddCard,
	EntityChoiceCard,
} from "@/components/entity-card";
import { EntityIcon } from "@/components/entity-icon";
import { IconChip } from "@/components/icon-chip";
import { PageHeader } from "@/components/page-header";
import { CENTERED_PAGE_WIDTH_CLASS } from "@/components/page-width";
import { SettingsSection } from "@/components/settings-section";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { UnsavedNavigationGuard } from "@/components/unsaved-navigation-guard";
import { useBillingClient } from "@/hosted/billing/billing-client";
import {
	type CheckoutReturnNavigationResult,
	type CheckoutReturnNavigationTarget,
	useCheckoutReturnHandler,
} from "@/hosted/billing/checkout-return";
import { COMPUTE_TIER_ICONS } from "@/hosted/billing/components/compute-tier-icons";
import {
	CHECKOUT_ELEMENTS_UI_MODE,
	type CheckoutOffer,
	checkoutRedirectUrl,
	checkoutSessionClientSecret,
	checkoutUiModeForPublishableKey,
} from "@/hosted/billing/components/stripe-checkout.logic";
import {
	StripeCheckoutDialog,
	type StripeCheckoutSummary,
} from "@/hosted/billing/components/stripe-checkout-dialog";
import { TermSwitcher } from "@/hosted/billing/components/term-switcher";
import type {
	BillingOffer,
	ComputePlanSlug,
	DeployRequest,
	Plan,
} from "@/hosted/billing/contracts";
import {
	navigateToAcceptedDeployment,
	navigateToAcceptedDeploymentRequest,
} from "@/hosted/billing/deploy/accepted-deployment-navigation";
import {
	byokAvailabilityIssue,
	byokKeySource,
	byokSubmitBlockingReason,
	EscrowStopped,
	escrowFailureToast,
	isProviderKeyUsable,
	needsProviderKey,
	newDeployRequestId,
	PROVIDER_KEY_MAX_LENGTH,
	PROVIDER_MODEL_MAX_LENGTH,
	providerKeyEscrowBody,
	savedKeyEscrowBody,
	selectedByokProviderId,
	typedKeyProblem,
	withDeployRequestId,
	withEscrowFirst,
} from "@/hosted/billing/deploy/byok-escrow.logic";
import {
	DEFAULT_DEPLOY_AI_ACCESS_MODE,
	DEFAULT_DEPLOY_PRIMARY_MODEL,
	DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
	DEFAULT_DEPLOY_RUNTIME,
	deployAgentNameAfterRuntimeChange,
	FREE_TIER_OFFERED,
} from "@/hosted/billing/deploy/deploy-defaults";
import {
	type DeployWizardDirtyState,
	deployWizardDraftIsDirty,
} from "@/hosted/billing/deploy/deploy-dirty-state";
import {
	type ComputePricePresentation,
	cardDeployAmountPresentation,
	cardTrialPricePresentation,
	computePricePresentation,
	type DeployAmountPresentation,
	walletDeployAmountPresentation,
} from "@/hosted/billing/deploy/deploy-price-presentation";
import {
	buildHostedDeployRequest,
	DEPLOY_AGENT_NAME_MAX_LENGTH,
	type DeployAiFields,
} from "@/hosted/billing/deploy/deploy-request";
import {
	browserLanguage,
	browserTimezone,
	fallbackTimezones,
	LANGUAGE_OPTIONS,
	LANGUAGE_SELECT_ITEMS,
	mergeTimezoneOptions,
	supportedTimezones,
	TimezoneCombobox,
} from "@/hosted/billing/deploy/language-timezone-controls";
import {
	billingErrorDetail,
	billingErrorNormalizer,
	deploymentRequestTerminalOutcome,
	deploySubmissionErrorPresentation,
	isIdempotencyKeyReusedError,
	isReusableSubscriptionUnavailableError,
	isSubscriptionProviderMismatchError,
	normalizeBillingError,
} from "@/hosted/billing/errors";
import { billingTermLabel, billingTermSuffix, formatCents } from "@/hosted/billing/format";
import {
	refreshCheckoutReturnQueries,
	useIncludedBasicAvailability,
	useManagedModelCatalog,
	usePlans,
	useResolveDeploymentRequest,
	useSubscriptionCreateQuote,
	useTrialOffer,
} from "@/hosted/billing/hooks";
import {
	forgetIdempotencyAttempt,
	forgetIdempotencyAttemptByKey,
	type IdempotencyAttempt,
	idempotencyAttemptFor,
	idempotencyFingerprint,
	newIdempotencyKey,
} from "@/hosted/billing/idempotency";
import { billingKeys } from "@/hosted/billing/query-keys";
import { useSensitiveCreateSubscription } from "@/hosted/billing/sensitive-actions";
import type { CheckoutSessionClientSecret } from "@/hosted/billing/stripe-client-secret";
import { useReusableSubscriptions } from "@/hosted/billing/subscription/reusable-subscriptions-query";
import {
	resolveSubscriptionSource,
	type SubscriptionCreateQuoteView,
	type SubscriptionCreateSelection,
	type SubscriptionSource,
	sameWalletCharge,
	settleDefaultSubscriptionSource,
	supportedBillingTerm,
} from "@/hosted/billing/subscription/subscription-create-adapter";
import { SubscriptionSourcePicker } from "@/hosted/billing/subscription/subscription-source-picker";
import {
	COMPUTE_BASIC_SLUG,
	selectOfferForTerm,
} from "@/hosted/billing/subscription/subscription-utils";
import { useActionLock } from "@/hosted/billing/use-action-lock";
import { useStillOpen } from "@/hosted/billing/use-still-open";
import { TopUpDialog } from "@/hosted/billing/wallet/top-up-dialog";
import { walletDebitShortfallUsd } from "@/hosted/billing/wallet/wallet-debit-summary";
import {
	SUBSCRIPTION_WALLET_FUNDING_ERROR_COPY,
	useWalletTopUpDialog,
} from "@/hosted/billing/wallet/wallet-funding";
import { useWalletSnapshot } from "@/hosted/billing/wallet/wallet-query";
import { offeredHostedRuntimes } from "@/hosted/hosted-build-flags";
import { type HostedRuntime, runtimeBlurb, runtimeDisplayName } from "@/hosted/runtimes";
import { AddProviderDialog } from "@/hosted/v2/ai-providers/add-provider-dialog";
import {
	aiBindingBuildErrorCopy,
	buildAiBindingFields,
} from "@/hosted/v2/ai-providers/ai-provider-binding";
import { useUserAiProviders } from "@/hosted/v2/ai-providers/ai-providers-hooks";
import { AuthBadge, ProviderIcon } from "@/hosted/v2/ai-providers/ai-providers-ui";
import { authCardLabel } from "@/hosted/v2/ai-providers/auth-card-label";
import { ManagedModelPicker } from "@/hosted/v2/ai-providers/managed-model-picker";
import {
	firstModelForProvider,
	MANAGED_AI_CHOICE,
	MANAGED_PROVIDER_ID,
	MANAGED_PROVIDER_LABEL,
	modelDisplayName,
	modelOptionsForProvider,
	providerAvailabilityIssue,
	providerCatalogDescription,
	providerDisplayLabel,
	usableProviders,
} from "@/hosted/v2/ai-providers/model-binding";
import { useAiProviderBindingDraft } from "@/hosted/v2/ai-providers/use-ai-provider-binding-draft";
import { isApiAuthError, normalizeApiError } from "@/lib/api-errors";
import { env } from "@/lib/env";
import { IS_HOSTED } from "@/lib/hosted";
import { shouldBlockQueryError } from "@/lib/query-state";
import { cn } from "@/lib/utils";

type DeployPaymentMethod = "card" | "wallet";
type NativeDeployCheckout = {
	cardlessTrial: boolean;
	clientSecret: CheckoutSessionClientSecret;
	offer: CheckoutOffer;
	requestKey: string;
	summary: StripeCheckoutSummary;
	tierLabel: string;
};
type AcceptedDeploymentRecovery = {
	replace: boolean;
	target: CheckoutReturnNavigationTarget;
};
type PaidDeploySelection = {
	billingTermMonths: number;
	computePlanSlug: ComputePlanSlug;
	offer: BillingOffer;
	plan: Plan;
	tierLabel: string;
};
const DEPLOY_PAGE_CLASS = cn(CENTERED_PAGE_WIDTH_CLASS.page, "flex flex-col gap-6 px-4 lg:px-6");

const aiProviderErrorNormalizer: ApiErrorNormalizer = {
	isAuthError: isApiAuthError,
	normalizeError: (error) => `${normalizeApiError(error)} iforge AI still works.`,
};

function computeCheckoutSummary({
	offer,
	planSlug,
	termMonths,
	trialDays,
}: {
	offer: BillingOffer;
	planSlug: ComputePlanSlug;
	termMonths: number;
	trialDays: number | null;
}): StripeCheckoutSummary {
	const effectiveMonthly = formatCents(offer.effective_monthly_price_cents);
	const tierLabel = COMPUTE_TIERS[planSlug].label;
	const agentLabel = `Cloud Agent on ${tierLabel}`;
	return {
		detail:
			termMonths === 1
				? `Per ${agentLabel}, billed monthly.`
				: `${effectiveMonthly}/mo effective per ${agentLabel}.`,
		planName: `${tierLabel} plan`,
		priceLabel: `${formatCents(offer.price_cents)}${billingTermSuffix(termMonths)}`,
		termLabel: billingTermLabel(termMonths),
		trialDays,
	};
}

function ComputePriceBlock({
	presentation,
	testId,
}: {
	presentation: ComputePricePresentation;
	testId: string;
}) {
	return (
		<div data-testid={testId} className={deployWizardClasses.planPrice}>
			<div className={deployWizardClasses.planPriceHeading}>
				<span className={deployWizardClasses.planPriceValue}>{presentation.primary}</span>
			</div>
			<div className={deployWizardClasses.planPriceMeta}>
				{presentation.secondary}
				{presentation.savings ? (
					<>
						{" "}
						<span className={deployWizardClasses.priceSegment} data-testid={`${testId}-savings`}>
							· {presentation.savings}
						</span>
					</>
				) : null}
			</div>
		</div>
	);
}

function ComputeResources({
	testId,
	vcpu,
	ramGb,
	diskGb,
}: {
	testId: string;
	vcpu: number;
	ramGb: number;
	diskGb: number;
}) {
	const resources = deployComputeResourceLabels(vcpu, ramGb, diskGb);
	return (
		<span className={deployWizardClasses.specs}>
			<span className={deployWizardClasses.priceSegment}>{resources[0]}</span>
			{" · "}
			<span className={deployWizardClasses.priceSegment} data-testid={testId}>
				{resources[1]}
			</span>
			{" · "}
			<span className={deployWizardClasses.priceSegment}>{resources[2]}</span>
		</span>
	);
}

export function DeployWizard() {
	const search = useRouterState({ select: (state) => state.location.searchStr });
	const channel = (false as boolean) ? resolveDeployChannel(search) : null; // iforge (06.1 D-10): partner deploy channels are unreachable
	const [preinstallBundle, setPreinstallBundle] = useState(true);
	const pluginBundle = channel && preinstallBundle ? channel : null;
	const router = useRouter();
	const queryClient = useQueryClient();
	const billingClient = useBillingClient();
	const resolveDeploymentRequest = useResolveDeploymentRequest().mutateAsync;
	const checkoutAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const clearCheckoutAttempt = useCallback((requestKey: string) => {
		forgetIdempotencyAttemptByKey("subscription-checkout", requestKey);
		if (checkoutAttemptRef.current?.key === requestKey) checkoutAttemptRef.current = null;
	}, []);
	const [acceptedDeploymentRecovery, setAcceptedDeploymentRecovery] =
		useState<AcceptedDeploymentRecovery | null>(null);
	const [deploymentCommitted, setDeploymentCommitted] = useState(false);
	const acceptanceNavigatingRef = useRef(false);
	const acceptDeployment = useCallback(
		async (
			target: CheckoutReturnNavigationTarget,
			replace = false,
		): Promise<CheckoutReturnNavigationResult> => {
			setAcceptedDeploymentRecovery(null);
			if (target.kind === "deployment") setDeploymentCommitted(true);
			setSubmitting(true);
			acceptanceNavigatingRef.current = true;
			const navigation = {
				getDeployment: billingClient.getDeployment,
				navigate: (options: { href: string; replace: boolean }) => router.navigate(options),
				queryClient,
				replace,
			};
			try {
				if (target.kind === "deploy_request") {
					await navigateToAcceptedDeploymentRequest({
						...navigation,
						deployRequestId: target.deployRequestId,
						onAccepted: () => {
							setDeploymentCommitted(true);
							clearCheckoutAttempt(target.deployRequestId);
							void queryClient.invalidateQueries({
								queryKey: billingKeys.includedBasicAvailability,
							});
						},
						resolveDeploymentRequest,
					});
				} else {
					await navigateToAcceptedDeployment({
						...navigation,
						deploymentId: target.deploymentId,
					});
				}
				return true;
			} catch (error) {
				acceptanceNavigatingRef.current = false;
				const terminalOutcome = deploymentRequestTerminalOutcome(error);
				if (target.kind === "deploy_request" && terminalOutcome) {
					clearCheckoutAttempt(target.deployRequestId);
					if (terminalOutcome.kind === "open_deployment") {
						const deploymentTarget = {
							kind: "deployment",
							deploymentId: terminalOutcome.deploymentId,
						} as const;
						acceptanceNavigatingRef.current = true;
						try {
							await navigateToAcceptedDeployment({
								...navigation,
								deploymentId: deploymentTarget.deploymentId,
							});
							return true;
						} catch {
							acceptanceNavigatingRef.current = false;
							setAcceptedDeploymentRecovery({ replace, target: deploymentTarget });
						}
					} else {
						toast.error(terminalOutcome.title, {
							description: terminalOutcome.description,
						});
						if (terminalOutcome.kind === "trial_ineligible") {
							try {
								await refreshCheckoutReturnQueries(queryClient);
							} catch {
								toast.error("Couldn’t refresh trial eligibility", {
									description: "Refresh this page before starting another checkout.",
								});
							}
						}
						if (terminalOutcome.kind === "review_agents") {
							acceptanceNavigatingRef.current = true;
							try {
								await router.navigate({ href: "/agents", replace });
								return true;
							} catch {
								acceptanceNavigatingRef.current = false;
							}
						}
						setSubmitting(false);
						return "handled";
					}
				} else {
					setAcceptedDeploymentRecovery({ replace, target });
				}
				setSubmitting(false);
				return false;
			}
		},
		[
			billingClient.getDeployment,
			clearCheckoutAttempt,
			queryClient,
			resolveDeploymentRequest,
			router,
		],
	);
	const navigateCheckoutReturn = useCallback(
		(target: CheckoutReturnNavigationTarget) => acceptDeployment(target, true),
		[acceptDeployment],
	);
	useCheckoutReturnHandler({
		onCancelCopy: "You were not charged. Your agent was not deployed.",
		onNavigate: navigateCheckoutReturn,
	});
	const plans = usePlans();
	const trialOffer = useTrialOffer(pluginBundle);
	// FREE_TIER_OFFERED (deploy-defaults.ts) withdraws the free Basic slot: the
	// included subscription source is never offered, so the availability query
	// never runs and can never block a user selecting the paid tier.
	const includedBasic = useIncludedBasicAvailability({ enabled: FREE_TIER_OFFERED });
	const reusableSubscriptions = useReusableSubscriptions(billingClient);
	const managedModelCatalog = useManagedModelCatalog();
	const aiProviders = useUserAiProviders();
	const blockingReusableSubscriptionsError = shouldBlockQueryError(
		reusableSubscriptions.error,
		reusableSubscriptions.data,
	)
		? reusableSubscriptions.error
		: null;
	const reusableSubscriptionInventory = blockingReusableSubscriptionsError
		? undefined
		: reusableSubscriptions.data;
	const blockingIncludedBasicError =
		FREE_TIER_OFFERED && shouldBlockQueryError(includedBasic.error, includedBasic.data)
			? includedBasic.error
			: null;
	const includedBasicAvailable = !FREE_TIER_OFFERED
		? false
		: blockingIncludedBasicError
			? undefined
			: includedBasic.data
				? includedBasic.data.available_slots > 0
				: undefined;
	const createSubscription = useSensitiveCreateSubscription();
	const runAction = useActionLock();
	const stillOpen = useStillOpen();
	const walletCreateAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const walletSentRef = useRef<{ key: string; quote: SubscriptionCreateQuoteView } | null>(null);
	const directCreateAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const agentNameEditedRef = useRef(false);
	const [runtime, setRuntime] = useState(DEFAULT_DEPLOY_RUNTIME);
	const [agentName, setAgentName] = useState(() => runtimeDisplayName(DEFAULT_DEPLOY_RUNTIME));
	// The tier the owner picked; until then the form shows the first one the catalog sells.
	const [chosenTier, setChosenTier] = useState<ComputePlanSlug | null>(null);
	const [language, setLanguage] = useState("");
	const [timezone, setTimezone] = useState("");
	const [personaDefaults, setPersonaDefaults] = useState({ language: "", timezone: "" });
	const [timezoneOptions, setTimezoneOptions] = useState(fallbackTimezones);
	const [addProviderOpen, setAddProviderOpen] = useState(false);
	const [checkoutSession, setCheckoutSession] = useState<NativeDeployCheckout | null>(null);
	const [term, setTerm] = useState(1);
	const [submitting, setSubmitting] = useState(false);
	const [paymentMethod, setPaymentMethod] = useState<DeployPaymentMethod>("card");
	const [selectedSubscriptionSource, setSelectedSubscriptionSource] =
		useState<SubscriptionSource | null>(null);
	const [settledDefaultSource, setSettledDefaultSource] = useState<SubscriptionSource | null>(null);
	// After a refused assignment only the owner's own click selects a source.
	const [ownerMustChoose, setOwnerMustChoose] = useState(false);
	const walletTopUp = useWalletTopUpDialog(SUBSCRIPTION_WALLET_FUNDING_ERROR_COPY);

	// Keep the first client render on the same deterministic fallback as SSR,
	// then adopt runtime IANA data and best-effort browser defaults after mount.
	useEffect(() => {
		const browserTimezoneValue = browserTimezone();
		const browserLanguageValue = browserLanguage();
		setTimezone((current) => current || browserTimezoneValue);
		setTimezoneOptions(supportedTimezones(browserTimezoneValue ? [browserTimezoneValue] : []));
		setLanguage((current) => current || browserLanguageValue);
		setPersonaDefaults({ language: browserLanguageValue, timezone: browserTimezoneValue });
	}, []);
	const tzOptions = useMemo(() => {
		return mergeTimezoneOptions(timezoneOptions, timezone ? [timezone] : []);
	}, [timezone, timezoneOptions]);

	const tierChoices = offeredTiers(plans.data).flatMap((slug) => {
		const plan = resolvePlan(plans.data, slug);
		if (!plan) return [];
		const offers = tierOffers(plan);
		const selection = offers.length ? selectOfferForTerm(plan, term) : null;
		return [{ slug, plan, offers, selection }];
	});
	const defaultChoice = tierChoices[0];
	const defaultTier = defaultChoice?.slug ?? COMPUTE_BASIC_SLUG;
	// Only an owner who has not chosen gets the first tier sold. A chosen one is never replaced.
	const compute = chosenTier ?? defaultTier;
	const chosenChoice = tierChoices.find((choice) => choice.slug === compute);
	const goneTier = withdrawnTier(plans.data, chosenTier);
	const nextDefaultSource = settleDefaultSubscriptionSource(settledDefaultSource, {
		includedAvailable: includedBasicAvailable,
		reusableSubscriptions: reusableSubscriptions.isFetching
			? undefined
			: reusableSubscriptionInventory,
	});
	if (nextDefaultSource !== settledDefaultSource) setSettledDefaultSource(nextDefaultSource);
	const currentSubscriptionSource = (selected: SubscriptionSource | null) =>
		selected &&
		resolveSubscriptionSource({
			selected,
			includedAvailable: includedBasicAvailable,
			reusableSubscriptions: reusableSubscriptionInventory,
		});
	const defaultSubscriptionSource = currentSubscriptionSource(
		ownerMustChoose ? null : nextDefaultSource,
	);
	const subscriptionSource = selectedSubscriptionSource
		? currentSubscriptionSource(selectedSubscriptionSource)
		: defaultSubscriptionSource;
	const paidSelection: PaidDeploySelection | null =
		subscriptionSource?.mode === "new" && chosenChoice?.selection
			? {
					billingTermMonths: chosenChoice.selection.billingTermMonths,
					computePlanSlug: chosenChoice.slug,
					offer: chosenChoice.selection.offer,
					plan: chosenChoice.plan,
					tierLabel: COMPUTE_TIERS[chosenChoice.slug].label,
				}
			: null;
	const selectedCardTrial = paidSelection
		? cardTrialPricePresentation(
				`${formatCents(paidSelection.offer.price_cents)}${billingTermSuffix(paidSelection.billingTermMonths)}`,
				paidSelection.offer.card_trial_period_days,
			)
		: null;
	// The checkout response confirms whether the trial was applied.
	const cardlessTrial = selectedCardTrial !== null && trialOffer.data?.cardless_trial === true;
	const walletBillingTerm = supportedBillingTerm(paidSelection?.billingTermMonths ?? 1);
	const walletDisabledReason = walletBillingTerm
		? null
		: "Wallet subscriptions support Monthly and Annual billing.";
	const subscriptionCreateSelection: SubscriptionCreateSelection | null =
		paidSelection && walletBillingTerm
			? {
					planSlug: paidSelection.computePlanSlug,
					billingTermMonths: walletBillingTerm,
					fundingSource: paymentMethod === "wallet" ? "wallet" : "stripe",
				}
			: null;
	const selectedReusableSubscription =
		subscriptionSource?.mode === "existing"
			? (reusableSubscriptionInventory?.find(
					(subscription) => subscription.subscription_id === subscriptionSource.subscriptionId,
				) ?? null)
			: null;
	const wallet = useWalletSnapshot({
		enabled: subscriptionSource?.mode === "new" && paymentMethod === "wallet",
	});
	const subscriptionCreateQuote = useSubscriptionCreateQuote(subscriptionCreateSelection, {
		enabled: subscriptionSource?.mode === "new" && paymentMethod === "wallet" && !submitting,
	});
	const lastSuccessfulSubscriptionQuote = subscriptionCreateQuote.data ?? null;
	const visibleSubscriptionQuoteError =
		submitting || lastSuccessfulSubscriptionQuote ? null : subscriptionCreateQuote.error;
	const visibleSubscriptionQuoteFetching = !submitting && subscriptionCreateQuote.isFetching;
	const walletDebit = lastSuccessfulSubscriptionQuote?.walletDebit ?? null;
	const walletShortfallUsd = walletDebitShortfallUsd(walletDebit);
	const walletInsufficient = walletShortfallUsd !== null;
	const walletQuoteState =
		(!wallet.data && wallet.error) || visibleSubscriptionQuoteError
			? "error"
			: walletDebit
				? "ready"
				: "loading";
	const savedProviderList = usableProviders(aiProviders.data ?? []);
	const availabilityContext = { runtime, environmentId: null };
	// A saved provider the escrow cannot take (ChatGPT/OAuth connection, a provider the hosted
	// runtime has no entry for) is unavailable here, so it can never be selected (06.4.3-10).
	const providerIssue = (provider: (typeof savedProviderList)[number]) =>
		providerAvailabilityIssue(provider, availabilityContext) ??
		byokAvailabilityIssue(provider, IS_HOSTED);
	const providerList = usableProviders(savedProviderList, availabilityContext).filter(
		(provider) => byokAvailabilityIssue(provider, IS_HOSTED) === null,
	);
	const managedModels = managedModelCatalog.data?.models ?? [];
	const managedModelCatalogResolved = managedModelCatalog.data !== undefined;
	const plansResolved = plans.data !== undefined;
	const {
		draft: aiBindingDraft,
		managedPrimaryModelReady,
		setPrimaryModel,
		selectCreatedProvider: selectCreatedAiProvider,
		selectProvider: selectAiProviderChoice,
		setBindingMode: setAiAccessMode,
	} = useAiProviderBindingDraft({
		initialDraft: {
			bindingMode: DEFAULT_DEPLOY_AI_ACCESS_MODE,
			primaryProviderChoice: DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
			primaryModel: DEFAULT_DEPLOY_PRIMARY_MODEL,
		},
		managedCatalogReady: managedModelCatalogResolved,
		managedModels,
		operationMode: "create",
		providers: providerList,
	});
	const { bindingMode: aiAccessMode, primaryModel, primaryProviderChoice } = aiBindingDraft;
	// The user's provider key (D-25): held in a ref and an uncontrolled input, never in React
	// Query, the draft, storage, analytics or a URL. Only a "usable" boolean drives rendering.
	const providerKeyRef = useRef("");
	const providerKeyInputRef = useRef<HTMLInputElement | null>(null);
	const refocusProviderKeyRef = useRef(false);
	const [providerKeyUsable, setProviderKeyUsable] = useState(false);
	const [providerKeyProblem, setProviderKeyProblem] = useState<string | null>(null);
	// The same words for the action bar, which cannot wait for the field to be left.
	const [providerKeyReason, setProviderKeyReason] = useState<string | null>(null);
	const keySelection = {
		bindingMode: aiAccessMode,
		primaryProviderChoice,
		providers: providerList,
	};
	const needsKey = needsProviderKey(keySelection, IS_HOSTED);
	// Saved: iforge holds the key and the server reads it. Typed: the user pastes it below.
	const keySource = byokKeySource(keySelection, IS_HOSTED);
	const byokProviderRoutingId = needsKey ? selectedByokProviderId(keySelection) : null;
	const shapeProblem = (key: string) => typedKeyProblem(byokProviderRoutingId ?? "", key);
	useEffect(() => {
		// After a refused or failed escrow the field is cleared: put focus back on it once the
		// wizard leaves its in-flight state (a disabled input cannot take focus).
		if (submitting || !refocusProviderKeyRef.current) return;
		refocusProviderKeyRef.current = false;
		providerKeyInputRef.current?.focus();
	}, [submitting]);
	const clearProviderKey = useCallback(() => {
		providerKeyRef.current = "";
		if (providerKeyInputRef.current) providerKeyInputRef.current.value = "";
		setProviderKeyUsable(false);
		setProviderKeyProblem(null);
		setProviderKeyReason(null);
	}, []);
	useEffect(() => {
		// A typed key belongs to the field and the provider it was typed for: discard it when
		// either changes.
		clearProviderKey();
	}, [keySource, byokProviderRoutingId, clearProviderKey]);
	const managedProviderSelected =
		aiAccessMode === "configured" && primaryProviderChoice === MANAGED_AI_CHOICE;
	const managedModelsNeedRetry =
		managedProviderSelected &&
		managedModels.length === 0 &&
		(Boolean(managedModelCatalog.error) || managedModelCatalogResolved);
	const managedModelsLoading =
		managedProviderSelected && managedModels.length === 0 && !managedModelsNeedRetry;
	const computePlanReady = !!chosenChoice?.selection;
	const trimmedAgentName = agentName.trim();
	const nameLimitReached = agentName.length >= DEPLOY_AGENT_NAME_MAX_LENGTH;
	const showNameCount = agentName.length >= DEPLOY_AGENT_NAME_MAX_LENGTH - 10;
	const personaIssues = validateHostedDeployPersona({
		agentName: trimmedAgentName,
		language,
		timezone,
	});
	const nameError = personaIssues.find((issue) => issue.field === "agentName")?.message ?? null;
	const personaError = personaIssues[0]?.message ?? null;
	const nameDescriptionIds = nameError
		? showNameCount
			? "agent-name-error agent-name-count"
			: "agent-name-error"
		: showNameCount
			? "agent-name-count"
			: undefined;
	const submitBlockingReason = (() => {
		if (submitting) return null;
		if (personaError) return personaError;
		if (!subscriptionSource) {
			if (reusableSubscriptions.isFetching) return "Checking reusable subscriptions.";
			if (blockingReusableSubscriptionsError) {
				return "Retry loading reusable subscriptions above.";
			}
			return deployFormCopy.chooseSource;
		}
		if (subscriptionSource.mode === "included") {
			if (includedBasicAvailable === undefined) {
				return blockingIncludedBasicError
					? "Retry the included Sandbox availability check above."
					: "Checking included Sandbox availability.";
			}
			if (!includedBasicAvailable) return "Included Sandbox is unavailable.";
		} else {
			if (reusableSubscriptions.isFetching) return "Checking reusable subscriptions.";
			if (blockingReusableSubscriptionsError || reusableSubscriptionInventory === undefined) {
				return "Retry loading reusable subscriptions above.";
			}
			if (subscriptionSource.mode === "existing" && !selectedReusableSubscription) {
				return "Choose an available reusable subscription.";
			}
			if (subscriptionSource.mode === "new") {
				if (!plansResolved) return "Waiting for compute plans.";
				if (!computePlanReady) return deployFormCopy.choosePlan;
			}
		}
		if (!managedPrimaryModelReady) {
			if (managedModelsNeedRetry) return "Retry loading iforge AI models above.";
			if (managedModelsLoading) return "Loading iforge AI models.";
			return "Choose an available primary model.";
		}
		const byokReason = byokSubmitBlockingReason({
			keySource,
			model: primaryModel,
			keyUsable: providerKeyUsable,
			keyProblem: providerKeyReason,
		});
		if (byokReason) return byokReason;
		if (subscriptionSource.mode === "new" && paidSelection && paymentMethod === "wallet") {
			if (!wallet.data) {
				return wallet.error ? deployFormCopy.walletRetry : deployFormCopy.walletLoading;
			}
			if (visibleSubscriptionQuoteError) return deployFormCopy.walletQuoteRetry;
			if (visibleSubscriptionQuoteFetching && !walletDebit)
				return deployFormCopy.walletQuoteRefreshing;
			if (!walletDebit) return deployFormCopy.walletQuoteWaiting;
			if (walletInsufficient) return deployFormCopy.walletTopUpRequired;
		}
		return null;
	})();
	const canSubmit =
		!submitting && acceptedDeploymentRecovery === null && submitBlockingReason === null;

	function selectCreatedProvider(providerId: string) {
		selectCreatedAiProvider(providerId);
	}

	function selectRuntime(nextRuntime: HostedRuntime) {
		if (!offeredHostedRuntimes().includes(nextRuntime)) return;
		setRuntime(nextRuntime);
		setAgentName((currentName) =>
			deployAgentNameAfterRuntimeChange({
				currentName,
				hasBeenEdited: agentNameEditedRef.current,
				runtime: nextRuntime,
			}),
		);
	}

	const chosenTermMonths = chosenChoice?.selection?.billingTermMonths;
	useEffect(() => {
		if (chosenTermMonths === undefined || term === chosenTermMonths) return;
		setTerm(chosenTermMonths);
	}, [chosenTermMonths, term]);

	useEffect(() => {
		if (subscriptionSource?.mode === "new" && paymentMethod === "wallet" && walletDisabledReason) {
			setPaymentMethod("card");
		}
	}, [paymentMethod, subscriptionSource?.mode, walletDisabledReason]);

	// Setting up a purchase is choosing one: a refetch must not move the owner off it.
	function choosePurchase() {
		setSelectedSubscriptionSource({ mode: "new" });
	}

	function setComputeTier(next: ComputePlanSlug) {
		choosePurchase();
		setChosenTier(next);
	}

	function chooseTerm(next: number) {
		choosePurchase();
		setTerm(next);
	}

	function choosePaymentMethod(next: DeployPaymentMethod) {
		choosePurchase();
		setPaymentMethod(next);
	}

	async function retryWalletQuote() {
		try {
			if (!wallet.data) {
				const walletResult = await wallet.refetch();
				if (walletResult.error) throw walletResult.error;
			}
			const quoteResult = await subscriptionCreateQuote.refetch();
			if (quoteResult.error) throw quoteResult.error;
		} catch (error) {
			toast.error("Couldn't refresh wallet quote", {
				description: normalizeBillingError(error),
			});
		}
	}

	function aiDeployFields(): DeployAiFields | null {
		try {
			return buildAiBindingFields(aiBindingDraft, {
				managedModels,
				mode: "create",
				providers: providerList,
			});
		} catch (error) {
			const copy = aiBindingBuildErrorCopy(error, "create");
			toast.error(copy.title, copy.description ? { description: copy.description } : undefined);
			return null;
		}
	}

	function showDeploySubmissionError(error: unknown, options: { firstSend?: boolean } = {}) {
		const presentation = deploySubmissionErrorPresentation(
			error,
			subscriptionSource?.mode === "existing"
				? "subscription_assignment"
				: paidSelection
					? paymentMethod === "wallet"
						? "wallet_creation"
						: "card_checkout"
					: "included_creation",
			options,
		);
		toast.error(presentation.title, {
			id: "deploy-submit-error",
			description: presentation.description,
			action: {
				label: "Retry",
				onClick: () => {
					if (canSubmit) void runAction(onDeploy);
				},
			},
		});
	}

	function buildDeployRequest(
		aiFields: DeployAiFields,
		computePlanSlug: ComputePlanSlug,
	): DeployRequest {
		return buildHostedDeployRequest({
			computePlanSlug,
			runtime,
			persona: {
				agentName,
				language,
				timezone,
			},
			aiFields,
			pluginBundle,
		});
	}

	function redirectTo(url: string | null | undefined): boolean {
		if (url) {
			window.location.href = url;
			return true;
		}
		return false;
	}

	async function handleCheckoutComplete(requestKey: string) {
		setCheckoutSession(null);
		await acceptDeployment({ kind: "deploy_request", deployRequestId: requestKey }, true);
	}

	function handleCheckoutExpired(requestKey: string) {
		setCheckoutSession(null);
		clearCheckoutAttempt(requestKey);
		toast.error("Checkout expired", {
			description: "This secure checkout can no longer be used. Start a new checkout to try again.",
		});
	}

	/** The catalog on screen is older than what the service charges: read it again and say so. */
	function showPriceChanged() {
		void queryClient.invalidateQueries({ queryKey: billingKeys.plans });
		toast.error(billingCopy.priceChangedTitle, {
			description: billingCopy.priceChangedDescription,
		});
	}

	function handleCheckoutPriceChanged(requestKey: string) {
		setCheckoutSession(null);
		clearCheckoutAttempt(requestKey);
		showPriceChanged();
	}

	/** The wallet's quote as it is now, or null when it is not what the owner was shown. */
	async function confirmedWalletQuote(): Promise<SubscriptionCreateQuoteView | null> {
		const { data: fresh, error } = await subscriptionCreateQuote.refetch();
		if (error || !fresh) {
			toast.error("Couldn't refresh wallet quote", { description: normalizeBillingError(error) });
			return null;
		}
		if (!sameWalletCharge(lastSuccessfulSubscriptionQuote, fresh)) {
			showPriceChanged();
			return null;
		}
		return walletDebitShortfallUsd(fresh.walletDebit) === null ? fresh : null;
	}

	async function handleReusableSubscriptionUnavailable(
		error: unknown,
		firstSend: boolean,
	): Promise<boolean> {
		if (!isReusableSubscriptionUnavailableError(error)) return false;
		setSelectedSubscriptionSource(null);
		setOwnerMustChoose(true);
		await queryClient.invalidateQueries({
			queryKey: billingKeys.reusableSubscriptions,
			refetchType: "none",
		});
		await reusableSubscriptions.refetch();
		if (isSubscriptionProviderMismatchError(error)) {
			toast.error("This subscription can’t start a new agent", {
				description: "Contact support to move it, or choose another subscription.",
			});
			return true;
		}
		toast.error("Subscription no longer available", {
			// An earlier send that was never answered may have used it for this very agent.
			description: firstSend
				? "Choose a current reusable subscription or start a new one."
				: "An earlier try may have created this agent. Check your agents before you choose again.",
		});
		return true;
	}

	// With a provider key to place, the attempt's key IS a `dreq_` deploy request id: the
	// idempotency attempt reuses it across retries, the deploy config names it, the Checkout
	// handoff resolves it and the escrow is filed under it (D-25).
	const mintAttemptKey = needsKey ? () => newDeployRequestId() : newIdempotencyKey;

	function escrowSteps(deployRequestId: string) {
		return {
			source: keySource === "saved" ? ("saved" as const) : ("typed" as const),
			escrow: () =>
				billingClient.escrowAiProviderKey(
					deployRequestId,
					keySource === "saved"
						? savedKeyEscrowBody({
								savedProviderId: primaryProviderChoice,
								model: primaryModel,
							})
						: providerKeyEscrowBody({
								providerId: byokProviderRoutingId ?? "",
								apiKey: providerKeyRef.current,
								model: primaryModel,
							}),
				),
			clear: clearProviderKey,
		};
	}

	async function recoverEscrowStop(stopped: EscrowStopped, requestId: string | null) {
		if (stopped.outcome === "already_accepted" && requestId) {
			// The create already ran for this request: open that deployment and say nothing.
			await acceptDeployment({ kind: "deploy_request", deployRequestId: requestId });
			return;
		}
		const copy = escrowFailureToast(
			stopped.outcome === "already_accepted" ? "failed" : stopped.outcome,
		);
		toast.error(copy.title, { id: "deploy-submit-error", description: copy.description });
		refocusProviderKeyRef.current = keySource === "typed";
	}

	async function onDeploy() {
		if (!canSubmit || !subscriptionSource) return;
		setSubmitting(true);
		let escrowRequestId: string | null = null;
		let forgetEscrowAttempt: (() => void) | null = null;
		// True only while this attempt's key was minted for this send, i.e. never sent before.
		let firstSend = false;
		try {
			const aiFields = aiDeployFields();
			if (!aiFields) return;
			if (subscriptionSource.mode === "new") {
				if (!paidSelection) return;
				const deployConfig = buildDeployRequest(aiFields, paidSelection.computePlanSlug);
				const billingTermMonths = supportedBillingTerm(paidSelection.billingTermMonths);
				if (!billingTermMonths) {
					toast.error("Billing term unavailable", {
						description: "Choose Monthly or Annual billing before deploying.",
					});
					return;
				}
				const selection: SubscriptionCreateSelection = {
					planSlug: paidSelection.computePlanSlug,
					billingTermMonths,
					fundingSource: paymentMethod === "wallet" ? "wallet" : "stripe",
				};
				const subscriptionSelection = { mode: "new" } as const;
				const cardCheckoutUiMode = checkoutUiModeForPublishableKey(env.VITE_STRIPE_PUBLISHABLE_KEY);
				const target = { kind: "new_deployment", deployConfig } as const;
				if (paymentMethod === "wallet") {
					const confirmedQuote = await confirmedWalletQuote();
					if (!confirmedQuote || !stillOpen()) return;
					const fingerprint = idempotencyFingerprint({
						selection,
						subscriptionSelection,
						target,
					});
					const attempt = idempotencyAttemptFor(
						walletCreateAttemptRef.current,
						"subscription-wallet-deploy",
						fingerprint,
						(prefix) => {
							firstSend = true;
							return mintAttemptKey(prefix);
						},
					);
					walletCreateAttemptRef.current = attempt;
					// The service takes a repeat for the same payment only while its body is the same too.
					if (walletSentRef.current?.key !== attempt.key)
						walletSentRef.current = { key: attempt.key, quote: confirmedQuote };
					const sentQuote = walletSentRef.current.quote;
					escrowRequestId = attempt.key;
					forgetEscrowAttempt = () => {
						forgetIdempotencyAttempt("subscription-wallet-deploy", fingerprint);
						walletCreateAttemptRef.current = null;
					};
					const sentTarget = needsKey
						? ({
								kind: "new_deployment",
								deployConfig: withDeployRequestId(deployConfig, attempt.key),
							} as const)
						: target;
					const start = () =>
						createSubscription
							.execute({
								selection,
								subscriptionSelection,
								target: sentTarget,
								uiMode: CHECKOUT_ELEMENTS_UI_MODE,
								idempotencyKey: attempt.key,
								quote: sentQuote,
							})
							.catch((error: unknown) => {
								if (isIdempotencyKeyReusedError(error)) {
									forgetIdempotencyAttempt("subscription-wallet-deploy", fingerprint);
									walletCreateAttemptRef.current = null;
								}
								throw error;
							});
					const outcome = await (needsKey
						? withEscrowFirst({ ...escrowSteps(attempt.key), start })
						: start());
					if (outcome.flowType !== "subscription_activation") {
						throw new Error(
							"Wallet payment couldn't be confirmed. Review the payment method and try again.",
						);
					}
					forgetIdempotencyAttempt("subscription-wallet-deploy", fingerprint);
					walletCreateAttemptRef.current = null;
					await acceptDeployment(outcome.target);
					return;
				}
				// The service replays a key's first session, which bills the price of its day. So the price
				// is part of a card attempt. Not of a wallet's: there a new key could debit twice.
				const checkoutFingerprint = idempotencyFingerprint({
					selection,
					subscriptionSelection,
					target,
					priceCents: paidSelection.offer.price_cents,
				});
				checkoutAttemptRef.current = idempotencyAttemptFor(
					checkoutAttemptRef.current,
					"subscription-checkout",
					checkoutFingerprint,
					mintAttemptKey,
				);
				const checkoutKey = checkoutAttemptRef.current.key;
				escrowRequestId = checkoutKey;
				forgetEscrowAttempt = () => {
					forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
					checkoutAttemptRef.current = null;
				};
				const sentTarget = needsKey
					? ({
							kind: "new_deployment",
							deployConfig: withDeployRequestId(deployConfig, checkoutKey),
						} as const)
					: target;
				const firstAttempt = checkoutAttemptRef.current;
				const execute = (attempt: IdempotencyAttempt) =>
					createSubscription.execute({
						selection,
						subscriptionSelection,
						target: sentTarget,
						uiMode: cardCheckoutUiMode,
						idempotencyKey: attempt.key,
						quote: null,
					});
				const start = () =>
					execute(firstAttempt).catch((error: unknown) => {
						if (isIdempotencyKeyReusedError(error)) {
							forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
							checkoutAttemptRef.current = null;
							throw error;
						}
						if (billingErrorDetail(error)?.code !== "checkout_attempt_expired") throw error;
						forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
						checkoutAttemptRef.current = idempotencyAttemptFor(
							null,
							"subscription-checkout",
							checkoutFingerprint,
							newIdempotencyKey,
						);
						// Only this first failure is retried; a second failure reaches the outer handler.
						return execute(checkoutAttemptRef.current);
					});
				const outcome = await (needsKey
					? withEscrowFirst({ ...escrowSteps(checkoutKey), start })
					: start());
				if (outcome.flowType === "subscription_activation") {
					forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
					checkoutAttemptRef.current = null;
					await acceptDeployment(outcome.target);
					return;
				}
				const result = outcome.checkout;
				const clientSecret = checkoutSessionClientSecret(result);
				if (cardCheckoutUiMode === CHECKOUT_ELEMENTS_UI_MODE && clientSecret) {
					setCheckoutSession({
						cardlessTrial:
							Boolean(result.trial_period_days) && trialOffer.data?.cardless_trial === true,
						clientSecret,
						offer: {
							priceCents: paidSelection.offer.price_cents,
							billingTermMonths: paidSelection.billingTermMonths,
						},
						requestKey: checkoutAttemptRef.current.key,
						summary: computeCheckoutSummary({
							offer: paidSelection.offer,
							planSlug: paidSelection.computePlanSlug,
							termMonths: paidSelection.billingTermMonths,
							trialDays: result.trial_period_days ?? null,
						}),
						tierLabel: paidSelection.tierLabel,
					});
					return;
				}
				if (redirectTo(checkoutRedirectUrl(result))) return;
				throw new Error(
					"Secure checkout couldn't be opened. Review the payment method and try again.",
				);
			}
			// Included or already paid for: a direct create, which can never charge. Checkout is not
			// an option for reuse: the hosted service sells a new subscription there, whatever
			// `subscription_selection` says.
			if (subscriptionSource.mode === "existing" && !selectedReusableSubscription) return;
			const deployConfig = buildDeployRequest(
				aiFields,
				selectedReusableSubscription?.plan_slug ?? COMPUTE_BASIC_SLUG,
			);
			const fingerprint = idempotencyFingerprint({ deployConfig, subscriptionSource });
			const attempt = idempotencyAttemptFor(
				directCreateAttemptRef.current,
				"deployment-create",
				fingerprint,
				(prefix) => {
					firstSend = true;
					return mintAttemptKey(prefix);
				},
			);
			directCreateAttemptRef.current = attempt;
			escrowRequestId = attempt.key;
			forgetEscrowAttempt = () => {
				forgetIdempotencyAttempt("deployment-create", fingerprint);
				directCreateAttemptRef.current = null;
			};
			const sentConfig = needsKey ? withDeployRequestId(deployConfig, attempt.key) : deployConfig;
			const start = () =>
				billingClient.createDeployment(sentConfig, attempt.key).catch((error: unknown) => {
					if (isIdempotencyKeyReusedError(error) || isReusableSubscriptionUnavailableError(error)) {
						forgetIdempotencyAttempt("deployment-create", fingerprint);
						directCreateAttemptRef.current = null;
					}
					throw error;
				});
			const created = await (needsKey
				? withEscrowFirst({ ...escrowSteps(attempt.key), start })
				: start());
			forgetIdempotencyAttempt("deployment-create", fingerprint);
			directCreateAttemptRef.current = null;
			if (subscriptionSource.mode === "existing") {
				void queryClient.invalidateQueries({ queryKey: billingKeys.subscriptions });
				// Read again by the next form, not under this one while it leaves.
				void queryClient.invalidateQueries({
					queryKey: billingKeys.reusableSubscriptions,
					refetchType: "none",
				});
			}
			await acceptDeployment({ kind: "deployment", deploymentId: created.deploymentId });
		} catch (e) {
			if (e instanceof EscrowStopped) {
				if (e.outcome === "already_accepted") forgetEscrowAttempt?.();
				await recoverEscrowStop(e, escrowRequestId);
				return;
			}
			if (
				subscriptionSource.mode === "existing" &&
				(await handleReusableSubscriptionUnavailable(e, firstSend))
			) {
				return;
			}
			if (subscriptionSource.mode === "new") {
				// The refusal may be about a catalog older than the service's.
				void queryClient.invalidateQueries({ queryKey: billingKeys.plans });
			}
			if (subscriptionSource.mode === "new" && paymentMethod === "wallet") {
				void subscriptionCreateQuote.refetch();
				if (walletTopUp.handleFundingError(e)) return;
			}
			showDeploySubmissionError(e, { firstSend });
		} finally {
			setSubmitting(false);
		}
	}

	const deployLabel =
		subscriptionSource?.mode === "existing"
			? "Deploy"
			: paidSelection
				? paymentMethod === "wallet"
					? walletInsufficient
						? deployFormCopy.topUpWallet
						: deployFormCopy.payAndDeploy
					: "Continue"
				: "Deploy";
	const primaryProvider = providerList.find(
		(provider) => provider.provider_id === primaryProviderChoice,
	);
	const primaryProviderLabel =
		primaryProviderChoice === MANAGED_AI_CHOICE
			? MANAGED_PROVIDER_LABEL
			: providerDisplayLabel(primaryProvider ?? primaryProviderChoice);
	const aiSummary =
		aiAccessMode === "unmanaged"
			? authCardLabel("unmanaged")
			: [
					primaryProviderLabel,
					primaryModel
						? modelDisplayName(
								primaryModel,
								modelOptionsForProvider(primaryProviderChoice, providerList, managedModels),
							)
						: null,
				]
					.filter(Boolean)
					.join(" · ");
	const runtimeSummary = runtimeDisplayName(runtime);
	const deployAmount: DeployAmountPresentation | null =
		subscriptionSource?.mode === "included"
			? { amount: "Free", caption: null, detail: null }
			: selectedReusableSubscription
				? { amount: "$0 due now", caption: null, detail: null }
				: paidSelection
					? paymentMethod === "wallet"
						? walletDeployAmountPresentation({
								billingTermMonths: paidSelection.billingTermMonths,
								state: walletQuoteState,
								walletDebit,
							})
						: cardlessTrial && selectedCardTrial
							? { amount: selectedCardTrial.label, caption: "No card required", detail: null }
							: cardDeployAmountPresentation(paidSelection.offer)
					: null;
	const walletTopUpAction =
		paidSelection !== null && paymentMethod === "wallet" && walletInsufficient;
	const acceptedDeploymentHydrationFailed = acceptedDeploymentRecovery !== null;
	const primaryActionDisabled = acceptedDeploymentHydrationFailed
		? submitting
		: walletTopUpAction
			? submitting || !wallet.data
			: !canSubmit;
	const amountExplainsBlocking =
		paidSelection !== null &&
		paymentMethod === "wallet" &&
		(walletQuoteState !== "ready" || walletInsufficient);
	const visibleSubmitBlockingReason = amountExplainsBlocking ? null : submitBlockingReason;
	const selectedComputeLabel = computeTierLabel(
		selectedReusableSubscription
			? selectedReusableSubscription.plan_slug
			: subscriptionSource?.mode === "included"
				? COMPUTE_BASIC_SLUG
				: compute,
	);
	const summaryLine = deployConfigurationSummary(runtimeSummary, aiSummary, selectedComputeLabel);

	const plansLoadError = shouldBlockQueryError(plans.error, plans.data) ? plans.error : null;
	// The catalog answered and sells no tier: said as such, not as a failed load.
	const catalogEmpty = !plansLoadError && plansResolved && tierChoices.length === 0;

	const defaultPrimaryModel =
		DEFAULT_DEPLOY_PRIMARY_MODEL ||
		firstModelForProvider(DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE, providerList, managedModels);
	const defaultBillingTerm = defaultChoice?.offers.length
		? selectOfferForTerm(defaultChoice.plan, 1).billingTermMonths
		: 1;
	const effectiveBillingTerm = chosenTermMonths ?? term;
	const deployBaseline: DeployWizardDirtyState = {
		runtime: DEFAULT_DEPLOY_RUNTIME,
		agentName: runtimeDisplayName(DEFAULT_DEPLOY_RUNTIME),
		compute: defaultTier,
		language: personaDefaults.language,
		timezone: personaDefaults.timezone,
		term: defaultBillingTerm,
		paymentMethod: "card",
		subscriptionSource: defaultSubscriptionSource,
		aiBindingDraft: {
			bindingMode: DEFAULT_DEPLOY_AI_ACCESS_MODE,
			primaryProviderChoice: DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
			primaryModel: defaultPrimaryModel,
		},
		checkoutOpen: false,
		preinstallBundle: true,
	};
	const deployDirty = deployWizardDraftIsDirty(
		{
			runtime,
			agentName,
			compute,
			language,
			timezone,
			term: effectiveBillingTerm,
			paymentMethod,
			subscriptionSource,
			aiBindingDraft,
			checkoutOpen: checkoutSession !== null,
			preinstallBundle: channel ? preinstallBundle : true,
		},
		deployBaseline,
		deploymentCommitted,
	);

	return (
		<div data-hosted="true" data-v2="true" className={DEPLOY_PAGE_CLASS}>
			{/* Guard only while idle: a submission in flight continues server-side
			    (checkout-return recovers it), and the acceptance navigation is the
			    wizard's own exit, not an abandonment. */}
			<UnsavedNavigationGuard
				dirty={deployDirty && !submitting && !acceptanceNavigatingRef.current}
				busy={false}
			/>
			<form
				className={deployWizardClasses.form}
				onSubmit={(event) => {
					event.preventDefault();
					if (canSubmit) void runAction(onDeploy);
				}}
			>
				<PageHeader title={agentSurfaceCopy.deployAnAgent} />
				<SettingsSection title={agentSurfaceCopy.agentSoftware}>
					<div className={ENTITY_CHOICE_GRID_CLASS}>
						{offeredHostedRuntimes().map((offered) => (
							<EntityChoiceCard
								key={offered}
								selected={runtime === offered}
								onClick={() => selectRuntime(offered)}
								icon={
									<EntityIcon kind="framework" id={offered} label={runtimeDisplayName(offered)} />
								}
								title={runtimeDisplayName(offered)}
								description={runtimeBlurb(offered)}
								badge={
									offered === "hermes" ? (
										<Badge variant="secondary">{agentSurfaceCopy.recommended}</Badge>
									) : undefined
								}
							/>
						))}
					</div>
				</SettingsSection>

				{channel ? (
					<SettingsSection title={DEPLOY_CHANNEL_COPY.preinstalledPlugins}>
						<div className={ENTITY_CHOICE_GRID_CLASS}>
							<EntityChoiceCard
								selected={preinstallBundle}
								onClick={() => setPreinstallBundle((selected) => !selected)}
								disabled={submitting}
								icon={
									<IconChip tint="bg-muted text-muted-foreground">
										<Package />
									</IconChip>
								}
								title={DEPLOY_CHANNEL_COPY.suiBundleTitle}
								description={DEPLOY_CHANNEL_COPY.suiBundleDescription}
							/>
						</div>
					</SettingsSection>
				) : null}
				<SettingsSection title={agentSurfaceCopy.aIProviders2}>
					<div className={deployWizardClasses.providerChoices}>
						<div className={ENTITY_CHOICE_GRID_CLASS} data-testid="provider-choice-grid">
							<EntityChoiceCard
								selected={managedProviderSelected}
								onClick={() => selectAiProviderChoice(MANAGED_AI_CHOICE)}
								icon={<ProviderIcon provider={MANAGED_PROVIDER_ID} />}
								title={MANAGED_PROVIDER_LABEL}
								description={agentSurfaceCopy.noSetupRequiredUsageDrawsFromYour}
								badge={<Badge variant="secondary">{agentSurfaceCopy.recommended}</Badge>}
							/>
							<EntityChoiceCard
								selected={aiAccessMode === "unmanaged"}
								onClick={() => setAiAccessMode("unmanaged")}
								icon={
									<IconChip tint="bg-muted text-muted-foreground">
										<Settings2 />
									</IconChip>
								}
								title={authCardLabel("unmanaged")}
								description={agentSurfaceCopy.deployFirstThenConfigureModelAccessInside}
							/>
							{aiProviders.isLoading ? (
								<Skeleton className={deployWizardClasses.providerSkeleton} />
							) : shouldBlockQueryError(aiProviders.error, aiProviders.data) ? (
								<div className={deployWizardClasses.providerError}>
									<ApiErrorPanel
										title="Couldn't load providers"
										error={aiProviders.error}
										onRetry={() => aiProviders.refetch()}
										normalizer={aiProviderErrorNormalizer}
									/>
								</div>
							) : null}
							{savedProviderList.map((provider) => {
								const issue = providerIssue(provider);
								return (
									<EntityChoiceCard
										key={provider.provider_id}
										selected={
											!issue &&
											aiAccessMode === "configured" &&
											primaryProviderChoice === provider.provider_id
										}
										onClick={() => selectAiProviderChoice(provider.provider_id)}
										disabled={Boolean(issue)}
										icon={<ProviderIcon provider={provider} />}
										title={providerDisplayLabel(provider)}
										description={issue?.message ?? providerCatalogDescription(provider)}
										badge={
											issue ? (
												<Badge variant="secondary">{agentSurfaceCopy.unavailable}</Badge>
											) : (
												<AuthBadge auth={provider.auth} />
											)
										}
									/>
								);
							})}
							<EntityAddCard
								title="Add a provider"
								description="Connect OpenAI, Anthropic, or another endpoint."
								onClick={() => setAddProviderOpen(true)}
							/>
						</div>
						{aiAccessMode !== "unmanaged" ? (
							<ManagedModelPicker
								idPrefix="deploy"
								primaryModel={primaryModel}
								onPrimaryModelChange={setPrimaryModel}
								managedModels={managedModels}
								loading={managedModels.length === 0 && managedModelCatalog.isFetching}
								error={managedModelCatalog.error}
								errorNormalizer={billingErrorNormalizer}
								onRetry={() => void managedModelCatalog.refetch()}
								providerChoice={primaryProviderChoice}
							/>
						) : null}
						{needsKey ? (
							<>
								<div className="flex w-full max-w-md flex-col gap-1.5">
									<Label htmlFor="agent-provider-model">Model for this agent</Label>
									<Input
										id="agent-provider-model"
										value={primaryModel}
										maxLength={PROVIDER_MODEL_MAX_LENGTH}
										required
										autoComplete="off"
										autoCapitalize="none"
										autoCorrect="off"
										spellCheck={false}
										disabled={submitting}
										placeholder="Model id"
										aria-describedby={
											keySource === "saved"
												? "agent-provider-model-help agent-provider-saved-key"
												: "agent-provider-model-help"
										}
										onChange={(event) => setPrimaryModel(event.target.value)}
									/>
									<p id="agent-provider-model-help" className="text-xs text-muted-foreground">
										Use the model id exactly as the provider names it.
									</p>
									{keySource === "saved" ? (
										<p id="agent-provider-saved-key" className="text-xs text-muted-foreground">
											Uses the key you saved for {primaryProviderLabel}.
										</p>
									) : null}
								</div>
								{keySource === "typed" ? (
									<div className="flex w-full max-w-md flex-col gap-1.5">
										<Label htmlFor="agent-provider-key">API key for this agent</Label>
										<Input
											id="agent-provider-key"
											ref={providerKeyInputRef}
											type="password"
											autoComplete="new-password"
											autoCapitalize="none"
											autoCorrect="off"
											spellCheck={false}
											maxLength={PROVIDER_KEY_MAX_LENGTH}
											required
											disabled={submitting}
											placeholder={`Paste your ${primaryProviderLabel} API key`}
											aria-invalid={providerKeyProblem ? true : undefined}
											aria-describedby={
												providerKeyProblem
													? "agent-provider-key-error agent-provider-key-help"
													: "agent-provider-key-help"
											}
											onChange={(event) => {
												const value = event.target.value;
												providerKeyRef.current = value;
												const problem = shapeProblem(value);
												setProviderKeyUsable(isProviderKeyUsable(value) && problem === null);
												setProviderKeyReason(value.trim() ? problem : null);
												// A sentence already shown follows the typing; a new one waits for blur.
												setProviderKeyProblem((shown) => (shown && value.trim() ? problem : null));
											}}
											onBlur={() => {
												const value = providerKeyRef.current;
												setProviderKeyProblem(value.trim() ? shapeProblem(value) : null);
											}}
										/>
										{providerKeyProblem ? (
											<p
												id="agent-provider-key-error"
												className="text-xs text-destructive"
												role="alert"
											>
												{providerKeyProblem}
											</p>
										) : null}
										<p id="agent-provider-key-help" className="text-xs text-muted-foreground">
											Sent once and stored encrypted for this agent’s runtime only.
										</p>
									</div>
								) : null}
							</>
						) : null}
					</div>
				</SettingsSection>

				<SettingsSection title={agentSurfaceCopy.compute}>
					<div className={deployWizardClasses.compute}>
						<SubscriptionSourcePicker
							value={subscriptionSource}
							onChange={setSelectedSubscriptionSource}
							showIncluded={includedBasicAvailable === true}
							reusableSubscriptions={reusableSubscriptionInventory ?? []}
							isLoading={reusableSubscriptions.isFetching || includedBasic.isFetching}
							error={blockingReusableSubscriptionsError}
							onRetry={() => void reusableSubscriptions.refetch()}
							disabled={submitting}
						/>
						{blockingIncludedBasicError ? (
							<ApiErrorPanel
								normalizer={billingErrorNormalizer}
								error={blockingIncludedBasicError}
								onRetry={() => void includedBasic.refetch()}
								title="Couldn't check included Sandbox availability"
							/>
						) : null}
						{subscriptionSource?.mode === "new" && plansLoadError ? (
							<ApiErrorPanel
								normalizer={billingErrorNormalizer}
								error={plansLoadError}
								onRetry={() => void plans.refetch()}
								title="Couldn't load compute plans"
							/>
						) : subscriptionSource?.mode === "new" && plans.isLoading ? (
							<p className={deployWizardClasses.loadingPlans} role="status">
								<Spinner className={deployWizardClasses.actionIcon} /> Loading compute plans…
							</p>
						) : null}
						{paidSelection && chosenChoice && chosenChoice.offers.length > 1 ? (
							<div className={deployWizardClasses.billingTerm}>
								<span className={deployWizardClasses.fieldLabel}>{deployFormCopy.billingTerm}</span>
								<TermSwitcher
									offers={chosenChoice.offers}
									value={paidSelection.billingTermMonths}
									onChange={chooseTerm}
								/>
							</div>
						) : null}
						{subscriptionSource?.mode === "new" && catalogEmpty ? (
							<EmptyState
								variant="inset"
								title={noComputePlansCopy.title}
								description={noComputePlansCopy.description}
								action={
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={plans.isFetching}
										onClick={() => void plans.refetch()}
									>
										{noComputePlansCopy.reload}
									</Button>
								}
							/>
						) : null}
						{subscriptionSource?.mode === "new" &&
						!plansLoadError &&
						!plans.isLoading &&
						!catalogEmpty ? (
							<>
								<div className={deployWizardClasses.computeTierGrid}>
									{tierChoices.map(({ slug, plan, offers, selection }) => {
										const TierIcon = COMPUTE_TIER_ICONS[slug];
										const price = selection
											? computePricePresentation(selection.offer, offers)
											: null;
										return (
											<EntityChoiceCard
												key={slug}
												selected={compute === slug}
												onClick={() => setComputeTier(slug)}
												icon={
													<IconChip size="sm" tint={COMPUTE_TIERS[slug].tint}>
														<TierIcon />
													</IconChip>
												}
												title={COMPUTE_TIERS[slug].label}
												description={
													<ComputeResources
														testId={`compute-${slug}-resource`}
														vcpu={plan.vcpu}
														ramGb={plan.ram_gb}
														diskGb={plan.disk_size}
													/>
												}
												detailsPlacement="trailing"
												details={
													price ? (
														<ComputePriceBlock
															testId={`compute-${slug}-price`}
															presentation={price}
														/>
													) : null
												}
												badge={price ? null : <Badge>{agentSurfaceCopy.unavailable}</Badge>}
												disabled={!selection}
												className={deployWizardClasses.computeChoice}
											/>
										);
									})}
								</div>
								<p className={deployWizardClasses.tierIsFixed}>{deployFormCopy.tierIsFixed}</p>
								{paidSelection ? (
									<div className={deployWizardClasses.paymentMethods}>
										<div className={deployWizardClasses.fieldTitle}>
											{deployFormCopy.paymentMethod}
										</div>
										<div className={ENTITY_CHOICE_GRID_CLASS}>
											<EntityChoiceCard
												selected={paymentMethod === "card"}
												onClick={() => choosePaymentMethod("card")}
												icon={
													<IconChip tint="bg-muted text-muted-foreground">
														<CreditCard />
													</IconChip>
												}
												title={cardlessTrial ? deployFormCopy.trialTitle : deployFormCopy.cardTitle}
												description={
													cardlessTrial
														? deployFormCopy.trialDescription
														: deployFormCopy.cardDescription
												}
												badge={
													selectedCardTrial ? (
														<Badge variant="secondary">{selectedCardTrial.label}</Badge>
													) : null
												}
											/>
											<EntityChoiceCard
												selected={paymentMethod === "wallet"}
												onClick={
													walletDisabledReason ? undefined : () => choosePaymentMethod("wallet")
												}
												icon={
													<IconChip tint="bg-identity-6-bg text-identity-6-fg">
														<WalletCards />
													</IconChip>
												}
												title={deployFormCopy.walletTitle}
												description={walletDisabledReason ?? deployFormCopy.walletDescription}
												disabled={walletDisabledReason !== null}
											/>
										</div>
									</div>
								) : null}
								{goneTier ? (
									<p className={deployWizardClasses.error} role="alert">
										{deployFormCopy.tierWithdrawn(COMPUTE_TIERS[goneTier].label)}
									</p>
								) : null}
								{chosenChoice && !chosenChoice.selection ? (
									<p className={deployWizardClasses.error} role="alert">
										{compute === COMPUTE_BASIC_SLUG
											? `Paid ${COMPUTE_TIERS[compute].label} checkout isn’t available. Retry plans or choose ${COMPUTE_TIERS[INCLUDED_PLAN_UPGRADE_SLUG].label}.`
											: `${COMPUTE_TIERS[compute].label} pricing isn’t available. Retry plans before deploying.`}
									</p>
								) : null}
							</>
						) : null}
					</div>
				</SettingsSection>
				<div className={deployWizardClasses.personalizeSection}>
					<SettingsSection title={agentSurfaceCopy.personalize}>
						<div className={deployWizardClasses.personalize}>
							<div className={deployWizardClasses.nameField}>
								<Label htmlFor="agent-name">{deployFormCopy.name}</Label>
								<Input
									id="agent-name"
									value={agentName}
									maxLength={DEPLOY_AGENT_NAME_MAX_LENGTH}
									required
									aria-invalid={nameError ? true : undefined}
									aria-describedby={nameDescriptionIds}
									onChange={(event) => {
										agentNameEditedRef.current = true;
										setAgentName(event.target.value);
									}}
									onBlur={() => setAgentName((name) => name.trim())}
								/>
								{nameError ? (
									<p id="agent-name-error" className={deployWizardClasses.error} role="alert">
										{nameError}
									</p>
								) : null}
								{showNameCount ? (
									<p
										id="agent-name-count"
										className={cn(
											"text-xs",
											nameLimitReached
												? "font-medium text-warning-muted-foreground"
												: "text-muted-foreground",
										)}
									>
										{`${agentName.length} / ${DEPLOY_AGENT_NAME_MAX_LENGTH} characters${
											nameLimitReached ? " — limit reached." : ""
										}`}
									</p>
								) : null}
								{nameLimitReached ? (
									<span
										className={deployWizardClasses.screenReaderOnly}
										role="status"
										aria-live="polite"
									>
										{`Name limit reached. You can enter up to ${DEPLOY_AGENT_NAME_MAX_LENGTH} characters.`}
									</span>
								) : null}
							</div>
							<div className={deployWizardClasses.languageField}>
								<Label htmlFor="agent-language">{deployFormCopy.language}</Label>
								<Select
									items={LANGUAGE_SELECT_ITEMS}
									value={language || "default"}
									onValueChange={(v) => {
										setLanguage(v === null || v === "default" ? "" : v);
									}}
								>
									<SelectTrigger id="agent-language" type="button">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectGroup>
											<SelectItem value="default">{agentSurfaceCopy.default}</SelectItem>
											{LANGUAGE_OPTIONS.map((l) => (
												<SelectItem key={l.code} value={l.code}>
													{l.label}
												</SelectItem>
											))}
										</SelectGroup>
									</SelectContent>
								</Select>
							</div>
							{tzOptions.length > 0 ? (
								<div className={deployWizardClasses.timezoneField}>
									<Label htmlFor="agent-timezone">{deployFormCopy.timezone}</Label>
									<TimezoneCombobox
										id="agent-timezone"
										value={timezone}
										onValueChange={setTimezone}
										options={tzOptions}
									/>
								</div>
							) : null}
						</div>
					</SettingsSection>
				</div>

				{/* Sticky action bar */}
				<div data-testid="deploy-action-bar" className={deployWizardClasses.actionBar}>
					{acceptedDeploymentHydrationFailed ? (
						<Alert
							data-testid="accepted-deployment-hydration-error"
							variant="destructive"
							className={deployWizardClasses.hydrationError}
						>
							<TriangleAlert />
							<AlertTitle>Agent couldn’t be opened</AlertTitle>
							<AlertDescription>
								{acceptedDeploymentRecovery?.target.kind === "deploy_request"
									? "Retrying resumes this setup and opens the agent. It won't create or charge for another one."
									: "Retrying loads the deployed agent without creating another one."}
							</AlertDescription>
						</Alert>
					) : null}
					<div className={deployWizardClasses.actionBarContent}>
						<div
							data-testid="deploy-configuration-summary"
							className={deployWizardClasses.configurationSummary}
						>
							{summaryLine}
						</div>
						<div className={deployWizardClasses.checkout}>
							{deployAmount ? (
								<div
									data-testid="deploy-amount"
									className={deployWizardClasses.amount}
									aria-live="polite"
								>
									<div className={deployWizardClasses.amountHeading}>
										<span className={deployWizardClasses.amountValue}>{deployAmount.amount}</span>
										{paymentMethod === "wallet" && walletQuoteState === "error" ? (
											<Button
												type="button"
												variant="link"
												size="sm"
												className={deployWizardClasses.refreshQuote}
												disabled={
													(wallet.isFetching && wallet.data === undefined) ||
													subscriptionCreateQuote.isFetching
												}
												onClick={() => void retryWalletQuote()}
											>
												Retry
											</Button>
										) : null}
									</div>
									{deployAmount.caption ? (
										<span className={deployWizardClasses.amountCaption}>
											{deployAmount.caption}
										</span>
									) : null}
									{deployAmount.detail ? (
										<span className={deployWizardClasses.amountError}>{deployAmount.detail}</span>
									) : null}
								</div>
							) : null}
							<div className={deployWizardClasses.submitGroup}>
								<Button
									type={
										acceptedDeploymentHydrationFailed || walletTopUpAction ? "button" : "submit"
									}
									size="lg"
									disabled={primaryActionDisabled}
									aria-describedby={
										visibleSubmitBlockingReason ? "deploy-blocking-reason" : undefined
									}
									onClick={
										acceptedDeploymentHydrationFailed && acceptedDeploymentRecovery
											? () =>
													void acceptDeployment(
														acceptedDeploymentRecovery.target,
														acceptedDeploymentRecovery.replace,
													)
											: walletTopUpAction
												? () => walletTopUp.show(walletShortfallUsd)
												: undefined
									}
									className={deployWizardClasses.submit}
								>
									{submitting ? (
										<Spinner data-icon="inline-start" />
									) : acceptedDeploymentHydrationFailed ? (
										<RefreshCw data-icon="inline-start" />
									) : (
										<Rocket data-icon="inline-start" />
									)}
									{submitting
										? deployFormCopy.deploying
										: acceptedDeploymentHydrationFailed
											? "Retry"
											: deployLabel}
								</Button>
							</div>
						</div>
					</div>
					{visibleSubmitBlockingReason ? (
						<p
							id="deploy-blocking-reason"
							className={cn(
								deployWizardClasses.blockingReason,
								nameError ? "text-destructive" : "text-muted-foreground",
							)}
							role="status"
						>
							{visibleSubmitBlockingReason}
						</p>
					) : null}
				</div>
			</form>

			{/* Create a provider without leaving the wizard. */}
			<AddProviderDialog
				open={addProviderOpen}
				onOpenChange={setAddProviderOpen}
				onCreated={selectCreatedProvider}
			/>
			{wallet.data ? (
				<TopUpDialog
					{...walletTopUp.dialogProps}
					onComplete={() => {
						if (!submitting) void retryWalletQuote();
					}}
				/>
			) : null}
			<StripeCheckoutDialog
				open={checkoutSession !== null}
				onOpenChange={(next) => {
					if (!next) setCheckoutSession(null);
				}}
				clientSecret={checkoutSession?.clientSecret ?? null}
				cardlessTrial={checkoutSession?.cardlessTrial}
				title={`Complete ${checkoutSession?.tierLabel ?? "compute"} checkout`}
				description={
					checkoutSession?.cardlessTrial
						? "Review your free trial. No card required."
						: "Enter payment details without leaving this page. Redirect-based payment methods return here after confirmation."
				}
				offer={checkoutSession?.offer ?? null}
				summary={checkoutSession?.summary ?? null}
				onComplete={() => {
					if (checkoutSession) {
						void handleCheckoutComplete(checkoutSession.requestKey);
					}
				}}
				onExpired={() => {
					if (checkoutSession) handleCheckoutExpired(checkoutSession.requestKey);
				}}
				onPriceChanged={() => {
					if (checkoutSession) handleCheckoutPriceChanged(checkoutSession.requestKey);
				}}
			/>
		</div>
	);
}
