import type { AiProviderApiMode, AiProviderType } from "./ai-provider";
import routing from "./native-ai-providers.json";

// Verified against OpenClaw 53ff0867 and Hermes 96663732. This is auth/routing
// metadata only: catalogs and model selection belong to the native runtime.
export type NativeAiProvider = Omit<(typeof routing)[number], "type" | "api_mode"> & {
	type: AiProviderType;
	api_mode: AiProviderApiMode;
	api_key_prefix?: string;
};

function checkedRouting(
	entry: Omit<NativeAiProvider, "type" | "api_mode"> & { type: string; api_mode: string },
): NativeAiProvider {
	const { type, api_mode } = entry;
	if (
		type !== "openai" &&
		type !== "anthropic" &&
		type !== "openrouter" &&
		type !== "gemini" &&
		type !== "mistral" &&
		type !== "custom_openai_compatible"
	) {
		throw new Error(`Invalid native provider type: ${type}`);
	}
	if (
		api_mode !== "openai_chat" &&
		api_mode !== "openai_responses" &&
		api_mode !== "anthropic_messages" &&
		api_mode !== "google_generate_content"
	) {
		throw new Error(`Invalid native provider API mode: ${api_mode}`);
	}
	return { ...entry, type, api_mode };
}

export const NATIVE_AI_PROVIDERS: readonly NativeAiProvider[] = routing.map(checkedRouting);

export function nativeAiProvider(
	identity: string | null | undefined,
	variant?: string | null,
): NativeAiProvider | undefined {
	return NATIVE_AI_PROVIDERS.find(
		(entry) => entry.id === identity && (variant == null || entry.variant === variant),
	);
}

export type NativeApiKeyProblem = "prefix" | "whitespace" | "short";

/**
 * What is wrong with a typed key for a first-party provider, or null. Space around the key is
 * ignored. The API holds the same rule (`ai_provider_key_shape.py`); do not use this for a
 * custom base URL, which has no rule.
 */
export function nativeApiKeyProblem(providerId: string, key: string): NativeApiKeyProblem | null {
	const typed = key.trim();
	if (typed === "") return "short";
	// Visible ASCII only: anything else is a copying mistake and cannot go in a header.
	if (!/^[\x21-\x7e]+$/.test(typed)) return "whitespace";
	const prefix = nativeAiProvider(providerId)?.api_key_prefix;
	if (!prefix) return null;
	if (!typed.startsWith(prefix)) return "prefix";
	return typed.length < prefix.length + 8 ? "short" : null;
}

export function nativeAiProviderForRuntime(
	runtime: "openclaw" | "hermes",
	identity: string,
	baseUrl: string,
	codexOAuth = false,
): NativeAiProvider | undefined {
	return NATIVE_AI_PROVIDERS.map((entry) => nativeAiProviderRuntime(entry, runtime)).find(
		(entry) =>
			entry[runtime].provider === identity &&
			entry.base_url === baseUrl.replace(/\/+$/, "") &&
			(entry.id === "openai-codex") === codexOAuth,
	);
}

export function nativeAiProviderRuntime(
	entry: NativeAiProvider,
	runtime: "openclaw" | "hermes",
): NativeAiProvider {
	// Native runtimes may use different official protocols for the same plan.
	const { type, base_url, api_mode } = { ...entry, ...entry[runtime] };
	return checkedRouting({ ...entry, type, base_url, api_mode });
}
