import { nativeApiKeyProblem } from "@iforge/shared";

export {
	type AuthMethod,
	authFor,
	connectionProviderPatch,
	customProviderRuntimeEnv,
	type DerivedProviderFields,
	derivedProviderFields,
	type ProviderFormIdentity,
	providerEditOperation,
	providerFormIdentity,
	providerListAllowsSubmit,
	providerSettingsPatch,
} from "@iforge/shared/api";

/**
 * Why a typed key cannot be this native provider's key, in words that never quote it, else null.
 * A custom base url has no native provider and no rule; an empty field keeps the saved key.
 */
export function apiKeyProblemText({
	nativeProvider,
	apiKey,
}: {
	nativeProvider: string | null;
	apiKey: string;
}): string | null {
	if (!nativeProvider || !apiKey.trim()) return null;
	switch (nativeApiKeyProblem(nativeProvider, apiKey)) {
		case "prefix":
			// OpenRouter is the only provider whose keys share a prefix.
			return "OpenRouter keys start with sk-or-v1-. Copy the whole key and try again.";
		case "whitespace":
			return `This key has a ${/\s/.test(apiKey.trim()) ? "space" : "strange character"} in it. Copy the whole key and try again.`;
		case "short":
			return "This key looks cut off. Copy the whole key and try again.";
		default:
			return null;
	}
}
