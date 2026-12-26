import { describe, expect, test } from "bun:test";
import { NATIVE_AI_PROVIDERS, nativeAiProvider, nativeApiKeyProblem } from "./native-ai-provider";

const prefix = nativeAiProvider("openrouter")?.api_key_prefix ?? "";

describe("nativeApiKeyProblem", () => {
	test("only OpenRouter carries a key prefix", () => {
		expect(prefix).not.toBe("");
		expect(
			NATIVE_AI_PROVIDERS.filter((entry) => entry.api_key_prefix).map((entry) => entry.id),
		).toEqual(["openrouter"]);
	});

	test("accepts a whole OpenRouter key, also with space around it", () => {
		expect(nativeApiKeyProblem("openrouter", `${prefix}12345678`)).toBeNull();
		expect(nativeApiKeyProblem("openrouter", `  ${prefix}12345678\n`)).toBeNull();
	});

	test("names what is wrong with an OpenRouter key", () => {
		expect(nativeApiKeyProblem("openrouter", "abc123")).toBe("prefix");
		expect(nativeApiKeyProblem("openrouter", prefix.slice(3))).toBe("prefix");
		expect(nativeApiKeyProblem("openrouter", `${prefix}abcd efgh`)).toBe("whitespace");
		expect(nativeApiKeyProblem("openrouter", `${prefix}abcd\nefgh`)).toBe("whitespace");
		expect(nativeApiKeyProblem("openrouter", `${prefix}abcd\u200befgh`)).toBe("whitespace");
		expect(nativeApiKeyProblem("openrouter", prefix)).toBe("short");
		expect(nativeApiKeyProblem("openrouter", `${prefix}1234567`)).toBe("short");
		expect(nativeApiKeyProblem("openrouter", "   ")).toBe("short");
	});

	test("has no prefix or length rule for the others", () => {
		for (const id of ["anthropic", "openai"]) {
			expect(nativeApiKeyProblem(id, "abc123")).toBeNull();
			expect(nativeApiKeyProblem(id, "abc 123")).toBe("whitespace");
			expect(nativeApiKeyProblem(id, "")).toBe("short");
		}
	});
});
