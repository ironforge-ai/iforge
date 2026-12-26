import { agentDisplayName } from "@iforge/shared/view";
import type { BillingClient } from "@/hosted/billing/billing-client";
import type { DeploymentUpdateRequest, HostedDeployment } from "@/hosted/billing/contracts";
import { byokProviderId } from "@/hosted/billing/deploy/byok-escrow.logic";
import {
	BillingApiError,
	BillingNetworkError,
	billingErrorDetail,
	DeploymentConflictError,
} from "@/hosted/billing/errors";
import { newIdempotencyKey } from "@/hosted/billing/idempotency";
import { deploymentMutationErrorMessage } from "@/hosted/deployment-failure";
import { deploymentStatusFromResource } from "@/hosted/deployment-status";
import { deploymentRuntime, runtimeAiProviderAuthKind } from "@/hosted/runtimes";
import type { AiProvider } from "@/hosted/v2/ai-providers/types";

// A key saved in iforge reaches an agent only when its deployment is told to apply it. Nothing
// here takes or holds a key: an update names the saved provider and the server reads the key.

type ChangeClient = Pick<BillingClient, "updateDeployment" | "waitForDeploymentOperation">;

/** The body that applies a saved provider's key, with the model the agent already has. */
export function sameProviderUpdate(providerId: string): DeploymentUpdateRequest {
	return {
		ai_provider_auth_kind: "api_key",
		ai_provider_id: providerId,
		provider_ids: [providerId],
	};
}

const REFUSALS: ReadonlyMap<unknown, string> = new Map([
	["saved_key_missing", "iforge has no saved key for this provider. Save it under AI Providers."],
	[
		"ai_provider_unsupported",
		"This provider can’t be used with your own key on a hosted agent. Choose another one.",
	],
	[
		"provider_key_invalid",
		"The saved key doesn’t fit this provider. Copy the whole key and save it again.",
	],
	["saved_key_unavailable", "iforge couldn’t read your saved key just now. Try again in a minute."],
	["ai_provider_model_required", "Enter a model for this provider, then save."],
]);

/** One sentence for a refusal of a saved provider's change, or null for any other error. */
export function providerChangeRefusal(error: unknown): string | null {
	const cause = error instanceof DeploymentConflictError ? error.cause : error;
	return REFUSALS.get(billingErrorDetail(cause)?.code) ?? null;
}

/**
 * `applied` and `failed` are the finished operation's word. `refused` changed nothing.
 * `unconfirmed` may still land: it is never shown as either.
 */
export type ProviderChangeOutcome =
	| { kind: "applied" }
	| { kind: "failed" }
	| { kind: "unconfirmed" }
	| { kind: "refused"; reason: string };

// The request may have been accepted although no answer says so.
function mayHaveBeenAccepted(error: unknown): boolean {
	if (error instanceof BillingNetworkError) return true;
	return (
		error instanceof BillingApiError && error.status >= 500 && providerChangeRefusal(error) === null
	);
}

/** Send one change under an idempotency key of its own and wait for the agent's answer. */
export async function sendProviderChange({
	client,
	deploymentId,
	update,
	sendOptions,
	onAnswered,
	onAccepted,
}: {
	client: ChangeClient;
	deploymentId: string;
	update: DeploymentUpdateRequest;
	sendOptions?: Parameters<ChangeClient["updateDeployment"]>[3];
	/** The request was answered, either way: the page is no longer needed to send it. */
	onAnswered?: () => void;
	onAccepted?: (accepted: Awaited<ReturnType<ChangeClient["updateDeployment"]>>) => void;
}): Promise<ProviderChangeOutcome> {
	let accepted: Awaited<ReturnType<ChangeClient["updateDeployment"]>>;
	try {
		accepted = await client.updateDeployment(
			deploymentId,
			update,
			// Never derived from the body: the same body after a new key is a new change.
			newIdempotencyKey("ai-key-apply"),
			sendOptions,
		);
		onAnswered?.();
	} catch (error) {
		onAnswered?.();
		if (mayHaveBeenAccepted(error)) return { kind: "unconfirmed" };
		return {
			kind: "refused",
			reason: providerChangeRefusal(error) ?? deploymentMutationErrorMessage(error),
		};
	}
	onAccepted?.(accepted);
	const finished = await client
		.waitForDeploymentOperation(accepted.operation.name)
		.catch(() => null);
	if (!finished) return { kind: "unconfirmed" };
	return { kind: finished.error ? "failed" : "applied" };
}

export type AgentUsingProvider = {
	id: string;
	name: string;
	runtime: "openclaw" | "hermes";
	stopped: boolean;
	/** As listed: the change is sent with it, without another read. */
	resourceVersion: string;
};

const NOT_CHANGEABLE: ReadonlySet<string> = new Set(["creating", "deleting", "deleted"]);

/** The owner's agents that run on this saved provider's key. */
export function agentsUsingProvider(
	deployments: readonly HostedDeployment[],
	providerId: string,
): AgentUsingProvider[] {
	return deployments.flatMap((deployment) => {
		const status = deploymentStatusFromResource(deployment.resource.status).kind;
		const runtime = deploymentRuntime(deployment);
		const bound =
			runtimeAiProviderAuthKind(deployment, runtime) === "api_key" &&
			deployment.resource.spec.runtime_configuration.providers.some(
				(provider) => provider.provider_id === providerId,
			);
		if (!bound || NOT_CHANGEABLE.has(status)) return [];
		const name = agentDisplayName({
			default_name: deployment.resource.name,
			agent_type: runtime,
		});
		const { id, metadata } = deployment.resource;
		const stopped = status === "stopped";
		return [{ id, name, runtime, stopped, resourceVersion: metadata.resourceVersion }];
	});
}

export type ApplySavedKeyResult = {
	applied: AgentUsingProvider[];
	failed: { agent: AgentUsingProvider; reason: string | null }[];
	unconfirmed: AgentUsingProvider[];
};

/** Tell every agent to take the provider's newest saved key, and wait for each answer. */
export async function applySavedKey({
	client,
	agents,
	providerId,
	onAllSent,
	onAccepted,
}: {
	client: ChangeClient;
	agents: readonly AgentUsingProvider[];
	providerId: string;
	/** Every request was answered; what is left happens without this page. */
	onAllSent?: () => void;
	onAccepted?: Parameters<typeof sendProviderChange>[0]["onAccepted"];
}): Promise<ApplySavedKeyResult> {
	let unsent = agents.length;
	const onAnswered = () => {
		unsent -= 1;
		if (unsent === 0) onAllSent?.();
	};
	const outcomes = await Promise.all(
		agents.map(async (agent) => ({
			agent,
			outcome: await sendProviderChange({
				client,
				deploymentId: agent.id,
				update: sameProviderUpdate(providerId),
				sendOptions: { resourceVersion: agent.resourceVersion, keepalive: true },
				onAnswered,
				onAccepted,
			}),
		})),
	);
	const result: ApplySavedKeyResult = { applied: [], failed: [], unconfirmed: [] };
	for (const { agent, outcome } of outcomes) {
		if (outcome.kind === "applied") result.applied.push(agent);
		else if (outcome.kind === "unconfirmed") result.unconfirmed.push(agent);
		else {
			result.failed.push({ agent, reason: outcome.kind === "refused" ? outcome.reason : null });
		}
	}
	return result;
}

/**
 * The provider whose agents need the new key, or null: only a replaced key of a provider a
 * hosted agent can use with a key the owner brings.
 */
export function providerIdToApply({
	replacedKey,
	provider,
	hosted,
}: {
	replacedKey: boolean;
	provider: AiProvider;
	hosted: boolean;
}): string | null {
	return hosted && replacedKey && byokProviderId(provider) !== null ? provider.provider_id : null;
}

/** Where the states of one key save are shown: each call replaces the one before it. */
export type KeyNotify = Record<
	"loading" | "success" | "warning" | "error",
	(title: string, description?: string) => void
>;

type Message = [title: string, description?: string];

function names(agents: readonly AgentUsingProvider[]): string {
	const list = agents.map((agent) => agent.name);
	const last = list.pop() ?? "";
	return list.length ? `${list.join(", ")} and ${last}` : last;
}

// A running Hermes restarts to take a key; a stopped one and OpenClaw do not.
function restarting(agents: readonly AgentUsingProvider[]): AgentUsingProvider[] {
	return agents.filter((agent) => agent.runtime === "hermes" && !agent.stopped);
}

function restartSentence(agents: readonly AgentUsingProvider[]): string | undefined {
	const hermes = restarting(agents);
	if (!hermes.length) return undefined;
	const who = hermes.length === 1 ? `${hermes[0]?.name} restarts` : "Hermes agents restart";
	return `${who} for a moment to use it. A reply in progress may be cut off.`;
}

/** Under the key field, before it is saved: which agents get it and what that does to them. */
export function beforeSaveNotice(agents: readonly AgentUsingProvider[]): string | null {
	if (!agents.length) return null;
	const restart = restartSentence(agents);
	return `Saving sends the new key to ${names(agents)}.${restart ? ` ${restart}` : ""}`;
}

// The browser sends the changes: until each was answered, closing the page can lose one.
const KEEP_OPEN = "Keep this page open until this is done.";

function applyingMessage(agents: readonly AgentUsingProvider[], sending: boolean): Message {
	const restart = restartSentence(agents);
	const wait = "This can take a few minutes.";
	if (agents.length > 1) {
		const note = sending ? [restart, KEEP_OPEN].filter(Boolean).join(" ") : (restart ?? wait);
		return [`Key saved. Applying it to ${agents.length} agents.`, note];
	}
	return restart
		? [`Key saved. ${restart}`, sending ? KEEP_OPEN : `Applying it now. ${wait}`]
		: [`Key saved. Applying it to ${names(agents)}…`, sending ? KEEP_OPEN : wait];
}

function usesItFrom(agents: readonly AgentUsingProvider[]): string {
	const [only] = agents;
	if (agents.length === 1 && only) {
		return `${only.name} will use it ${only.stopped ? "when you start it" : "from the next message"}.`;
	}
	return `All ${agents.length} agents will use it from the next message.`;
}

function resultMessage({
	applied,
	failed,
	unconfirmed,
}: ApplySavedKeyResult): [keyof KeyNotify, ...Message] {
	if (failed.length) {
		const stuck = failed.map((item) => item.agent);
		const notes = failed.flatMap((item) =>
			item.reason ? [`${item.agent.name}: ${item.reason}`] : [],
		);
		if (applied.length) notes.push(`${names(applied)} will use it from the next message.`);
		if (unconfirmed.length) notes.push(`Still waiting for ${names(unconfirmed)}.`);
		return [
			"error",
			`Key saved, but ${names(stuck)} still ${stuck.length === 1 ? "uses" : "use"} the old key. Open the agent and choose Apply again.`,
			notes.join(" ") || undefined,
		];
	}
	if (unconfirmed.length) {
		return [
			"warning",
			`Key saved, but iforge can’t confirm yet that ${names(unconfirmed)} ${unconfirmed.length === 1 ? "has" : "have"} it.`,
			"Open the agent to check, or choose Apply again there.",
		];
	}
	const restarted = restarting(applied).length
		? "It restarted for a moment, so a reply in progress may have been cut off."
		: undefined;
	return ["success", `Key saved. ${usesItFrom(applied)}`, restarted];
}

/**
 * After a new key was saved: send it on to the owner's agents and say where it got to. Success
 * is said only once every agent's operation has finished without an error.
 */
export async function sendSavedKeyToAgents({
	client,
	providerId,
	notify,
	listed,
	onAccepted,
}: {
	client: ChangeClient & Pick<BillingClient, "listDeployments">;
	providerId: string;
	notify: KeyNotify;
	/** A list read started before the save, so the changes go out as soon as it is done. */
	listed?: Promise<HostedDeployment[]>;
	onAccepted?: Parameters<typeof sendProviderChange>[0]["onAccepted"];
}): Promise<void> {
	notify.loading("Key saved. Checking which agents use it…", KEEP_OPEN);
	let agents: AgentUsingProvider[];
	try {
		// Read now, not from the cache: an agent made a minute ago counts too.
		const early = await listed?.catch(() => null);
		agents = agentsUsingProvider(early ?? (await client.listDeployments()), providerId);
	} catch {
		notify.error(
			"Key saved, but iforge couldn’t check which agents use it.",
			"Open each agent that uses this provider and choose Apply again.",
		);
		return;
	}
	if (!agents.length) {
		notify.success("Provider updated");
		return;
	}
	notify.loading(...applyingMessage(agents, true));
	const [kind, ...message] = resultMessage(
		await applySavedKey({
			client,
			agents,
			providerId,
			onAccepted,
			onAllSent: () => notify.loading(...applyingMessage(agents, false)),
		}),
	);
	notify[kind](...message);
}
