import { describe, expect, test } from "bun:test";
import { deploymentTerminalIsAvailable } from "@/hosted/deployment-status";
import { isTerminalWithheld, offeredHostedRuntimes } from "@/hosted/hosted-build-flags";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";
import { HOSTED_AGENT_SECTION_IDS, hostedAgentVisibleSectionIds } from "@/lib/navigation-model";

describe("isTerminalWithheld", () => {
	test("is true only for the exact string true", () => {
		expect(isTerminalWithheld({ VITE_IFORGE_TERMINAL_WITHHELD: "true" })).toBe(true);
		expect(isTerminalWithheld({ VITE_IFORGE_TERMINAL_WITHHELD: "false" })).toBe(false);
		expect(isTerminalWithheld({ VITE_IFORGE_TERMINAL_WITHHELD: "" })).toBe(false);
		expect(isTerminalWithheld({ VITE_IFORGE_TERMINAL_WITHHELD: "TRUE " })).toBe(false);
		expect(isTerminalWithheld({})).toBe(false);
	});
});

describe("terminal withheld navigation", () => {
	test("drops the terminal section only when withheld", () => {
		expect(hostedAgentVisibleSectionIds(true, true)).not.toContain("terminal");
		expect(hostedAgentVisibleSectionIds(true, false)).toEqual([...HOSTED_AGENT_SECTION_IDS]);
		expect(hostedAgentVisibleSectionIds(true, false)).toContain("terminal");
	});
});

describe("terminal withheld availability", () => {
	test("a running deployment has no terminal when withheld", () => {
		const running = hostedDeploymentFixture({ status: "running" });
		expect(deploymentTerminalIsAvailable(running)).toBe(true);
		expect(deploymentTerminalIsAvailable(running, { terminalWithheld: true })).toBe(false);
		expect(deploymentTerminalIsAvailable(running, { terminalWithheld: false })).toBe(true);
	});
});

describe("offeredHostedRuntimes", () => {
	test("offers only the listed runtimes", () => {
		expect(offeredHostedRuntimes({ VITE_IFORGE_HOSTED_RUNTIMES: "openclaw" })).toEqual([
			"openclaw",
		]);
		expect(offeredHostedRuntimes({ VITE_IFORGE_HOSTED_RUNTIMES: " openclaw , nope " })).toEqual([
			"openclaw",
		]);
	});

	test("keeps the order of HOSTED_RUNTIMES, not the list", () => {
		expect(offeredHostedRuntimes({ VITE_IFORGE_HOSTED_RUNTIMES: "hermes,openclaw" })).toEqual([
			"openclaw",
			"hermes",
		]);
	});

	test("falls back to every runtime when unset, empty or unrecognised", () => {
		expect(offeredHostedRuntimes({})).toEqual(["openclaw", "hermes"]);
		expect(offeredHostedRuntimes({ VITE_IFORGE_HOSTED_RUNTIMES: "" })).toEqual([
			"openclaw",
			"hermes",
		]);
		expect(offeredHostedRuntimes({ VITE_IFORGE_HOSTED_RUNTIMES: "nope" })).toEqual([
			"openclaw",
			"hermes",
		]);
	});
});
