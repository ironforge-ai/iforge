import { describe, expect, test } from "bun:test";
import { MANAGED_PROVIDER_ID } from "@iforge/shared/view";
import type {
	DeploymentOperation,
	DeploymentUpdateRequest,
	HostedDeployment,
} from "@/hosted/billing/contracts";
import { BillingApiError, BillingNetworkError } from "@/hosted/billing/errors";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";
import {
	type AgentUsingProvider,
	agentsOnProvider,
	agentsUsingProvider,
	applySavedKey,
	beforeSaveNotice,
	type KeyNotify,
	knownHostedAgents,
	providerIdToApply,
	sendSavedKeyToAgents,
	usedByLine,
} from "@/hosted/v2/ai-providers/apply-saved-key";
import type { AiProvider } from "@/hosted/v2/ai-providers/types";

const PROVIDER_ID = "openrouter-saved";
const MANAGED_ID = MANAGED_PROVIDER_ID;

function deployment(
	id: string,
	options: {
		name?: string;
		agentId?: string;
		providerId?: string;
		authKind?: "api_key" | "codex_oauth" | "managed" | "unmanaged";
		status?: NonNullable<Parameters<typeof hostedDeploymentFixture>[0]>["status"];
		runtime?: "openclaw" | "hermes";
	} = {},
): HostedDeployment {
	const runtime = options.runtime ?? "openclaw";
	return hostedDeploymentFixture({
		id,
		agentId: options.agentId,
		name: options.name ?? id,
		runtime,
		status: options.status === undefined ? "running" : options.status,
		aiProviderAuthKinds: { [runtime]: options.authKind ?? "api_key" },
		runtimeConfiguration: {
			providers: [
				{ provider_id: options.providerId ?? PROVIDER_ID, auth_kind: "managed", models: [] },
			],
			features: [],
		},
	});
}

const agent = (
	name: string,
	options: Partial<Omit<AgentUsingProvider, "name">> = {},
): AgentUsingProvider => ({
	id: `hdep_${name}`,
	name,
	runtime: "openclaw",
	stopped: false,
	creating: false,
	resourceVersion: `rv_${name}`,
	...options,
});

type Sent = { id: string; update: DeploymentUpdateRequest; key: string; options?: unknown };
type Outcome = "applied" | "failed" | "unconfirmed" | Error;

function operation(name: string, failed: boolean): DeploymentOperation {
	return {
		name,
		done: true,
		error: failed ? { code: 13, message: "The operation failed.", details: [] } : null,
	} as unknown as DeploymentOperation;
}

function fakeClient(outcomes: Record<string, Outcome> = {}, deployments: HostedDeployment[] = []) {
	const sent: Sent[] = [];
	const waited: string[] = [];
	return {
		sent,
		waited,
		listDeployments: async () => deployments,
		updateDeployment: async (
			id: string,
			update: DeploymentUpdateRequest,
			key: string,
			options?: { resourceVersion?: string; keepalive?: boolean },
		) => {
			sent.push({ id, update, key, options });
			const outcome = outcomes[id];
			if (outcome instanceof Error) throw outcome;
			return { deploymentId: id, operation: operation(`operations/${id}`, false) };
		},
		waitForDeploymentOperation: async (name: string) => {
			waited.push(name);
			const outcome = outcomes[name.replace("operations/", "")] ?? "applied";
			return outcome === "unconfirmed" ? null : operation(name, outcome === "failed");
		},
	};
}

function recorder() {
	const shown: { kind: string; title: string; description?: string }[] = [];
	const show = (kind: string) => (title: string, description?: string) => {
		shown.push({ kind, title, description });
	};
	const notify: KeyNotify = {
		loading: show("loading"),
		success: show("success"),
		warning: show("warning"),
		error: show("error"),
	};
	return { shown, notify };
}

const KEEP_OPEN = "Keep this page open until this is done.";

const refusal = (status: number, code: string) =>
	new BillingApiError(status, "refused", { status, code, detail: "refused" });

async function send(
	outcomes: Record<string, Outcome>,
	deployments: HostedDeployment[],
	more: Pick<Parameters<typeof sendSavedKeyToAgents>[0], "listed" | "named"> = {},
): Promise<ReturnType<typeof recorder>["shown"]> {
	const { shown, notify } = recorder();
	await sendSavedKeyToAgents({
		client: fakeClient(outcomes, deployments),
		providerId: PROVIDER_ID,
		notify,
		...more,
	});
	return shown;
}

describe("agentsUsingProvider", () => {
	test("is the owner's agents bound to that saved provider, stopped ones included", () => {
		const found = agentsUsingProvider(
			[
				deployment("running"),
				deployment("stopped", { status: "stopped" }),
				deployment("failed", { status: "failed" }),
				deployment("updating", { status: "updating", runtime: "hermes" }),
				deployment("other-provider", { providerId: "openai" }),
				deployment("managed", { authKind: "managed" }),
				deployment("deleting", { status: "deleting" }),
				deployment("deleted", { status: "deleted" }),
				deployment("creating", { status: "creating" }),
			],
			PROVIDER_ID,
		);
		expect(found.map((item) => [item.name, item.runtime, item.stopped])).toEqual([
			["running", "openclaw", false],
			["stopped", "openclaw", true],
			["failed", "openclaw", false],
			["updating", "hermes", false],
		]);
	});
});

describe("agentsOnProvider", () => {
	const names = (
		deployments: HostedDeployment[],
		providerId = PROVIDER_ID,
		agents?: Parameters<typeof agentsOnProvider>[2],
	) => agentsOnProvider(deployments, providerId, agents).map((item) => item.name);

	test("lists an agent that is being created and none that is being deleted", () => {
		const leaving = deployment("leaving");
		leaving.accepted_operation = {
			name: "operations/delete",
			done: false,
			metadata: { verb: "delete" },
		} as unknown as HostedDeployment["accepted_operation"];
		expect(
			names([
				deployment("running"),
				deployment("creating", { status: "creating" }),
				deployment("deleting", { status: "deleting" }),
				deployment("deleted", { status: "deleted" }),
				leaving,
			]),
		).toEqual(["running", "creating"]);
	});

	test("an agent on managed AI is at the managed entry only, one set up inside at none", () => {
		const deployments = [
			deployment("managed", { authKind: "managed" }),
			deployment("own-key"),
			deployment("chatgpt", { authKind: "codex_oauth", providerId: "chatgpt" }),
			deployment("inside", { authKind: "unmanaged" }),
		];
		expect(names(deployments)).toEqual(["own-key"]);
		expect(names(deployments, MANAGED_ID)).toEqual(["managed"]);
		expect(names(deployments, "chatgpt")).toEqual(["chatgpt"]);
	});

	test("the name the owner gave wins over the deployment's, whatever the id's case", () => {
		const id = "AAAAAAAA-1111-4111-8111-111111111111";
		const deployments = [deployment("d1", { agentId: id }), deployment("d2")];
		const agents = [{ id: id.toLowerCase(), display_name: "Ada", agent_type: "openclaw" }];
		expect(names(deployments, PROVIDER_ID, agents)).toEqual(["Ada", "d2"]);
	});

	test("agents with one name are told apart, also when they are on different entries", () => {
		const ada = deployment("hdep_aaaa1111", { name: "Ada" });
		const other = deployment("hdep_bbbb2222", {
			name: "Ada",
			runtime: "hermes",
			providerId: "openrouter-other",
		});
		expect(names([ada])).toEqual(["Ada"]);
		expect(names([ada, other])).toEqual(["Ada (OpenClaw)"]);
		expect(names([ada, other], "openrouter-other")).toEqual(["Ada (Hermes)"]);
		const twin = deployment("hdep_cccc3333", { name: "Ada" });
		expect(names([ada, other, twin, deployment("Hal")])).toEqual([
			"Ada (OpenClaw, 1111)",
			"Ada (OpenClaw, 3333)",
			"Hal",
		]);
		// One that is being deleted takes no name from the others.
		expect(names([ada, deployment("gone", { name: "Ada", status: "deleting" })])).toEqual(["Ada"]);
	});
});

describe("the line on a provider's card", () => {
	test("names the agents, or says that no Cloud Agent uses it", () => {
		const deployments = [deployment("Ada"), deployment("Hal", { runtime: "hermes" })];
		const known = { deployments, agents: [] };
		expect(usedByLine(known, PROVIDER_ID)).toBe("Used by Ada and Hal.");
		expect(usedByLine(known, "openai")).toBe("No Cloud Agent uses this.");
		expect(usedByLine({ deployments: [], agents: [] }, PROVIDER_ID)).toBe(
			"No Cloud Agent uses this.",
		);
	});

	test("says nothing while the agents are not known", () => {
		expect(usedByLine(null, PROVIDER_ID)).toBeNull();
	});
});

describe("what is known of the owner's agents", () => {
	const deployments = [deployment("d1")];
	const agents = [{ id: "a", display_name: "Ada" }];
	const settled = { data: agents, isPending: false };

	test("nothing until both lists were answered, and nothing without the deployments", () => {
		expect(knownHostedAgents({ data: undefined }, settled)).toBeNull();
		expect(
			knownHostedAgents({ data: deployments }, { data: undefined, isPending: true }),
		).toBeNull();
	});

	test("the deployments' own names when only the agents failed to load", () => {
		expect(knownHostedAgents({ data: deployments }, settled)).toEqual({ deployments, agents });
		expect(knownHostedAgents({ data: deployments }, { data: undefined, isPending: false })).toEqual(
			{
				deployments,
				agents: [],
			},
		);
	});
});

describe("applySavedKey", () => {
	test("sends every agent one update that names the provider and no key or model", async () => {
		const client = fakeClient();
		const result = await applySavedKey({
			client,
			agents: [agent("a"), agent("b")],
			providerId: PROVIDER_ID,
		});
		expect(client.sent.map((item) => item.id)).toEqual(["hdep_a", "hdep_b"]);
		expect(client.sent[0]?.update).toEqual({
			ai_provider_auth_kind: "api_key",
			ai_provider_id: PROVIDER_ID,
			provider_ids: [PROVIDER_ID],
		});
		expect(client.sent[0]?.key).not.toBe(client.sent[1]?.key);
		expect(client.waited).toEqual(["operations/hdep_a", "operations/hdep_b"]);
		expect(result.applied.map((item) => item.name)).toEqual(["a", "b"]);
		expect(result.failed).toEqual([]);
		expect(result.unconfirmed).toEqual([]);
	});

	test("a second save of the same provider is a new request, not a replay", async () => {
		const client = fakeClient();
		await applySavedKey({ client, agents: [agent("a")], providerId: PROVIDER_ID });
		await applySavedKey({ client, agents: [agent("a")], providerId: PROVIDER_ID });
		expect(client.sent).toHaveLength(2);
		expect(client.sent[0]?.key).not.toBe(client.sent[1]?.key);
	});

	test("one refusal or failure does not hold the others back", async () => {
		const client = fakeClient({
			hdep_a: refusal(503, "saved_key_unavailable"),
			hdep_b: "failed",
			hdep_d: "unconfirmed",
			hdep_e: new BillingNetworkError("timeout"),
		});
		const result = await applySavedKey({
			client,
			agents: ["a", "b", "c", "d", "e"].map((name) => agent(name)),
			providerId: PROVIDER_ID,
		});
		expect(client.sent).toHaveLength(5);
		expect(result.applied.map((item) => item.name)).toEqual(["c"]);
		expect(result.failed.map((item) => [item.agent.name, item.reason])).toEqual([
			["a", "iforge couldn’t read your saved key just now. Try again in a minute."],
			["b", null],
		]);
		expect(result.unconfirmed.map((item) => item.name)).toEqual(["d", "e"]);
	});
});

describe("a page that is closed right after Save", () => {
	test("each request goes out with the listed version and outlives the page", async () => {
		const client = fakeClient();
		await applySavedKey({ client, agents: [agent("a"), agent("b")], providerId: PROVIDER_ID });
		expect(client.sent.map((item) => item.options)).toEqual([
			{ resourceVersion: "rv_a", keepalive: true },
			{ resourceVersion: "rv_b", keepalive: true },
		]);
	});

	test("the owner is asked to keep it open only until every agent was told", async () => {
		const shown = await send({ Ada: refusal(503, "saved_key_unavailable") }, [
			deployment("Ada"),
			deployment("Hal"),
		]);
		const asked = shown.map((item) => item.description?.includes(KEEP_OPEN) ?? false);
		// Checking, sending, sent, outcome.
		expect(asked).toEqual([true, true, false, false]);
	});

	test("a list read started before the save is used, so nothing waits for one", async () => {
		const client = fakeClient();
		let reads = 0;
		client.listDeployments = async () => {
			reads += 1;
			return [];
		};
		const { notify } = recorder();
		await sendSavedKeyToAgents({
			client,
			providerId: PROVIDER_ID,
			notify,
			listed: Promise.resolve([deployment("Ada")]),
		});
		expect(reads).toBe(0);
		expect(client.sent.map((item) => item.id)).toEqual(["Ada"]);
		// A read that failed early is read once more.
		await sendSavedKeyToAgents({
			client,
			providerId: PROVIDER_ID,
			notify,
			listed: Promise.reject(new BillingNetworkError("offline")),
		});
		expect(reads).toBe(1);
	});
});

describe("providerIdToApply", () => {
	const native = {
		provider_id: PROVIDER_ID,
		configuration_mode: "native",
		native_provider: "openrouter",
		native_variant: null,
		auth: { type: "api_key", source: "managed" },
	} as AiProvider;

	test("is the provider whose key was replaced, when a hosted agent can use it", () => {
		expect(providerIdToApply({ replacedKey: true, provider: native, hosted: true })).toBe(
			PROVIDER_ID,
		);
	});

	test("an edit without a new key, another kind of provider and the open-source build send nothing", () => {
		expect(providerIdToApply({ replacedKey: false, provider: native, hosted: true })).toBeNull();
		expect(providerIdToApply({ replacedKey: true, provider: native, hosted: false })).toBeNull();
		for (const provider of [
			{ ...native, configuration_mode: "custom" },
			{ ...native, auth: { type: "oauth_profile" } },
		] as AiProvider[]) {
			expect(providerIdToApply({ replacedKey: true, provider, hosted: true })).toBeNull();
		}
	});
});

describe("what is said before a new key is saved", () => {
	test("names the agents that get it, and the Hermes restart", () => {
		expect(beforeSaveNotice([agent("Ada")])).toBe("Saving sends the new key to Ada.");
		expect(beforeSaveNotice([agent("Ada"), agent("Hal", { runtime: "hermes" })])).toBe(
			"Saving sends the new key to Ada and Hal. Hal restarts for a moment to use it. A reply in progress may be cut off.",
		);
	});

	test("says that no agent uses the provider, and that one being created does", () => {
		expect(beforeSaveNotice([])).toBe("No Cloud Agent uses this provider.");
		expect(beforeSaveNotice([agent("Ada"), agent("Max", { creating: true })])).toBe(
			"Saving sends the new key to Ada. Max is still being created: open it when it is ready and choose Apply again.",
		);
	});
});

describe("what the owner is told", () => {
	test("no agent uses the provider: that the key is saved and that none does", async () => {
		const shown = await send({}, [deployment("other", { providerId: "openai" })]);
		expect(shown.at(-1)).toEqual({
			kind: "success",
			title: "Key saved. No Cloud Agent uses this provider.",
			description: undefined,
		});
	});

	test("an agent that is being created is named, and never counted as none", async () => {
		const max = deployment("Max", { status: "creating" });
		const sentence = "Max is still being created: open it when it is ready and choose Apply again.";
		expect((await send({}, [max])).at(-1)).toEqual({
			kind: "warning",
			title: `Key saved. ${sentence}`,
			description: undefined,
		});
		expect((await send({}, [deployment("Ada"), max])).at(-1)).toEqual({
			kind: "success",
			title: "Key saved. Ada will use it from the next message.",
			description: sentence,
		});
	});

	test("two agents are both named, before and after", async () => {
		const shown = await send({}, [deployment("Ada"), deployment("Hal")]);
		expect(shown.slice(1).map((item) => item.title)).toEqual([
			"Key saved. Applying it to Ada and Hal.",
			"Key saved. Applying it to Ada and Hal.",
			"Key saved. Ada and Hal will use it from the next message.",
		]);
	});

	test("a stopped one among several is said to use it once it is started", async () => {
		const shown = await send({}, [deployment("Ada"), deployment("Hal", { status: "stopped" })]);
		expect(shown.at(-1)?.title).toBe(
			"Key saved. Ada will use it from the next message. Hal will use it when you start it.",
		);
	});

	test("the owner's own names are used, also with a list read before the save", async () => {
		const deployments = [
			deployment("d1", { agentId: "a1" }),
			deployment("hdep_2222", { agentId: "a2", name: "Ada", runtime: "hermes" }),
		];
		const named = [{ id: "a1", display_name: "Ada", agent_type: "openclaw" }];
		const title = "Key saved. Ada (OpenClaw) and Ada (Hermes) will use it from the next message.";
		expect((await send({}, deployments, { named })).at(-1)?.title).toBe(title);
		const listed = Promise.resolve(deployments);
		expect((await send({}, [], { named, listed })).at(-1)?.title).toBe(title);
	});

	test("one OpenClaw agent: being applied first, and success only once it has the key", async () => {
		const shown = await send({}, [deployment("Ada")]);
		expect(shown.map((item) => [item.kind, item.title])).toEqual([
			["loading", "Key saved. Checking which agents use it…"],
			["loading", "Key saved. Applying it to Ada…"],
			["loading", "Key saved. Applying it to Ada…"],
			["success", "Key saved. Ada will use it from the next message."],
		]);
		expect(shown.map((item) => item.description ?? "").join(" ")).not.toContain("restart");
	});

	test("one Hermes agent: the restart is said before and after", async () => {
		const shown = await send({}, [deployment("Hal", { runtime: "hermes" })]);
		expect(shown[1]).toMatchObject({
			kind: "loading",
			title: "Key saved. Hal restarts for a moment to use it. A reply in progress may be cut off.",
		});
		expect(shown.at(-1)).toEqual({
			kind: "success",
			title: "Key saved. Hal will use it from the next message.",
			description: "It restarted for a moment, so a reply in progress may have been cut off.",
		});
	});

	test("a stopped agent uses it when it is started, and nothing restarts", async () => {
		const shown = await send({}, [deployment("Hal", { runtime: "hermes", status: "stopped" })]);
		expect(shown[1]?.title).toBe("Key saved. Applying it to Hal…");
		expect(shown.at(-1)).toEqual({
			kind: "success",
			title: "Key saved. Hal will use it when you start it.",
			description: undefined,
		});
	});

	test("several agents with a Hermes one: the restart sentence appears once", async () => {
		const shown = await send({}, [
			deployment("Ada"),
			deployment("Hal", { runtime: "hermes" }),
			deployment("Max", { runtime: "hermes" }),
		]);
		const restart =
			"Hermes agents restart for a moment to use it. A reply in progress may be cut off.";
		const title = "Key saved. Applying it to Ada, Hal and Max.";
		expect(shown.slice(1, 3)).toEqual([
			{ kind: "loading", title, description: `${restart} ${KEEP_OPEN}` },
			{ kind: "loading", title, description: restart },
		]);
		expect(shown.at(-1)?.title).toBe(
			"Key saved. Ada, Hal and Max will use it from the next message.",
		);
	});

	test("some fail: the ones that still have the old key are named", async () => {
		const shown = await send({ Ada: "failed", Max: "failed" }, [
			deployment("Ada"),
			deployment("Hal"),
			deployment("Max"),
		]);
		expect(shown.at(-1)).toEqual({
			kind: "error",
			title:
				"Key saved, but Ada and Max still use the old key. Open the agent and choose Apply again.",
			description: "Hal will use it from the next message.",
		});
		expect(shown.some((item) => item.kind === "success")).toBe(false);
	});

	test("a refusal says why", async () => {
		const shown = await send({ Ada: refusal(422, "ai_provider_model_required") }, [
			deployment("Ada"),
		]);
		expect(shown.at(-1)).toEqual({
			kind: "error",
			title: "Key saved, but Ada still uses the old key. Open the agent and choose Apply again.",
			description: "Ada: Enter a model for this provider, then save.",
		});
	});

	test("not finished in time is neither success nor failure", async () => {
		const shown = await send({ Ada: "unconfirmed" }, [deployment("Ada")]);
		expect(shown.at(-1)).toEqual({
			kind: "warning",
			title: "Key saved, but iforge can’t confirm yet that Ada has it.",
			description: "Open the agent to check, or choose Apply again there.",
		});
	});

	test("the agents could not be listed: the key is saved and the owner is told what to do", async () => {
		const { shown, notify } = recorder();
		const client = fakeClient();
		client.listDeployments = async () => {
			throw new BillingNetworkError("offline");
		};
		await sendSavedKeyToAgents({ client, providerId: PROVIDER_ID, notify });
		expect(shown.at(-1)).toEqual({
			kind: "error",
			title: "Key saved, but iforge couldn’t check which agents use it.",
			description: "Open each agent that uses this provider and choose Apply again.",
		});
		expect(client.sent).toEqual([]);
	});
});
