import type { DeploymentUpdateRequest, HostedDeployment } from "@/hosted/billing/contracts";
import { type ProviderChangeOutcome, sameProviderUpdate } from "./apply-saved-key";

// The rules of an agent's AI provider tab for a saved provider whose key iforge applies.

export const KEY_NOT_APPLIED_NOTICE = "The last AI key change did not reach this agent.";
export const KEY_STAYS_NOTICE =
	"This agent keeps using its current key, so you need a new agent for this.";
export const HERMES_RESTART_NOTICE =
	"This agent restarts for a moment when you save. A reply in progress may be cut off.";
export const HERMES_NEW_CHAT_NOTICE =
	"Start a new chat to use it. Chats that are already open keep their old model, and stop working if you changed the provider.";

/**
 * Why an agent on a saved key cannot be given this choice, or null. The compute service applies
 * only a saved key to a running agent: anything else would be recorded and never reach it.
 */
export function keyStaysNotice({
	runsOnSavedKey,
	target,
}: {
	runsOnSavedKey: boolean;
	target: "managed" | "unmanaged" | "codex_oauth" | "api_key";
}): string | null {
	return runsOnSavedKey && target !== "api_key" ? KEY_STAYS_NOTICE : null;
}

/** True while the newest finished key change of this deployment is one that failed. */
export function providerKeyNotApplied(deployment: HostedDeployment): boolean {
	return (deployment.resource.status?.conditions ?? []).some(
		(condition) =>
			condition.type === "Degraded" &&
			condition.status === "True" &&
			condition.reason === "ProviderKeyNotApplied",
	);
}

/** The model the agent has for this provider, or "" when iforge does not know one. */
export function knownModel(
	configuration: HostedDeployment["resource"]["spec"]["runtime_configuration"],
	providerId: string,
): string {
	const primary = configuration.primary_model;
	return primary?.provider_id === providerId ? primary.model : "";
}

type SavedChoice = {
	/** The saved provider chosen on the tab. */
	providerId: string;
	/** What stands in the model field. */
	model: string;
	/** The saved provider the agent runs on now, if it runs on one. */
	currentProviderId: string | null;
	currentModel: string;
};

/** Whether the choice differs from what the agent has. An empty model keeps the agent's. */
export function hostedSavedProviderDirty({
	providerId,
	model,
	currentProviderId,
	currentModel,
}: SavedChoice): boolean {
	if (providerId !== currentProviderId) return true;
	return model.trim() !== "" && model.trim() !== currentModel;
}

/** The body to save the choice with, or why it cannot be saved. */
export function hostedSavedProviderUpdate({
	providerLabel,
	...choice
}: SavedChoice & { providerLabel?: string }):
	| { update: DeploymentUpdateRequest; reason: null }
	| { update: null; reason: string } {
	const { providerId, currentProviderId } = choice;
	const model = choice.model.trim();
	if (providerId !== currentProviderId && !model) {
		return { update: null, reason: `Enter a model for ${providerLabel ?? providerId}.` };
	}
	const update = sameProviderUpdate(providerId);
	return {
		update: hostedSavedProviderDirty(choice)
			? { ...update, primary_model: { provider_id: providerId, model } }
			: update,
		reason: null,
	};
}

/** What a Hermes owner is told before and after a change. OpenClaw needs neither line. */
export function hermesNotices({
	runtime,
	stopped,
	savedProvider,
	changes,
}: {
	runtime: "openclaw" | "hermes";
	stopped: boolean;
	/** A saved provider is chosen: only that reaches the runtime. */
	savedProvider: boolean;
	/** The provider or the model changes, not only the key. */
	changes: boolean;
}): string[] {
	if (runtime !== "hermes" || !savedProvider) return [];
	return [
		...(stopped ? [] : [HERMES_RESTART_NOTICE]),
		...(changes ? [HERMES_NEW_CHAT_NOTICE] : []),
	];
}

/** A change sent from this tab: on its way, being applied, or finished. */
export type ProviderChangeState =
	| { phase: "sending" | "applying" }
	| { phase: "done"; outcome: ProviderChangeOutcome };

export type ProviderApplyStatus = { tone: "busy" | "done" | "problem"; text: string };

/** The line under the buttons. "Applied" needs the operation's word and a read that agrees. */
export function providerApplyStatus({
	change,
	updating,
	notApplied,
	stopped,
	edited = false,
}: {
	change: ProviderChangeState | null;
	updating: boolean;
	notApplied: boolean;
	stopped: boolean;
	/** The tab holds a choice that is not saved. */
	edited?: boolean;
}): ProviderApplyStatus | null {
	if (change?.phase === "sending") return { tone: "busy", text: "Saving…" };
	if (change?.phase === "applying") {
		return {
			tone: "busy",
			text: "Saved. Being applied to this agent. This can take a few minutes.",
		};
	}
	if (updating) {
		return { tone: "busy", text: "This agent is being updated. Wait until it finishes." };
	}
	if (change?.phase !== "done") return null;
	const { outcome } = change;
	if (outcome.kind === "refused") {
		return { tone: "problem", text: `Couldn’t apply it. ${outcome.reason}` };
	}
	if (outcome.kind === "unconfirmed") {
		return {
			tone: "problem",
			text: "iforge can’t confirm yet that the agent has it. Check again in a few minutes.",
		};
	}
	// The notice at the top already says it did not land.
	if (notApplied) return null;
	if (outcome.kind === "failed") {
		return { tone: "problem", text: "Couldn’t apply it. Tap Apply again to try once more." };
	}
	// "These settings" would name the edit, which the agent does not have.
	if (edited) return null;
	return {
		tone: "done",
		text: `Applied. The agent uses these settings ${stopped ? "when you start it" : "from the next message"}.`,
	};
}
