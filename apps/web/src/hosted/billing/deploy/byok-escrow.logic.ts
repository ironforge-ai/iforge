import { nativeApiKeyProblem } from "@iforge/shared";
import type { AiProviderBindingDraft } from "@/hosted/v2/ai-providers/ai-provider-binding";
import { MANAGED_AI_CHOICE } from "@/hosted/v2/ai-providers/model-binding";
import type { AiProvider } from "@/hosted/v2/ai-providers/types";

// The key handled here is a user secret: nothing in this module logs, stores or
// reports it (no analytics, no console, no storage).

/**
 * Native routing ids the hosted runtime accepts for a key the user brings. This is
 * the escrow route's allow-list (06.4.3-07, narrowed and proven in 06.4.3-08).
 */
export const BYOK_PROVIDER_IDS: readonly string[] = ["anthropic", "openai", "openrouter"];

const DEPLOY_REQUEST_ID_BYTES = 12;

function platformRandom(bytes: Uint8Array): Uint8Array {
	return globalThis.crypto.getRandomValues(bytes);
}

/** `dreq_` plus 24 hex characters: the shape the hosted service mints for a deploy request. */
export function newDeployRequestId(
	random: (bytes: Uint8Array) => Uint8Array = platformRandom,
): string {
	const bytes = random(new Uint8Array(DEPLOY_REQUEST_ID_BYTES));
	return `dreq_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

type ByokProviderShape = Pick<
	AiProvider,
	"auth" | "configuration_mode" | "native_provider" | "native_variant"
>;

/**
 * The native routing id to escrow a key under, or null when this saved provider cannot be
 * used with a key the user brings: ChatGPT/OAuth connections, providers the runtime has no
 * entry for, and anything that is not a native provider.
 */
export function byokProviderId(provider: ByokProviderShape): string | null {
	if (provider.configuration_mode !== "native") return null;
	if (provider.auth.type === "oauth_profile" || provider.auth.type === "agent_profile") return null;
	if (provider.auth.type === "none") return null;
	if (provider.native_variant != null) return null;
	const id = provider.native_provider ?? null;
	return id !== null && BYOK_PROVIDER_IDS.includes(id) ? id : null;
}

type ByokSelection = Pick<AiProviderBindingDraft, "bindingMode" | "primaryProviderChoice"> & {
	providers: readonly AiProvider[];
};

function selectedProvider(selection: ByokSelection): AiProvider | undefined {
	if (selection.bindingMode !== "configured") return undefined;
	if (selection.primaryProviderChoice === MANAGED_AI_CHOICE) return undefined;
	return selection.providers.find(
		(candidate) => candidate.provider_id === selection.primaryProviderChoice,
	);
}

/** The BYOK routing id for the provider currently selected in the wizard, if any. */
export function selectedByokProviderId(selection: ByokSelection): string | null {
	const provider = selectedProvider(selection);
	return provider ? byokProviderId(provider) : null;
}

/** Whether the wizard must escrow a provider key, saved or typed, for this selection. */
export function needsProviderKey(selection: ByokSelection, hosted: boolean): boolean {
	return hosted && selectedByokProviderId(selection) !== null;
}

/** `saved`: iforge stores the key and the server reads it. `typed`: the user pastes it. */
export type ByokKeySource = "saved" | "typed";

/** Where the key to escrow comes from, or null when this selection escrows none. */
export function byokKeySource(selection: ByokSelection, hosted: boolean): ByokKeySource | null {
	if (!needsProviderKey(selection, hosted)) return null;
	const auth = selectedProvider(selection)?.auth;
	// The server reads a managed API key of the default profile, nothing else.
	return auth?.type === "api_key" &&
		auth.source === "managed" &&
		(auth.profile ?? "default") === "default"
		? "saved"
		: "typed";
}

export type ByokAvailabilityIssue = { kind: "delivery"; message: string };

/**
 * Hosted wizard only: a saved provider the escrow cannot take (ChatGPT/OAuth connections, ids
 * the runtime has no entry for) renders unavailable, through the same issue shape the wizard's
 * `providerAvailabilityIssue` returns, so it cannot be selected.
 */
export function byokAvailabilityIssue(
	provider: ByokProviderShape,
	hosted: boolean,
): ByokAvailabilityIssue | null {
	if (!hosted || byokProviderId(provider) !== null) return null;
	return {
		kind: "delivery",
		message: "Can’t be used with your own key yet. Choose another provider.",
	};
}

export const PROVIDER_KEY_MIN_LENGTH = 8;
export const PROVIDER_KEY_MAX_LENGTH = 512;
export const PROVIDER_MODEL_MAX_LENGTH = 300;

/** Mirrors the escrow route body (06.4.3-07): 8 to 512 characters. */
export function isProviderKeyUsable(key: string): boolean {
	const length = key.trim().length;
	return length >= PROVIDER_KEY_MIN_LENGTH && length <= PROVIDER_KEY_MAX_LENGTH;
}

function isProviderModelUsable(model: string): boolean {
	const length = model.trim().length;
	return length >= 1 && length <= PROVIDER_MODEL_MAX_LENGTH;
}

/** Why a typed key cannot be this provider's key, in words that never quote it, else null. */
export function typedKeyProblem(nativeId: string, key: string): string | null {
	const problem =
		nativeApiKeyProblem(nativeId, key) ??
		(key.trim().length < PROVIDER_KEY_MIN_LENGTH ? "short" : null);
	if (problem === "prefix") {
		// OpenRouter is the only provider here whose keys share a prefix.
		return "OpenRouter keys start with sk-or-v1-. Copy the whole key.";
	}
	if (problem === "whitespace") return "The key has a space or a strange character. Copy it again.";
	if (problem === "short") return "The key looks cut off. Copy the whole key.";
	return null;
}

/**
 * The wizard's action-bar reason while a needed model or typed key is missing or wrong, else
 * null. `keyProblem` is what the key field says about a key that is there.
 */
export function byokSubmitBlockingReason({
	keySource,
	model,
	keyUsable,
	keyProblem = null,
}: {
	keySource: ByokKeySource | null;
	model: string;
	keyUsable: boolean;
	keyProblem?: string | null;
}): string | null {
	if (keySource === null) return null;
	if (!isProviderModelUsable(model)) return "Enter a model for this agent.";
	if (keySource === "typed" && !keyUsable) {
		return keyProblem ?? "Enter your API key for this agent.";
	}
	return null;
}

/**
 * The escrow request body. A native saved provider's create carries no primary model (the
 * shared binding leaves it null), so this body is the only channel that gives the runtime its
 * primary model (06.4.3-08 builds `<provider>/<model>` from it).
 */
export function providerKeyEscrowBody({
	providerId,
	apiKey,
	model,
}: {
	providerId: string;
	apiKey: string;
	model: string;
}): { provider_id: string; api_key: string; model: string } {
	return { provider_id: providerId, api_key: apiKey.trim(), model: model.trim() };
}

/**
 * The escrow request body for a key iforge already stores: it names the saved provider, and
 * the server reads the key. The browser never has it.
 */
export function savedKeyEscrowBody({
	savedProviderId,
	model,
}: {
	savedProviderId: string;
	model: string;
}): { saved_provider_id: string; model: string } {
	return { saved_provider_id: savedProviderId, model: model.trim() };
}

/** Name the attempt's deploy request in the deploy config (never the key). */
export function withDeployRequestId<T extends object>(
	config: T,
	deployRequestId: string,
): T & { deploy_request_id: string } {
	return { ...config, deploy_request_id: deployRequestId };
}

export type EscrowOutcome =
	| "already_accepted"
	| "unsupported"
	| "saved_key_unusable"
	| "saved_key_unavailable"
	| "failed";

/**
 * The escrow refused or failed and the submit must stop. Carries the outcome only: the
 * underlying error (and anything it might quote) is dropped, so no key reaches a toast or log.
 */
export class EscrowStopped extends Error {
	constructor(readonly outcome: EscrowOutcome) {
		super(`Provider key escrow stopped the submit (${outcome})`);
		this.name = "EscrowStopped";
	}
}

/**
 * Map an escrow error's problem code to the wizard's reaction. Unknown means failed; with a
 * saved key there is nothing to paste again, so unknown means it could not be read.
 */
export function escrowOutcome(error: unknown, source: ByokKeySource): EscrowOutcome {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? (error as { code: unknown }).code
			: null;
	if (code === "deploy_request_already_accepted") return "already_accepted";
	if (code === "ai_provider_unsupported") return "unsupported";
	if (source === "typed") return "failed";
	if (code === "saved_key_missing" || code === "provider_key_invalid") return "saved_key_unusable";
	return "saved_key_unavailable";
}

const ESCROW_FAILURE_COPY = {
	unsupported: {
		title: "This provider can’t be used with your own key yet",
		description: "Choose a different provider. Nothing was charged.",
	},
	saved_key_unusable: {
		title: "Your saved key can’t be used",
		description: "Save the key again under AI Providers, then deploy. Nothing was charged.",
	},
	saved_key_unavailable: {
		title: "Couldn’t read your saved key",
		description: "Try again in a minute. Nothing was charged.",
	},
	failed: {
		title: "Couldn’t secure your API key",
		description: "Paste it again and retry. Nothing was charged.",
	},
} as const;

/** Fixed toast copy for a stopped escrow. Never interpolates the error or the key. */
export function escrowFailureToast(outcome: Exclude<EscrowOutcome, "already_accepted">): {
	title: string;
	description: string;
} {
	return ESCROW_FAILURE_COPY[outcome];
}

/**
 * Escrow the key, clear it (success or failure), then start the Checkout, Wallet deploy or
 * create. A failed escrow never starts anything.
 */
export async function withEscrowFirst<T>({
	source,
	escrow,
	start,
	clear,
}: {
	source: ByokKeySource;
	escrow: () => Promise<void>;
	start: () => Promise<T>;
	clear: () => void;
}): Promise<T> {
	try {
		await escrow();
	} catch (error) {
		throw new EscrowStopped(escrowOutcome(error, source));
	} finally {
		clear();
	}
	return start();
}
