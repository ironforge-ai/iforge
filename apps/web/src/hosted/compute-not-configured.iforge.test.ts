/**
 * Fork-owned pin for quick-261203-jg4 (G-15 follow-up): when agent compute is
 * not configured, the agent rail lists the connected agents and settles on
 * "No Agents yet" instead of a dead Retry. It sits beside the hosted code and
 * outside upstream-tracked tests (03.1 D-02).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type ErrorsModule = typeof import("@/hosted/billing/errors");
type UnifiedModule = typeof import("@/hosted/use-unified-agent-list");
type ClientModule = typeof import("@/hosted/billing/billing-client");
type Env = Parameters<UnifiedModule["computeNotConfiguredConnectedTiles"]>[0]["cloudEnvs"][number];

let errorsModule: ErrorsModule | null = null;
let unifiedModule: UnifiedModule | null = null;
let clientModule: ClientModule | null = null;

beforeAll(async () => {
	process.env.VITE_IFORGE_API_URL = "http://localhost:8000";
	process.env.VITE_IFORGE_DEPLOY_API_URL = "http://localhost:50021";
	process.env.VITE_CLERK_PUBLISHABLE_KEY = "pk_test_dummy";
	errorsModule = await import("@/hosted/billing/errors");
	unifiedModule = await import("@/hosted/use-unified-agent-list");
	clientModule = await import("@/hosted/billing/billing-client");
});

function errors(): ErrorsModule {
	if (!errorsModule) throw new Error("errors module was not loaded");
	return errorsModule;
}

function isComputeNotConfiguredError(error: unknown): boolean {
	const fn = (errors() as Partial<ErrorsModule>).isComputeNotConfiguredError;
	if (!fn) throw new Error("isComputeNotConfiguredError was not loaded");
	return fn(error);
}

function unwrapDeploy(result: Parameters<ClientModule["unwrapDeploy"]>[0]) {
	if (!clientModule) throw new Error("billing-client module was not loaded");
	return clientModule.unwrapDeploy(result);
}

function computeNotConfiguredConnectedTiles(
	args: Parameters<UnifiedModule["computeNotConfiguredConnectedTiles"]>[0],
) {
	const fn = (unifiedModule as Partial<UnifiedModule> | null)?.computeNotConfiguredConnectedTiles;
	if (!fn) throw new Error("computeNotConfiguredConnectedTiles was not loaded");
	return fn(args);
}

function env(id: string, name: string): Env {
	return {
		id,
		name,
		default_name: name,
		machine_id: `${id}-machine`,
		machine_name: name,
		agent_type: "openclaw",
		agent_version: null,
		os: "linux",
		last_seen_at: null,
		last_sync_at: null,
		last_sync_error: null,
		last_revision_seen: null,
		sort_order: 0,
		queue_depth_high_water: 0,
		dropped_count: 0,
		sync_enabled: true,
		explicit_identity: false,
		default_project_id: "22222222-2222-4222-8222-222222222222",
	};
}

const COMPUTE_PAYLOAD = {
	detail: { code: "compute_unavailable", message: "Agent compute is not available right now." },
};

describe("isComputeNotConfiguredError", () => {
	test("a 503 compute_unavailable with no Retry-After is compute not configured", () => {
		const error = new (errors().BillingApiError)(503, "", COMPUTE_PAYLOAD);
		expect(isComputeNotConfiguredError(error)).toBe(true);
	});

	test("a 503 compute_unavailable with Retry-After is a transient outage", () => {
		const error = new (errors().BillingApiError)(503, "", COMPUTE_PAYLOAD, "30");
		expect(error.retryAfter).toBe("30");
		expect(isComputeNotConfiguredError(error)).toBe(false);
	});

	test("every other failure is not compute not configured", () => {
		const { BillingApiError, BillingNetworkError } = errors();
		const upstream = { detail: { code: "compute_upstream_error", message: "x" } };
		expect(isComputeNotConfiguredError(new BillingApiError(503, "Service Unavailable"))).toBe(
			false,
		);
		expect(isComputeNotConfiguredError(new BillingApiError(502, "", upstream))).toBe(false);
		expect(isComputeNotConfiguredError(new BillingApiError(500, "", COMPUTE_PAYLOAD))).toBe(false);
		expect(isComputeNotConfiguredError(new BillingNetworkError("offline"))).toBe(false);
		expect(isComputeNotConfiguredError(new Error("compute_unavailable"))).toBe(false);
		expect(isComputeNotConfiguredError(null)).toBe(false);
	});
});

describe("computeNotConfiguredConnectedTiles", () => {
	test("lists every /v1/agents agent as a connected tile", () => {
		const a = env("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "A");
		const b = env("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "B");
		const tiles = computeNotConfiguredConnectedTiles({
			cloudEnvs: [a, b],
			legacyEnvIds: new Set(),
			showLegacyAgents: false,
		});
		expect(tiles?.map((tile) => tile.id)).toEqual([a.id, b.id]);
		expect(tiles?.every((tile) => tile.source === "self-managed")).toBe(true);
	});

	test("an empty /v1/agents list is an empty, resolved list", () => {
		expect(
			computeNotConfiguredConnectedTiles({
				cloudEnvs: [],
				legacyEnvIds: new Set(),
				showLegacyAgents: false,
			}),
		).toEqual([]);
	});

	test("waits for legacy ownership", () => {
		expect(
			computeNotConfiguredConnectedTiles({
				cloudEnvs: [env("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "A")],
				legacyEnvIds: null,
				showLegacyAgents: false,
			}),
		).toBeNull();
	});

	test("respects legacy ownership", () => {
		const legacy = env("11111111-1111-4111-8111-111111111111", "L");
		const connected = env("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "C");
		const args = {
			cloudEnvs: [legacy, connected],
			legacyEnvIds: new Set([legacy.id]),
		};
		const hidden = computeNotConfiguredConnectedTiles({ ...args, showLegacyAgents: false });
		expect(hidden?.map((tile) => tile.id)).toEqual([connected.id]);
		const shown = computeNotConfiguredConnectedTiles({ ...args, showLegacyAgents: true });
		expect(shown?.find((tile) => tile.id === legacy.id)?.source).toBe("legacy-hosted");
		expect(shown?.find((tile) => tile.id === connected.id)?.source).toBe("self-managed");
	});
});

describe("sensor wiring", () => {
	const source = readFileSync(new URL("./use-unified-agent-list.ts", import.meta.url), "utf8");

	test("the sensor hands the sidebar the compute-not-configured tiles and signal", () => {
		expect(source).toContain("const computeNotConfiguredTiles = useMemo(");
		expect(source).toContain("isComputeNotConfiguredError(hosted.error)");
		expect(source).toContain("unified.computeNotConfiguredTiles ?? unified.tiles");
		expect(source).toContain("unified.computeNotConfiguredTiles !== null");
		expect(source).toContain("onChange(null, false, false, false, null, false)");
	});
});

describe("rail copy follows the pinned compute_unavailable banner", () => {
	test("the rail sentence is the first sentence of the banner copy", () => {
		const error = new (errors().BillingApiError)(503, "", COMPUTE_PAYLOAD);
		const sentence = errors().normalizeBillingError(error);
		const first = sentence.slice(0, sentence.indexOf(". ") + 1);
		expect(first).toBe("Agent compute isn’t available right now.");
		const sidebar = readFileSync(new URL("../components/app-sidebar.tsx", import.meta.url), "utf8");
		expect(sidebar).toContain(`No Agents yet. ${first}`);
	});
});

describe("Retry-After reaches the classifier", () => {
	test("fromResponse keeps Retry-After", async () => {
		const error = await errors().BillingApiError.fromResponse(
			new Response(JSON.stringify(COMPUTE_PAYLOAD), {
				status: 503,
				headers: { "Content-Type": "application/json", "Retry-After": "30" },
			}),
		);
		expect(error.retryAfter).toBe("30");
		expect(isComputeNotConfiguredError(error)).toBe(false);
	});

	test("fromResponse without Retry-After stays compute not configured", async () => {
		const error = await errors().BillingApiError.fromResponse(
			new Response(JSON.stringify(COMPUTE_PAYLOAD), {
				status: 503,
				headers: { "Content-Type": "application/json" },
			}),
		);
		expect(error.retryAfter).toBeNull();
		expect(isComputeNotConfiguredError(error)).toBe(true);
	});

	test("unwrapDeploy keeps the deployments read's Retry-After", () => {
		let caught: unknown;
		try {
			unwrapDeploy({
				error: COMPUTE_PAYLOAD,
				response: new Response(null, { status: 503, headers: { "Retry-After": "5" } }),
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(errors().BillingApiError);
		const error = caught as InstanceType<ErrorsModule["BillingApiError"]>;
		expect(error.status).toBe(503);
		expect(error.retryAfter).toBe("5");
		expect(isComputeNotConfiguredError(error)).toBe(false);
	});

	test("unwrapDeploy without Retry-After stays compute not configured", () => {
		let caught: unknown;
		try {
			unwrapDeploy({ error: COMPUTE_PAYLOAD, response: new Response(null, { status: 503 }) });
		} catch (error) {
			caught = error;
		}
		expect(isComputeNotConfiguredError(caught)).toBe(true);
	});
});
