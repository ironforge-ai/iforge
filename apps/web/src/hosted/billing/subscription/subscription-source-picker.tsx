import { subscriptionSourcePickerClasses as styles } from "@iforge/shared/ui";
import {
	COMPUTE_TIERS,
	subscriptionSourceCopy as copy,
	isComputePlanSlug,
	reusableSubscriptionChoiceView,
} from "@iforge/shared/view";
import { Cpu, CreditCard, Plus, Smartphone, WalletCards } from "lucide-react";
import { ApiErrorPanel } from "@/components/api-error-panel";
import { EntityChoiceCard } from "@/components/entity-card";
import { IconChip } from "@/components/icon-chip";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { COMPUTE_TIER_ICONS } from "@/hosted/billing/components/compute-tier-icons";
import type { ReusableSubscription } from "@/hosted/billing/contracts";
import { billingErrorNormalizer } from "@/hosted/billing/errors";
import {
	deployReadySubscriptions,
	isWebSelectableSubscription,
	type SubscriptionSource,
} from "@/hosted/billing/subscription/subscription-create-adapter";

export function SubscriptionSourcePicker({
	disabled = false,
	error,
	isLoading,
	onChange,
	onRetry,
	reusableSubscriptions,
	showIncluded = false,
	value,
}: {
	disabled?: boolean;
	error: unknown;
	isLoading: boolean;
	onChange: (source: SubscriptionSource) => void;
	onRetry: () => void;
	reusableSubscriptions: readonly ReusableSubscription[];
	showIncluded?: boolean;
	value: SubscriptionSource | null;
}) {
	const onlyNewSubscription =
		value?.mode === "new" &&
		!isLoading &&
		error == null &&
		!showIncluded &&
		reusableSubscriptions.length === 0;

	if (onlyNewSubscription) return null;

	const paidDisabled = disabled || error != null || isLoading;
	const deployReady = deployReadySubscriptions(reusableSubscriptions);
	return (
		<div data-hosted="true" className={styles.root}>
			<div className={styles.grid}>
				{showIncluded ? (
					<EntityChoiceCard
						selected={value?.mode === "included"}
						onClick={disabled ? undefined : () => onChange({ mode: "included" })}
						disabled={disabled}
						icon={
							<IconChip size="sm" tint="bg-identity-3-bg text-identity-3-fg">
								<Cpu />
							</IconChip>
						}
						title={copy.includedTitle}
						description={copy.includedDescription}
						details={<span className={styles.dueNow}>{copy.dueNow}</span>}
						badge={<Badge variant="secondary">{copy.included}</Badge>}
						className={styles.choice}
					/>
				) : null}
				{reusableSubscriptions.map((subscription) => (
					<ExistingSubscriptionChoice
						key={subscription.subscription_id}
						subscription={subscription}
						selected={
							value?.mode === "existing" && value.subscriptionId === subscription.subscription_id
						}
						disabled={paidDisabled}
						ready={deployReady.includes(subscription)}
						onSelect={() =>
							onChange({ mode: "existing", subscriptionId: subscription.subscription_id })
						}
					/>
				))}
				<EntityChoiceCard
					selected={value?.mode === "new"}
					onClick={paidDisabled ? undefined : () => onChange({ mode: "new" })}
					disabled={paidDisabled}
					icon={
						<IconChip size="sm" tint="bg-muted text-muted-foreground">
							<Plus />
						</IconChip>
					}
					title={copy.newTitle}
					description={copy.newDescription}
					className={styles.choice}
				/>
			</div>
			{isLoading ? (
				<p className={styles.loading} role="status">
					<Spinner className={styles.icon} /> {copy.checking}
				</p>
			) : error != null ? (
				<ApiErrorPanel
					normalizer={billingErrorNormalizer}
					error={error}
					onRetry={onRetry}
					title={copy.loadFailed}
				/>
			) : null}
		</div>
	);
}

function ExistingSubscriptionChoice({
	disabled: formDisabled,
	onSelect,
	ready,
	selected,
	subscription,
}: {
	disabled: boolean;
	onSelect: () => void;
	/** Whether the next agent of this plan would run on it. */
	ready: boolean;
	selected: boolean;
	subscription: ReusableSubscription;
}) {
	const view = reusableSubscriptionChoiceView(subscription);
	// A slug the table does not know gets no tier's glyph or tint.
	const tier = isComputePlanSlug(subscription.plan_slug) ? subscription.plan_slug : null;
	const TierIcon = tier ? COMPUTE_TIER_ICONS[tier] : Cpu;
	const disabled = formDisabled || !ready;
	const description =
		ready || !isWebSelectableSubscription(subscription)
			? view.description
			: subscription.status === "past_due"
				? copy.pastDue
				: copy.usedAfter(view.title);
	const PaymentIcon =
		view.payment.kind === "store"
			? Smartphone
			: view.payment.kind === "wallet"
				? WalletCards
				: CreditCard;
	return (
		<EntityChoiceCard
			selected={selected}
			onClick={disabled ? undefined : onSelect}
			disabled={disabled}
			icon={
				<IconChip
					size="sm"
					tint={tier ? COMPUTE_TIERS[tier].tint : "bg-muted text-muted-foreground"}
				>
					<TierIcon />
				</IconChip>
			}
			title={view.title}
			description={description}
			badge={<StatusBadge status={view.status.tone}>{view.status.label}</StatusBadge>}
			detailsPlacement="responsive"
			details={
				<dl className={styles.existingFacts}>
					{view.facts.map((fact) => (
						<div key={fact.id} className={styles.fact}>
							<dt className={styles.factLabel}>{fact.label}</dt>
							{fact.id === "payment" ? (
								<dd className={styles.payment}>
									<PaymentIcon className={styles.paymentIcon} />
									<span className={styles.price}>{fact.value}</span>
								</dd>
							) : (
								<dd className={fact.id === "price" ? styles.nowrap : styles.factValue}>
									{fact.value}
								</dd>
							)}
						</div>
					))}
				</dl>
			}
			className={styles.choice}
		/>
	);
}
