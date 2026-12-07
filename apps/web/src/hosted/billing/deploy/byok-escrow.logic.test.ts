import { describe, expect, test } from "bun:test";
import {
	BYOK_PROVIDER_IDS,
	byokAvailabilityIssue,
	byokProviderId,
	byokSubmitBlockingReason,
	EscrowStopped,
	escrowFailureToast,
	escrowOutcome,
	isProviderKeyUsable,
	needsProviderKey,
	newDeployRequestId,
	providerKeyEscrowBody,
	withDeployRequestId,
	withEscrowFirst,
} from "@/hosted/billing/deploy/byok-escrow.logic";
import { buildAiBindingFields } from "@/hosted/v2/ai-providers/ai-provider-binding";
import { MANAGED_AI_CHOICE } from "@/hosted/v2/ai-providers/model-binding";
import type { AiProvider } from "@/hosted/v2/ai-providers/types";

const base = {
	id: "row-openai",
	provider_id: "openai-main",
	scope: "user",
	configuration_mode: "native",
	native_provider: "openai",
	native_variant: null,
	type: "openai",
	label: "OpenAI",
	base_url: "https://api.openai.com/v1",
	models: [],
	api_mode: "openai_responses",
	auth: { type: "api_key", source: "managed" },
	usable: true,
	readiness: {
		credential_material: "available",
		runtime_compatibility: { openclaw: true, hermes: true, codex: true },
		deployable: true,
		endpoint_reachability: "not_tested",
		inference_verification: "not_tested",
	},
	managed_by: "user",
	runtime_env_name: "OPENAI_API_KEY",
	capabilities: null,
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
} satisfies AiProvider;

function provider(overrides: Partial<AiProvider>): AiProvider {
	return { ...base, ...overrides } as AiProvider;
}

describe("newDeployRequestId", () => {
	test("is dreq_ plus 24 hex characters and deterministic for a fixed source", () => {
		const fixed = (bytes: Uint8Array) => {
			for (let index = 0; index < bytes.length; index += 1) bytes[index] = index + 10;
			return bytes;
		};
		const id = newDeployRequestId(fixed);
		expect(id).toMatch(/^dreq_[0-9a-f]{24}$/);
		expect(id).toBe("dreq_0a0b0c0d0e0f101112131415");
		expect(newDeployRequestId(fixed)).toBe(id);
	});

	test("two ids from the platform source differ", () => {
		expect(newDeployRequestId()).not.toBe(newDeployRequestId());
		expect(newDeployRequestId()).toMatch(/^dreq_[0-9a-f]{24}$/);
	});
});

describe("byokProviderId", () => {
	test("is the native routing id for a saved api_key provider the escrow route supports", () => {
		expect([...BYOK_PROVIDER_IDS].sort()).toEqual(["anthropic", "openai", "openrouter"]);
		expect(byokProviderId(provider({}))).toBe("openai");
		expect(byokProviderId(provider({ native_provider: "anthropic", type: "anthropic" }))).toBe(
			"anthropic",
		);
		expect(byokProviderId(provider({ native_provider: "openrouter", type: "openrouter" }))).toBe(
			"openrouter",
		);
		expect(byokProviderId(provider({ auth: { type: "secret_ref" } as AiProvider["auth"] }))).toBe(
			"openai",
		);
	});

	test("is null for codex_oauth, an unsupported id, a non-native provider or no credential", () => {
		expect(
			byokProviderId(provider({ auth: { type: "oauth_profile" } as AiProvider["auth"] })),
		).toBeNull();
		expect(
			byokProviderId(provider({ auth: { type: "agent_profile" } as AiProvider["auth"] })),
		).toBeNull();
		expect(byokProviderId(provider({ native_provider: "openai-codex" }))).toBeNull();
		expect(byokProviderId(provider({ native_provider: "gemini", type: "gemini" }))).toBeNull();
		expect(byokProviderId(provider({ native_provider: "groq" }))).toBeNull();
		expect(byokProviderId(provider({ native_provider: null }))).toBeNull();
		expect(byokProviderId(provider({ configuration_mode: "custom" }))).toBeNull();
		expect(byokProviderId(provider({ configuration_mode: "catalog" }))).toBeNull();
		expect(byokProviderId(provider({ configuration_mode: "connection" }))).toBeNull();
		expect(byokProviderId(provider({ auth: { type: "none" } as AiProvider["auth"] }))).toBeNull();
	});
});

describe("needsProviderKey", () => {
	const providers = [provider({})];

	test("is true only for a hosted build with a BYOK-supported saved provider selected", () => {
		const selection = {
			bindingMode: "configured",
			primaryProviderChoice: "openai-main",
			providers,
		} as const;
		expect(needsProviderKey(selection, true)).toBe(true);
		expect(needsProviderKey(selection, false)).toBe(false);
	});

	test("is false for managed, unmanaged, an unsupported provider or an unknown choice", () => {
		expect(
			needsProviderKey(
				{ bindingMode: "configured", primaryProviderChoice: MANAGED_AI_CHOICE, providers },
				true,
			),
		).toBe(false);
		expect(
			needsProviderKey(
				{ bindingMode: "unmanaged", primaryProviderChoice: "openai-main", providers },
				true,
			),
		).toBe(false);
		expect(
			needsProviderKey(
				{
					bindingMode: "configured",
					primaryProviderChoice: "openai-main",
					providers: [provider({ native_provider: "openai-codex" })],
				},
				true,
			),
		).toBe(false);
		expect(
			needsProviderKey(
				{ bindingMode: "configured", primaryProviderChoice: "gone", providers },
				true,
			),
		).toBe(false);
	});
});

const SENTINEL = "sk-ant-SENTINEL-never-leaves-the-escrow";

describe("byokAvailabilityIssue (user decision 1: unsupported providers render unavailable)", () => {
	test("a hosted build marks a provider the escrow cannot take as unavailable with a reason", () => {
		for (const unsupported of [
			provider({ native_provider: "openai-codex" }),
			provider({ auth: { type: "oauth_profile" } as AiProvider["auth"] }),
			provider({ native_provider: "gemini", type: "gemini" }),
			provider({ configuration_mode: "custom", native_provider: null }),
		]) {
			const issue = byokAvailabilityIssue(unsupported, true);
			expect(issue?.kind).toBe("delivery");
			expect(issue?.message).toContain("your own key");
		}
	});

	test("a supported provider, or a non-hosted build, has no issue", () => {
		expect(byokAvailabilityIssue(provider({}), true)).toBeNull();
		expect(byokAvailabilityIssue(provider({ native_provider: "openai-codex" }), false)).toBeNull();
	});
});

describe("key and model gating", () => {
	test("a usable key is 8 to 512 characters once trimmed", () => {
		expect(isProviderKeyUsable("")).toBe(false);
		expect(isProviderKeyUsable("   short  ")).toBe(false);
		expect(isProviderKeyUsable("1234567")).toBe(false);
		expect(isProviderKeyUsable("12345678")).toBe(true);
		expect(isProviderKeyUsable(` ${"k".repeat(512)} `)).toBe(true);
		expect(isProviderKeyUsable("k".repeat(513))).toBe(false);
	});

	test("the blocking reason names the missing model, then the missing key", () => {
		const none = { needsKey: false, model: "", keyUsable: false };
		expect(byokSubmitBlockingReason(none)).toBeNull();
		expect(byokSubmitBlockingReason({ needsKey: true, model: "  ", keyUsable: false })).toBe(
			"Enter a model for this agent.",
		);
		expect(byokSubmitBlockingReason({ needsKey: true, model: "m", keyUsable: false })).toBe(
			"Enter your API key for this agent.",
		);
		expect(byokSubmitBlockingReason({ needsKey: true, model: "m", keyUsable: true })).toBeNull();
		expect(
			byokSubmitBlockingReason({ needsKey: true, model: "m".repeat(301), keyUsable: true }),
		).toBe("Enter a model for this agent.");
	});
});

describe("the escrow body sends the selected model (06.4.3-08 follow-up)", () => {
	test("a native provider's create sends no primary model, so the escrow body carries it", () => {
		const providers = [
			provider({
				native_provider: "anthropic",
				type: "anthropic",
				base_url: "https://api.anthropic.com",
				api_mode: "anthropic_messages",
				runtime_env_name: "ANTHROPIC_API_KEY",
			}),
		];
		const fields = buildAiBindingFields(
			{
				bindingMode: "configured",
				primaryProviderChoice: "openai-main",
				primaryModel: "claude-sonnet-4-5",
			},
			{ managedModels: [], mode: "create", providers },
		);
		expect(fields.primary_model).toBeNull();
		const body = providerKeyEscrowBody({
			providerId: byokProviderId(providers[0] as AiProvider) as string,
			apiKey: ` ${SENTINEL} `,
			model: " claude-sonnet-4-5 ",
		});
		expect(body).toEqual({
			provider_id: "anthropic",
			api_key: SENTINEL,
			model: "claude-sonnet-4-5",
		});
	});

	test("the escrow body is never part of the deploy config or the bootstrap", () => {
		const providers = [provider({})];
		const fields = buildAiBindingFields(
			{
				bindingMode: "configured",
				primaryProviderChoice: "openai-main",
				primaryModel: "gpt-x",
			},
			{ managedModels: [], mode: "create", providers },
		);
		const config = withDeployRequestId(fields, "dreq_0a0b0c0d0e0f101112131415");
		expect(config.deploy_request_id).toBe("dreq_0a0b0c0d0e0f101112131415");
		expect(JSON.stringify(config)).not.toContain(SENTINEL);
		expect(fields).not.toHaveProperty("deploy_request_id");
	});
});

describe("escrowOutcome", () => {
	test("routes the problem code to the wizard's reaction", () => {
		expect(escrowOutcome({ code: "deploy_request_already_accepted", status: 409 })).toBe(
			"already_accepted",
		);
		expect(escrowOutcome({ code: "ai_provider_unsupported", status: 422 })).toBe("unsupported");
		expect(escrowOutcome({ code: "invalid_deploy_request_id", status: 422 })).toBe("failed");
		expect(escrowOutcome({ code: null, status: 502 })).toBe("failed");
		expect(escrowOutcome(new Error("offline"))).toBe("failed");
		expect(escrowOutcome("nope")).toBe("failed");
	});
});

describe("withEscrowFirst", () => {
	function spies(escrow: () => Promise<void>) {
		const calls: string[] = [];
		return {
			calls,
			steps: {
				escrow: async () => {
					calls.push("escrow");
					await escrow();
				},
				start: async () => {
					calls.push("start");
					return "started";
				},
				clear: () => {
					calls.push("clear");
				},
			},
		};
	}

	test("escrows, clears the key, then starts", async () => {
		const { calls, steps } = spies(async () => undefined);
		await expect(withEscrowFirst(steps)).resolves.toBe("started");
		expect(calls).toEqual(["escrow", "clear", "start"]);
	});

	test("an unsupported-provider refusal clears the key and never starts", async () => {
		const { calls, steps } = spies(async () => {
			throw Object.assign(new Error("refused"), { code: "ai_provider_unsupported", status: 422 });
		});
		const error = await withEscrowFirst(steps).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(EscrowStopped);
		expect((error as EscrowStopped).outcome).toBe("unsupported");
		expect(calls).toEqual(["escrow", "clear"]);
	});

	test("an already-accepted request stops with the recovery outcome", async () => {
		const { calls, steps } = spies(async () => {
			throw Object.assign(new Error("accepted"), {
				code: "deploy_request_already_accepted",
				status: 409,
			});
		});
		const error = await withEscrowFirst(steps).catch((e: unknown) => e);
		expect((error as EscrowStopped).outcome).toBe("already_accepted");
		expect(calls).toEqual(["escrow", "clear"]);
	});

	test("an invalid request id or a network error is a generic failure", async () => {
		for (const failure of [
			Object.assign(new Error("bad id"), { code: "invalid_deploy_request_id", status: 422 }),
			new Error("offline"),
		]) {
			const { calls, steps } = spies(async () => {
				throw failure;
			});
			const error = await withEscrowFirst(steps).catch((e: unknown) => e);
			expect((error as EscrowStopped).outcome).toBe("failed");
			expect(calls).toEqual(["escrow", "clear"]);
		}
	});

	test("the stop never carries the key", async () => {
		const { steps } = spies(async () => {
			throw new Error(`boom ${SENTINEL}`);
		});
		const error = await withEscrowFirst(steps).catch((e: unknown) => e);
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SENTINEL);
	});

	test("a failing start propagates untouched after the key was cleared", async () => {
		const calls: string[] = [];
		await expect(
			withEscrowFirst({
				escrow: async () => {
					calls.push("escrow");
				},
				start: async () => {
					calls.push("start");
					throw new Error("checkout down");
				},
				clear: () => {
					calls.push("clear");
				},
			}),
		).rejects.toThrow("checkout down");
		expect(calls).toEqual(["escrow", "clear", "start"]);
	});
});

describe("escrowFailureToast", () => {
	test("uses fixed copy per outcome and never quotes an error", () => {
		expect(escrowFailureToast("unsupported")).toEqual({
			title: "This provider can’t be used with your own key yet",
			description: "Choose a different provider. Nothing was charged.",
		});
		expect(escrowFailureToast("failed")).toEqual({
			title: "Couldn’t secure your API key",
			description: "Paste it again and retry. Nothing was charged.",
		});
	});
});
