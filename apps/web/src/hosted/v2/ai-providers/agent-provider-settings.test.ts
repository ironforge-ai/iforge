import { describe, expect, test } from "bun:test";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";
import {
	HERMES_NEW_CHAT_NOTICE,
	HERMES_RESTART_NOTICE,
	hermesNotices,
	hostedSavedProviderDirty,
	hostedSavedProviderUpdate,
	KEY_STAYS_NOTICE,
	keyStaysNotice,
	knownModel,
	providerApplyStatus,
	providerKeyNotApplied,
} from "@/hosted/v2/ai-providers/agent-provider-settings";

const MINE = "openrouter-mine";
const OTHER = "openrouter-other";
const MODEL = "openai/gpt-4o-mini";
const held = { currentProviderId: MINE, currentModel: MODEL };

describe("hostedSavedProviderUpdate", () => {
	const base = {
		ai_provider_auth_kind: "api_key" as const,
		ai_provider_id: MINE,
		provider_ids: [MINE],
	};

	test("the same provider with an empty or unchanged model names no model", () => {
		for (const model of ["", "  ", MODEL, ` ${MODEL} `]) {
			expect(hostedSavedProviderUpdate({ providerId: MINE, model, ...held })).toEqual({
				update: base,
				reason: null,
			});
		}
	});

	test("a new model is sent for the provider", () => {
		expect(
			hostedSavedProviderUpdate({ providerId: MINE, model: " openai/gpt-4.1 ", ...held }).update,
		).toEqual({ ...base, primary_model: { provider_id: MINE, model: "openai/gpt-4.1" } });
	});

	test("another provider takes the model typed for it", () => {
		expect(hostedSavedProviderUpdate({ providerId: OTHER, model: MODEL, ...held }).update).toEqual({
			ai_provider_auth_kind: "api_key",
			ai_provider_id: OTHER,
			provider_ids: [OTHER],
			primary_model: { provider_id: OTHER, model: MODEL },
		});
	});

	test("another provider without a model cannot be saved", () => {
		expect(
			hostedSavedProviderUpdate({
				providerId: OTHER,
				providerLabel: "Spare router",
				model: " ",
				...held,
			}),
		).toEqual({ update: null, reason: "Enter a model for Spare router." });
		// From iforge's own AI there is no saved provider to keep a model from.
		expect(
			hostedSavedProviderUpdate({
				providerId: MINE,
				model: "",
				currentProviderId: null,
				currentModel: "",
			}).reason,
		).toBe(`Enter a model for ${MINE}.`);
	});
});

describe("hostedSavedProviderDirty", () => {
	test("is a different provider, or a typed model the agent does not have", () => {
		expect(hostedSavedProviderDirty({ providerId: MINE, model: MODEL, ...held })).toBe(false);
		expect(hostedSavedProviderDirty({ providerId: MINE, model: "", ...held })).toBe(false);
		expect(hostedSavedProviderDirty({ providerId: MINE, model: "openai/gpt-4.1", ...held })).toBe(
			true,
		);
		expect(hostedSavedProviderDirty({ providerId: OTHER, model: "", ...held })).toBe(true);
		expect(
			hostedSavedProviderDirty({
				providerId: MINE,
				model: MODEL,
				currentProviderId: MINE,
				currentModel: "",
			}),
		).toBe(true);
	});
});

test("the model the agent has is the one recorded for that provider, else none", () => {
	const configuration = {
		providers: [],
		features: [],
		primary_model: { provider_id: MINE, model: MODEL },
	};
	expect(knownModel(configuration, MINE)).toBe(MODEL);
	expect(knownModel(configuration, OTHER)).toBe("");
	expect(knownModel({ providers: [], features: [] }, MINE)).toBe("");
});

describe("providerKeyNotApplied", () => {
	const degraded = (reason: string, status: "True" | "False" = "True") =>
		hostedDeploymentFixture({
			extraConditions: [
				{
					type: "Degraded",
					status,
					observedGeneration: 2,
					reason,
					message: "",
					lastTransitionTime: "2026-01-01T00:00:00Z",
				},
			],
		});

	test("is true only for the failed key change", () => {
		expect(providerKeyNotApplied(degraded("ProviderKeyNotApplied"))).toBe(true);
		expect(providerKeyNotApplied(degraded("ProviderKeyNotApplied", "False"))).toBe(false);
		expect(providerKeyNotApplied(degraded("RuntimeHealthDegraded"))).toBe(false);
		expect(providerKeyNotApplied(hostedDeploymentFixture())).toBe(false);
	});

	test("a read without conditions or without a status has nothing to say", () => {
		const bare = hostedDeploymentFixture();
		Reflect.deleteProperty(bare.resource.status ?? {}, "conditions");
		expect(providerKeyNotApplied(bare)).toBe(false);
		expect(providerKeyNotApplied(hostedDeploymentFixture({ status: null }))).toBe(false);
	});
});

describe("hermesNotices", () => {
	const hermes = { runtime: "hermes" as const, stopped: false, savedProvider: true };

	test("a Hermes agent restarts; a provider or model change also needs a new chat", () => {
		expect(hermesNotices({ ...hermes, changes: false })).toEqual([HERMES_RESTART_NOTICE]);
		expect(hermesNotices({ ...hermes, changes: true })).toEqual([
			HERMES_RESTART_NOTICE,
			HERMES_NEW_CHAT_NOTICE,
		]);
		expect(HERMES_RESTART_NOTICE).toBe(
			"This agent restarts for a moment when you save. A reply in progress may be cut off.",
		);
		expect(HERMES_NEW_CHAT_NOTICE).toBe(
			"Start a new chat to use it. Chats that are already open keep their old model, and stop working if you changed the provider.",
		);
	});

	test("OpenClaw, a stopped agent and a choice that restarts nothing have no restart line", () => {
		expect(hermesNotices({ ...hermes, runtime: "openclaw", changes: true })).toEqual([]);
		expect(hermesNotices({ ...hermes, savedProvider: false, changes: true })).toEqual([]);
		expect(hermesNotices({ ...hermes, stopped: true, changes: true })).toEqual([
			HERMES_NEW_CHAT_NOTICE,
		]);
	});
});

describe("providerApplyStatus", () => {
	const idle = { change: null, updating: false, notApplied: false, stopped: false };

	test("says nothing when there is nothing to say", () => {
		expect(providerApplyStatus(idle)).toBeNull();
	});

	test("being sent and being applied are busy, never applied", () => {
		expect(providerApplyStatus({ ...idle, change: { phase: "sending" } })).toEqual({
			tone: "busy",
			text: "Saving…",
		});
		expect(providerApplyStatus({ ...idle, change: { phase: "applying" } })).toEqual({
			tone: "busy",
			text: "Saved. Being applied to this agent. This can take a few minutes.",
		});
		expect(providerApplyStatus({ ...idle, updating: true })).toEqual({
			tone: "busy",
			text: "This agent is being updated. Wait until it finishes.",
		});
	});

	const done = (outcome: Parameters<typeof providerApplyStatus>[0]["change"]) => ({
		...idle,
		change: outcome,
	});

	test("applied only when the operation said so and the read agrees", () => {
		const applied = done({ phase: "done", outcome: { kind: "applied" } });
		expect(providerApplyStatus(applied)).toEqual({
			tone: "done",
			text: "Applied. The agent uses these settings from the next message.",
		});
		expect(providerApplyStatus({ ...applied, stopped: true })?.text).toBe(
			"Applied. The agent uses these settings when you start it.",
		);
		expect(providerApplyStatus({ ...applied, updating: true })?.tone).toBe("busy");
		// The notice above says it did not land.
		expect(providerApplyStatus({ ...applied, notApplied: true })).toBeNull();
	});

	test("an edit that is not saved is never under an Applied line", () => {
		const applied = done({ phase: "done", outcome: { kind: "applied" } });
		expect(providerApplyStatus({ ...applied, edited: true })).toBeNull();
		// The reason for a refusal belongs to the edit that is still there.
		const refused = done({ phase: "done", outcome: { kind: "refused", reason: "Why." } });
		expect(providerApplyStatus({ ...refused, edited: true })?.tone).toBe("problem");
	});

	test("a failure, a refusal and no answer each say what happened", () => {
		expect(providerApplyStatus(done({ phase: "done", outcome: { kind: "failed" } }))).toEqual({
			tone: "problem",
			text: "Couldn’t apply it. Tap Apply again to try once more.",
		});
		expect(
			providerApplyStatus(done({ phase: "done", outcome: { kind: "refused", reason: "Why." } })),
		).toEqual({ tone: "problem", text: "Couldn’t apply it. Why." });
		expect(providerApplyStatus(done({ phase: "done", outcome: { kind: "unconfirmed" } }))).toEqual({
			tone: "problem",
			text: "iforge can’t confirm yet that the agent has it. Check again in a few minutes.",
		});
	});
});

describe("keyStaysNotice", () => {
	test("an agent on a saved key cannot be moved off one: compute would only record it", () => {
		for (const target of ["managed", "unmanaged", "codex_oauth"] as const) {
			expect(keyStaysNotice({ runsOnSavedKey: true, target })).toBe(KEY_STAYS_NOTICE);
		}
		expect(keyStaysNotice({ runsOnSavedKey: true, target: "api_key" })).toBeNull();
		expect(KEY_STAYS_NOTICE).toBe(
			"This agent keeps using its current key, so you need a new agent for this.",
		);
	});

	test("an agent that is not on a saved key chooses as before", () => {
		for (const target of ["managed", "unmanaged", "codex_oauth", "api_key"] as const) {
			expect(keyStaysNotice({ runsOnSavedKey: false, target })).toBeNull();
		}
	});
});
