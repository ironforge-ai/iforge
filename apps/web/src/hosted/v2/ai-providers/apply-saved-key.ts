import {
	type AgentIdentityInput,
	agentDisplayName,
	agentTypeLabel,
	isHostedDeploymentVisible,
	MANAGED_PROVIDER_ID,
} from "@iforge/shared/view";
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
	/** The name the owner knows it by, with what tells it apart from another of that name. */
	name: string;
	runtime: "openclaw" | "hermes";
	stopped: boolean;
	/** It uses the provider, but no change can be sent to it yet. */
	creating: boolean;
	/** As listed: the change is sent with it, without another read. */
	resourceVersion: string;
};

/** An agent as `GET /v1/agents` answers it: where a name the owner gave is kept. */
type NamedAgent = AgentIdentityInput & { id: string };

/** The owner's hosted agents, from the two lists the dashboard reads. */
export type HostedAgents = {
	deployments: readonly HostedDeployment[];
	agents: readonly NamedAgent[];
};

/**
 * What the two reads tell, or null while that is not yet known. Without the agents list the
 * deployments' own names are used.
 */
export function knownHostedAgents(
	deployments: { data: readonly HostedDeployment[] | undefined },
	agents: { data: readonly NamedAgent[] | undefined; isPending: boolean },
): HostedAgents | null {
	if (!deployments.data || agents.isPending) return null;
	return { deployments: deployments.data, agents: agents.data ?? [] };
}

function usesProvider(deployment: HostedDeployment, providerId: string): boolean {
	const kind = runtimeAiProviderAuthKind(deployment);
	if (kind === "managed") return providerId === MANAGED_PROVIDER_ID;
	return (
		(kind === "api_key" || kind === "codex_oauth") &&
		deployment.resource.spec.runtime_configuration.providers.some(
			(provider) => provider.provider_id === providerId,
		)
	);
}

/**
 * The owner's agents that run on this provider, one that is being created included and one that
 * is being deleted not. Two agents of one name are told apart by their runtime, and by the end
 * of their deployment's id when that is the same too, whichever provider each is on.
 */
export function agentsOnProvider(
	deployments: readonly HostedDeployment[],
	providerId: string,
	agents: readonly NamedAgent[] = [],
): AgentUsingProvider[] {
	const records = new Map(agents.map((agent) => [agent.id.toLowerCase(), agent]));
	const all = deployments.filter(isHostedDeploymentVisible).map((deployment) => {
		const runtime = deploymentRuntime(deployment);
		const name = agentDisplayName(
			records.get(deployment.agent_id.toLowerCase()) ?? {
				default_name: deployment.resource.name,
				agent_type: runtime,
			},
		);
		return { deployment, runtime, name };
	});
	return all.flatMap(({ deployment, runtime, name }) => {
		if (!usesProvider(deployment, providerId)) return [];
		const { id, metadata } = deployment.resource;
		const namesakes = all.filter((other) => other.name === name);
		const twins = namesakes.filter((other) => other.runtime === runtime);
		const type = agentTypeLabel(runtime);
		const mark = twins.length > 1 ? `${type}, ${id.slice(-4)}` : type;
		const status = deploymentStatusFromResource(deployment.resource.status).kind;
		return [
			{
				id,
				name: namesakes.length > 1 ? `${name} (${mark})` : name,
				runtime,
				stopped: status === "stopped",
				creating: status === "creating",
				resourceVersion: metadata.resourceVersion,
			},
		];
	});
}

/** The line on a provider's card, or null while the agents are not known. */
export function usedByLine(known: HostedAgents | null, providerId: string): string | null {
	if (!known) return null;
	const agents = agentsOnProvider(known.deployments, providerId, known.agents);
	return agents.length ? `Used by ${names(agents)}.` : "No Cloud Agent uses this.";
}

/** The agents a saved provider's new key can be sent to now. */
export function agentsUsingProvider(
	deployments: readonly HostedDeployment[],
	providerId: string,
	agents?: readonly NamedAgent[],
): AgentUsingProvider[] {
	return agentsOnProvider(deployments, providerId, agents).filter((agent) => !agent.creating);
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

const NO_AGENT = "No Cloud Agent uses this provider.";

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

// No change can be sent to an agent that is being created, and the key it started with may be the
// one before this.
function creatingSentence(agents: readonly AgentUsingProvider[]): string | undefined {
	const creating = agents.filter((agent) => agent.creating);
	if (!creating.length) return undefined;
	const [verb, them] = creating.length === 1 ? ["is", "it"] : ["are", "each"];
	return `${names(creating)} ${verb} still being created: open ${them} when it is ready and choose Apply again.`;
}

/** Under the key field, before it is saved: which agents get it and what that does to them. */
export function beforeSaveNotice(agents: readonly AgentUsingProvider[]): string {
	if (!agents.length) return NO_AGENT;
	const reached = agents.filter((agent) => !agent.creating);
	const sends = reached.length ? `Saving sends the new key to ${names(reached)}.` : undefined;
	return [sends, restartSentence(reached), creatingSentence(agents)].filter(Boolean).join(" ");
}

// The browser sends the changes: until each was answered, closing the page can lose one.
const KEEP_OPEN = "Keep this page open until this is done.";

function applyingMessage(agents: readonly AgentUsingProvider[], sending: boolean): Message {
	const restart = restartSentence(agents);
	const wait = "This can take a few minutes.";
	if (agents.length > 1) {
		const note = sending ? [restart, KEEP_OPEN].filter(Boolean).join(" ") : (restart ?? wait);
		return [`Key saved. Applying it to ${names(agents)}.`, note];
	}
	return restart
		? [`Key saved. ${restart}`, sending ? KEEP_OPEN : `Applying it now. ${wait}`]
		: [`Key saved. Applying it to ${names(agents)}…`, sending ? KEEP_OPEN : wait];
}

function usesItFrom(agents: readonly AgentUsingProvider[]): string {
	const running = agents.filter((agent) => !agent.stopped);
	const stopped = agents.filter((agent) => agent.stopped);
	return [
		running.length ? `${names(running)} will use it from the next message.` : null,
		stopped.length ? `${names(stopped)} will use it when you start it.` : null,
	]
		.filter(Boolean)
		.join(" ");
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
		if (applied.length) notes.push(usesItFrom(applied));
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
	named,
	onAccepted,
}: {
	client: ChangeClient & Pick<BillingClient, "listDeployments">;
	providerId: string;
	notify: KeyNotify;
	/** A list read started before the save, so the changes go out as soon as it is done. */
	listed?: Promise<HostedDeployment[]>;
	/** The agents the page already has: for a missing one its deployment's name is used. */
	named?: readonly NamedAgent[];
	onAccepted?: Parameters<typeof sendProviderChange>[0]["onAccepted"];
}): Promise<void> {
	notify.loading("Key saved. Checking which agents use it…", KEEP_OPEN);
	let deployments: HostedDeployment[];
	try {
		// Read now, not from the cache: an agent made a minute ago counts too.
		const early = await listed?.catch(() => null);
		deployments = early ?? (await client.listDeployments());
	} catch {
		notify.error(
			"Key saved, but iforge couldn’t check which agents use it.",
			"Open each agent that uses this provider and choose Apply again.",
		);
		return;
	}
	const agents = agentsUsingProvider(deployments, providerId, named);
	const creating = creatingSentence(agentsOnProvider(deployments, providerId, named));
	if (!agents.length) {
		if (creating) notify.warning(`Key saved. ${creating}`);
		else notify.success(`Key saved. ${NO_AGENT}`);
		return;
	}
	notify.loading(...applyingMessage(agents, true));
	const [kind, title, note] = resultMessage(
		await applySavedKey({
			client,
			agents,
			providerId,
			onAccepted,
			onAllSent: () => notify.loading(...applyingMessage(agents, false)),
		}),
	);
	notify[kind](title, [note, creating].filter(Boolean).join(" ") || undefined);
}
