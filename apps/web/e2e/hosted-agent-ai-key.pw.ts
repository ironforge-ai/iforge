import { expect, type Locator, type Page, type Route, test } from "@playwright/test";
import { collectBrowserErrors } from "./hosted-fixtures";
import { mutationDeploymentReadFixture, stubHostedApi } from "./hosted-stub-api";

// The owner works from a phone.
test.use({ viewport: { width: 390, height: 844 } });

const CLOUD_API = "http://127.0.0.1:8000";
const DEPLOY_API = process.env.E2E_HOSTED_DEPLOY_API_URL ?? "http://127.0.0.1:8001";
const MODEL = "openai/gpt-4o-mini";
const FAKE_KEY = "sk-or-v1-fake-e2e-key-0000";

function openRouterProvider(providerId: string, label: string) {
	return {
		id: `prov_e2e_${providerId}`,
		provider_id: providerId,
		type: "openrouter",
		label,
		configuration_mode: "native",
		native_provider: "openrouter",
		native_variant: null,
		base_url: "https://openrouter.ai/api/v1",
		api_mode: "openai_chat",
		managed_by: "user",
		runtime_env_name: "OPENROUTER_API_KEY",
		models: null,
		scope: "account",
		auth: { type: "api_key", source: "managed" },
		readiness: {
			credential_material: "available",
			deployable: true,
			runtime_compatibility: { openclaw: true, hermes: true, codex: false },
			endpoint_reachability: "not_tested",
			inference_verification: "not_tested",
		},
		usable: true,
		created_at: "2026-07-11T12:00:00Z",
		updated_at: "2026-07-11T12:00:00Z",
	};
}

const MINE = openRouterProvider("openrouter-mine", "My router");
const SPARE = openRouterProvider("openrouter-spare", "Spare router");

type Runtime = "openclaw" | "hermes";

/** One hosted agent on a saved provider, MINE by default, with the state the test moves it through. */
function agent(
	id: string,
	name: string,
	runtime: Runtime,
	authKind: "api_key" | "managed" = "api_key",
	provider = MINE,
) {
	const read = mutationDeploymentReadFixture({
		id,
		user_id: "usr_browser",
		name,
		app_id: "v2-browser",
		status: "running",
		created_at: "2026-07-15T00:00:00Z",
		upgrade_available: false,
		compute_subscription: null,
		config_info: {
			compute_plan_slug: "compute_basic",
			runtime,
			ai_provider_auth_kind: authKind,
			runtime_configuration: {
				providers: [{ provider_id: provider.provider_id, auth_kind: "managed", models: [] }],
				primary_model: { provider_id: provider.provider_id, model: MODEL },
				features: [],
			},
		},
	});
	return { read, state: "running" as "running" | "updating", notApplied: false };
}

type Agent = ReturnType<typeof agent>;

function currentRead({ read, state, notApplied }: Agent) {
	const status = read.resource.status;
	if (!status) return read;
	const ready = status.conditions?.filter((condition) => condition.type === "Ready") ?? [];
	return {
		...read,
		resource: {
			...read.resource,
			status: {
				...status,
				summary_state: state,
				conditions: notApplied
					? [
							...ready,
							{
								type: "Degraded" as const,
								status: "True" as const,
								observedGeneration: 1,
								reason: "ProviderKeyNotApplied",
								message: "The AI key change did not reach this agent. Apply it again.",
								lastTransitionTime: "2026-07-15T00:00:00Z",
							},
						]
					: ready,
			},
		},
	};
}

type PrimaryModel = { provider_id: string; model: string };

type Change = { id: string; body: Record<string, unknown>; key: string };

async function reply(route: Route, body: unknown, status = 200) {
	await route.fulfill({
		status,
		headers: { "Access-Control-Allow-Origin": "*" },
		contentType: "application/json",
		body: JSON.stringify(body),
	});
}

async function preflight(route: Route): Promise<boolean> {
	if (route.request().method() !== "OPTIONS") return false;
	await route.fulfill({
		status: 204,
		headers: {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, POST, PATCH",
			"Access-Control-Allow-Headers": "Authorization, Content-Type, If-Match, Idempotency-Key",
		},
	});
	return true;
}

/** Stubs both APIs. A change stays unfinished until `finish` says how it ended. */
async function stub(
	page: Page,
	agents: Agent[],
	refusal?: { status: number; code: string },
	answer: Promise<void> = Promise.resolve(),
	listing: { cloudAgents?: unknown[]; after?: Promise<void> } = {},
) {
	const changes: Change[] = [];
	// Reads of one deployment: a change that goes out at once needs none.
	const reads: string[] = [];
	const results = new Map<string, "applied" | "failed">();
	const operation = (id: string) => {
		const result = results.get(id);
		return {
			name: `operations/${id}`,
			metadata: {
				deploymentId: id.replace(/^key-\d+-/, ""),
				verb: "update",
				targetGeneration: 2,
				manifestETag: "etag",
				createTime: new Date().toISOString(),
				updateTime: new Date().toISOString(),
			},
			done: result !== undefined,
			error: result === "failed" ? { code: 13, message: "The operation failed." } : null,
			response: null,
		};
	};

	await stubHostedApi(page, {
		deployments: agents.map((item) => item.read),
		cloudAgents: listing.cloudAgents,
	});
	await page.route(`${CLOUD_API}/v1/ai-providers`, (route) =>
		reply(route, { providers: [MINE, SPARE] }),
	);
	await page.route(`${CLOUD_API}/v1/ai-providers/accept`, async (route) => {
		if (await preflight(route)) return;
		await reply(route, { status: "ready", provider: MINE });
	});
	await page.route(`${DEPLOY_API}/v2/ai-providers/managed/models`, (route) =>
		reply(route, { models: [] }),
	);
	await page.route(`${DEPLOY_API}/v2/deployments`, async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		await listing.after;
		await reply(route, agents.map(currentRead));
	});
	await page.route(`${DEPLOY_API}/v2/deployments/*`, async (route) => {
		if (await preflight(route)) return;
		const request = route.request();
		const id = new URL(request.url()).pathname.split("/").at(-1) ?? "";
		const found = agents.find((item) => item.read.resource.id === id);
		if (!found) return route.fallback();
		if (request.method() === "PATCH") {
			changes.push({
				id,
				body: request.postDataJSON(),
				key: request.headers()["idempotency-key"] ?? "",
			});
			// Numbered as it arrives: a held reply answers after later changes came in.
			const number = changes.length;
			if (refusal) return reply(route, { ...refusal, detail: "refused" }, refusal.status);
			// The record changes when the change is accepted, before the agent has it.
			const sent = request.postDataJSON() as { primary_model?: PrimaryModel };
			const configuration = found.read.resource.spec.runtime_configuration;
			if (sent.primary_model) configuration.primary_model = sent.primary_model;
			await answer;
			found.state = "updating";
			return reply(route, operation(`key-${number}-${id}`), 202);
		}
		reads.push(id);
		await reply(route, currentRead(found));
	});
	await page.route(`${DEPLOY_API}/v2/operations/*`, async (route) => {
		if (await preflight(route)) return;
		await reply(route, operation(new URL(route.request().url()).pathname.split("/").at(-1) ?? ""));
	});

	/** End every change of one agent that is still running, as its job would. */
	const finish = (target: Agent, result: "applied" | "failed") => {
		for (const [index, change] of changes.entries()) {
			const id = `key-${index + 1}-${change.id}`;
			if (change.id === target.read.resource.id && !results.has(id)) results.set(id, result);
		}
		target.state = "running";
		target.notApplied = result === "failed";
	};
	return { changes, reads, finish };
}

async function expectNoSidewaysScroll(page: Page) {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
}

/** The card of a saved provider, found by the button only it has. */
const card = (page: Page, label: string) =>
	page
		.getByRole("button", { name: `Edit ${label}`, exact: true })
		.locator("xpath=ancestor::div[contains(@class, 'h-full')][1]");

test("each provider says which agents use it", async ({ page }, testInfo) => {
	const errors = collectBrowserErrors(page);
	const long = "Wolfeschlegelsteinhausenbergerdorff".padEnd(60, "x");
	const ada = agent("hdep_ada1", "agent-1", "openclaw");
	const hal = agent("hdep_hal1", "Hal", "hermes");
	const other = agent("hdep_long", long, "openclaw", "api_key", SPARE);
	const twin = agent("hdep_twin", "Hal", "openclaw", "api_key", SPARE);
	let answer = () => {};
	const after = new Promise<void>((resolve) => {
		answer = resolve;
	});
	await stub(page, [ada, hal, other, twin], undefined, undefined, {
		// The owner renamed one agent; the others are known by their deployment's name.
		cloudAgents: [
			{
				id: ada.read.agent_id,
				name: "agent-1",
				default_name: "agent-1",
				display_name: "Ada",
				agent_type: "openclaw",
				machine_name: "agent-1",
				os: "linux",
				last_seen_at: null,
			},
		],
		after,
	});
	await page.goto("/ai-providers");
	await expect(card(page, "My router")).toBeVisible();
	const anyLine = page.getByText(/^(Used by |No Cloud Agent uses)/);
	await expect(anyLine).toHaveCount(0);
	answer();
	await expect(card(page, "My router").getByText("Used by Ada and Hal (Hermes).")).toBeVisible();
	await expect(
		card(page, "Spare router").getByText(`Used by ${long} and Hal (OpenClaw).`),
	).toBeVisible();
	// The managed entry: every agent here has a key of its own.
	await expect(page.getByText("No Cloud Agent uses this.")).toHaveCount(1);
	await expect(anyLine).toHaveCount(3);
	for (const line of await anyLine.all()) {
		expect(await line.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
	}
	await expectNoSidewaysScroll(page);
	await page.screenshot({
		path: testInfo.outputPath("providers.png"),
		fullPage: true,
		animations: "disabled",
	});
	expect(errors, errors.join(" | ")).toEqual([]);
});

test("saving a new key sends it to every agent that uses the provider", async ({
	page,
}, testInfo) => {
	const errors = collectBrowserErrors(page);
	const ada = agent("hdep_ada", "Ada", "openclaw");
	const hal = agent("hdep_hal", "Hal", "hermes");
	let answer = () => {};
	const held = new Promise<void>((resolve) => {
		answer = resolve;
	});
	const { changes, reads, finish } = await stub(page, [ada, hal], undefined, held);
	// What the page asks of the browser for each change: to finish it even if the page closes.
	await page.addInitScript(() => {
		const sent: boolean[] = [];
		const original = window.fetch;
		const recording = (input: RequestInfo | URL, init?: RequestInit) => {
			if (input instanceof Request && input.method === "PATCH") sent.push(input.keepalive);
			return original(input, init);
		};
		window.fetch = recording as typeof window.fetch;
		Object.assign(window, { patchKeepalive: sent });
	});
	await page.goto("/ai-providers");
	await page.getByRole("button", { name: "Edit My router", exact: true }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("API key", { exact: true }).fill(FAKE_KEY);
	await expect(
		dialog.getByText(
			"Saving sends the new key to Ada and Hal. Hal restarts for a moment to use it. A reply in progress may be cut off.",
		),
	).toBeVisible();
	await expectNoSidewaysScroll(page);
	await page.screenshot({ path: testInfo.outputPath("dialog-before.png"), animations: "disabled" });

	await dialog.getByRole("button", { name: "Save settings", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByText("Key saved. Applying it to Ada and Hal.")).toBeVisible();
	await expect.poll(() => changes.length).toBe(2);
	const keepOpen = page.getByText("Keep this page open until this is done.");
	await expect(keepOpen).toBeVisible();
	expect(reads).toEqual([]);
	expect(
		await page.evaluate(() => (window as unknown as { patchKeepalive: boolean[] }).patchKeepalive),
	).toEqual([true, true]);
	await page.screenshot({ path: testInfo.outputPath("sending.png") });
	answer();
	await expect(keepOpen).toHaveCount(0);
	await expect(page.getByText("Key saved. Applying it to Ada and Hal.")).toBeVisible();
	for (const change of changes) {
		expect(change.body).toEqual({
			ai_provider_auth_kind: "api_key",
			ai_provider_id: MINE.provider_id,
			provider_ids: [MINE.provider_id],
		});
	}
	expect(new Set(changes.map((change) => change.key)).size).toBe(2);
	// Accepted is not applied.
	await expect(page.getByText(/will use it from the next message/)).toHaveCount(0);
	await page.screenshot({ path: testInfo.outputPath("applying.png") });

	finish(ada, "applied");
	finish(hal, "failed");
	const stuck = page.getByText(
		"Key saved, but Hal still uses the old key. Open the agent and choose Apply again.",
	);
	await expect(stuck).toBeVisible();
	await expect(page.getByText("Ada will use it from the next message.")).toBeVisible();
	await expectNoSidewaysScroll(page);
	await page.screenshot({ path: testInfo.outputPath("one-failed.png") });
	expect(errors, errors.join(" | ")).toEqual([]);
});

test("saving a key that no agent uses says so, before and after", async ({ page }, testInfo) => {
	const errors = collectBrowserErrors(page);
	const { changes } = await stub(page, [agent("hdep_ada", "Ada", "openclaw", "api_key", SPARE)]);
	await page.goto("/ai-providers");
	await page.getByRole("button", { name: "Edit My router", exact: true }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("API key", { exact: true }).fill(FAKE_KEY);
	await expect(dialog.getByText("No Cloud Agent uses this provider.")).toBeVisible();
	await dialog.getByRole("button", { name: "Save settings", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByText("Key saved. No Cloud Agent uses this provider.")).toBeVisible();
	await expectNoSidewaysScroll(page);
	await page.screenshot({ path: testInfo.outputPath("no-agent.png") });
	expect(changes).toEqual([]);
	expect(errors, errors.join(" | ")).toEqual([]);
});

const NEW_CHAT =
	"Start a new chat to use it. Chats that are already open keep their old model, and stop working if you changed the provider.";
const RESTARTS =
	"This agent restarts for a moment when you save. A reply in progress may be cut off.";
const NOT_REACHED = "The last AI key change did not reach this agent.";

// Middle of the screen, clear of fixed bars.
const centre = (target: Locator) =>
	target.evaluate((node) => node.scrollIntoView({ block: "center" }));

async function openTab(page: Page, target: Agent) {
	await page.goto(`/agents/${target.read.agent_id}/model-provider`);
	await expect(page.getByLabel("Model for this agent")).toBeVisible();
}

const save = (page: Page) => page.getByRole("button", { name: "Save changes", exact: true });
const applyAgain = (page: Page) => page.getByRole("button", { name: "Apply again", exact: true });

test("a new model is saved, being applied, then applied", async ({ page }, testInfo) => {
	const errors = collectBrowserErrors(page);
	const hal = agent("hdep_hal", "Hal", "hermes");
	const { changes, finish } = await stub(page, [hal]);
	await openTab(page, hal);
	const model = page.getByLabel("Model for this agent");
	await expect(model).toHaveValue(MODEL);
	await expect(
		page.getByText(
			"Saving here, or saving a new key for this provider, sets the agent to this model.",
		),
	).toBeVisible();
	await expect(page.getByText(RESTARTS)).toBeVisible();
	await expect(page.getByText(NEW_CHAT)).toHaveCount(0);
	await expect(page.getByText(/The agent keeps its current model/)).toHaveCount(0);
	await expect(save(page)).toBeDisabled();

	await model.fill("openai/gpt-4.1");
	await expect(page.getByText(NEW_CHAT)).toBeVisible();
	// Focus order: model, Save, then Apply again.
	await model.focus();
	await page.keyboard.press("Tab");
	await expect(save(page)).toBeFocused();
	await expectNoSidewaysScroll(page);
	await centre(save(page));
	await page.screenshot({ path: testInfo.outputPath("tab-changed.png") });

	await save(page).click();
	const applying = page.getByText(
		"Saved. Being applied to this agent. This can take a few minutes.",
	);
	await expect(applying).toBeVisible();
	await expect(applyAgain(page)).toBeDisabled();
	await expect(page.getByText(/^Applied\./)).toHaveCount(0);
	expect(changes.map((change) => change.body)).toEqual([
		{
			ai_provider_auth_kind: "api_key",
			ai_provider_id: MINE.provider_id,
			provider_ids: [MINE.provider_id],
			primary_model: { provider_id: MINE.provider_id, model: "openai/gpt-4.1" },
		},
	]);
	await centre(applying);
	await page.screenshot({ path: testInfo.outputPath("tab-applying.png") });

	finish(hal, "applied");
	await expect(model).toHaveValue("openai/gpt-4.1");
	const applied = page.getByText("Applied. The agent uses these settings from the next message.");
	await expect(applied).toBeVisible();
	await expect(page.getByText(NEW_CHAT)).toBeVisible();
	await centre(applied);
	await page.screenshot({ path: testInfo.outputPath("tab-applied.png") });
	// Typing again is not applied, so nothing says it is.
	await model.fill("openai/gpt-4.1-mini");
	await expect(applied).toHaveCount(0);
	expect(errors, errors.join(" | ")).toEqual([]);
});

test("a change that did not reach the agent says so and can be applied again", async ({
	page,
}, testInfo) => {
	const ada = agent("hdep_ada", "Ada", "openclaw");
	ada.notApplied = true;
	const { changes, finish } = await stub(page, [ada]);
	await openTab(page, ada);
	const notice = page.getByRole("alert").filter({ hasText: NOT_REACHED });
	await expect(notice).toBeVisible();
	await expect(page.getByText(RESTARTS)).toHaveCount(0);
	await expectNoSidewaysScroll(page);
	await page.screenshot({ path: testInfo.outputPath("tab-not-applied.png") });
	await expect(applyAgain(page)).toHaveCount(1);
	await centre(applyAgain(page));
	await page.screenshot({ path: testInfo.outputPath("tab-apply-again.png") });

	await applyAgain(page).click();
	await expect(page.getByText(/Being applied to this agent/)).toBeVisible();
	await expect(notice).toHaveCount(0);
	finish(ada, "failed");
	await expect(notice).toBeVisible();
	await expect(page.getByText(/^Applied\./)).toHaveCount(0);

	await applyAgain(page).click();
	await expect.poll(() => changes.length).toBe(2);
	finish(ada, "applied");
	await expect(page.getByText(/^Applied\./)).toBeVisible();
	await expect(notice).toHaveCount(0);
	await expect(page.getByText(NEW_CHAT)).toHaveCount(0);

	const body = {
		ai_provider_auth_kind: "api_key",
		ai_provider_id: MINE.provider_id,
		provider_ids: [MINE.provider_id],
	};
	expect(changes.map((change) => change.body)).toEqual([body, body]);
	expect(changes[0]?.key).not.toBe(changes[1]?.key);
});

test("another provider needs a model", async ({ page }, testInfo) => {
	const ada = agent("hdep_ada", "Ada", "openclaw");
	const { changes } = await stub(page, [ada]);
	await openTab(page, ada);
	await page.getByRole("button", { name: /Spare router/ }).click();
	const model = page.getByLabel("Model for this agent");
	await expect(model).toHaveValue("");
	const reason = page.getByText("Enter a model for Spare router.");
	await expect(reason).toBeVisible();
	await expect(save(page)).toBeDisabled();
	await expect(applyAgain(page)).toBeDisabled();
	await centre(reason);
	await page.screenshot({ path: testInfo.outputPath("tab-needs-model.png") });

	await model.fill(MODEL);
	await expect(reason).toHaveCount(0);
	await save(page).click();
	await expect.poll(() => changes.length).toBe(1);
	expect(changes[0]?.body).toMatchObject({
		ai_provider_id: SPARE.provider_id,
		primary_model: { provider_id: SPARE.provider_id, model: MODEL },
	});
});

for (const [status, code, sentence] of [
	[409, "saved_key_missing", "iforge has no saved key for this provider."],
	[503, "saved_key_unavailable", "iforge couldn’t read your saved key just now."],
] as const) {
	test(`a refusal (${code}) says why and nothing looks applied`, async ({ page }, testInfo) => {
		const ada = agent("hdep_ada", "Ada", "openclaw");
		await stub(page, [ada], { status, code });
		await openTab(page, ada);
		await applyAgain(page).click();
		const why = page.getByRole("status").filter({ hasText: sentence });
		await expect(why).toBeVisible();
		await expect(page.getByText("Couldn't update agent settings")).toBeVisible();
		await expect(page.getByText("Agent state changed")).toHaveCount(0);
		await expect(page.getByText(/^Applied\./)).toHaveCount(0);
		await expect(applyAgain(page)).toBeEnabled();
		await expectNoSidewaysScroll(page);
		await centre(why);
		await page.screenshot({ path: testInfo.outputPath(`tab-${code}.png`) });
	});
}

test("a key that cannot be right is refused in the dialog's field", async ({ page }, testInfo) => {
	const { changes } = await stub(page, [agent("hdep_ada", "Ada", "openclaw")]);
	await page.goto("/ai-providers");
	await page.getByRole("button", { name: "Edit My router", exact: true }).click();
	const dialog = page.getByRole("dialog");
	const key = dialog.getByLabel("API key", { exact: true });
	const saveKey = dialog.getByRole("button", { name: "Save settings", exact: true });
	const sentence = dialog.getByText(
		"OpenRouter keys start with sk-or-v1-. Copy the whole key and try again.",
	);

	await key.pressSequentially("a");
	await expect(sentence).toHaveCount(0);
	await expect(saveKey).toBeDisabled();
	await key.pressSequentially("bc123");
	await key.blur();
	await expect(sentence).toBeVisible();
	await expect(key).toHaveAttribute("aria-invalid", "true");
	await expect(key).toHaveAttribute("aria-describedby", "provider-key-error");
	await expect(saveKey).toBeDisabled();
	await expectNoSidewaysScroll(page);
	await page.screenshot({
		path: testInfo.outputPath("dialog-wrong-key.png"),
		animations: "disabled",
	});

	await key.fill("sk-or-v1-fake with space");
	await expect(
		dialog.getByText("This key has a space in it. Copy the whole key and try again."),
	).toBeVisible();
	await key.fill(FAKE_KEY);
	await expect(key).not.toHaveAttribute("aria-invalid", "true");
	await expect(saveKey).toBeEnabled();
	// A blank field keeps the saved key.
	await key.fill("");
	await expect(saveKey).toBeEnabled();
	expect(changes).toEqual([]);
});

const KEY_STAYS = "This agent keeps using its current key, so you need a new agent for this.";

const choice = (page: Page, name: RegExp) =>
	page.getByTestId("provider-choice-grid").getByRole("button", { name });

test("an agent on a saved key cannot be moved off it, and is told why", async ({
	page,
}, testInfo) => {
	const ada = agent("hdep_ada", "Ada", "openclaw");
	const { changes } = await stub(page, [ada]);
	await openTab(page, ada);
	for (const name of [/^iforge AI/, /^Configure inside agent/]) {
		await expect(choice(page, name)).toBeDisabled();
		await expect(choice(page, name)).toContainText(KEY_STAYS);
	}
	await expect(choice(page, /Spare router/)).toBeEnabled();
	await expectNoSidewaysScroll(page);
	await centre(choice(page, /^Configure inside agent/));
	await page.screenshot({ path: testInfo.outputPath("tab-key-stays.png") });
	expect(changes).toEqual([]);
});

test("an agent that is not on a saved key chooses as before", async ({ page }) => {
	const ada = agent("hdep_ada", "Ada", "openclaw", "managed");
	const { changes } = await stub(page, [ada]);
	await page.goto(`/agents/${ada.read.agent_id}/model-provider`);
	await expect(choice(page, /^iforge AI/)).toBeEnabled();
	await expect(page.getByText(KEY_STAYS)).toHaveCount(0);
	await choice(page, /^Configure inside agent/).click();
	await save(page).click();
	await expect.poll(() => changes.length).toBe(1);
	expect(changes[0]?.body).toMatchObject({ ai_provider_auth_kind: "unmanaged" });
});
