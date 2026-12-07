import { describe, expect, test } from "bun:test";
import {
	DEFAULT_DEPLOY_RUNTIME,
	defaultDeployRuntime,
	deployAgentNameAfterRuntimeChange,
} from "@/hosted/billing/deploy/deploy-defaults";

describe("deploy wizard defaults", () => {
	test("follows runtime display names until the agent name is edited", () => {
		expect(
			deployAgentNameAfterRuntimeChange({
				currentName: "Hermes",
				hasBeenEdited: false,
				runtime: "openclaw",
			}),
		).toBe("OpenClaw");
		expect(
			deployAgentNameAfterRuntimeChange({
				currentName: "Research Assistant",
				hasBeenEdited: true,
				runtime: "hermes",
			}),
		).toBe("Research Assistant");
	});
});

describe("default deploy runtime", () => {
	test("is the only offered runtime when the build limits the list", () => {
		expect(defaultDeployRuntime({ VITE_IFORGE_HOSTED_RUNTIMES: "openclaw" })).toBe("openclaw");
	});

	test("keeps the product default when it is offered or the flag is unset", () => {
		expect(defaultDeployRuntime({})).toBe("hermes");
		expect(defaultDeployRuntime({ VITE_IFORGE_HOSTED_RUNTIMES: "openclaw,hermes" })).toBe("hermes");
	});

	test("the module constant is a runtime this build offers", () => {
		expect(defaultDeployRuntime()).toBe(DEFAULT_DEPLOY_RUNTIME);
	});
});
