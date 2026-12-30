import type { HostedDeployPlan } from "@iforge/shared/api";
import { deployWizardClasses } from "@iforge/shared/ui";
import {
	type COMPUTE_TIERS,
	computeTierLabel,
	deployFormCopy,
	noComputePlansCopy,
	offeredTiers,
	withdrawnTier,
} from "@iforge/shared/view";
import type { ReactNode } from "react";
import { ActionButton } from "@/components/dashboard/controls";
import { EmptyState } from "@/components/empty-state";
import { WebText } from "@/components/ui/web-layout";

/** The choices of a new subscription, once the catalog has answered with a tier to sell. */
export function ComputeCatalogGate({
	plans,
	chosenTier = null,
	reloading,
	onReload,
	children,
}: {
	plans: readonly HostedDeployPlan[] | undefined;
	/** The tier the owner has picked, on a form where one is picked. */
	chosenTier?: keyof typeof COMPUTE_TIERS | null;
	reloading: boolean;
	onReload: () => void;
	children: ReactNode;
}) {
	// Loading and a failed load are the form's to say.
	if (!plans) return null;
	const gone = withdrawnTier(plans, chosenTier);
	if (offeredTiers(plans).length > 0)
		return (
			<>
				{gone ? (
					<WebText recipe={deployWizardClasses.error} accessibilityRole="alert">
						{deployFormCopy.tierWithdrawn(computeTierLabel(gone))}
					</WebText>
				) : null}
				{children}
			</>
		);
	return (
		<EmptyState
			variant="inset"
			title={noComputePlansCopy.title}
			description={noComputePlansCopy.description}
			action={
				<ActionButton label={noComputePlansCopy.reload} disabled={reloading} onPress={onReload} />
			}
		/>
	);
}
