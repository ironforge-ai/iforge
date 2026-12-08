import { describe, expect, test } from "bun:test";
import {
	currentServingAdvisory,
	deploymentPollingState,
	deploymentRuntimeUiIsReady,
	hasCurrentRuntimeHealthDegradation,
} from "@/hosted/deployment-status";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";

/**
 * The /v2 contract makes `status.conditions` optional (default []), and the hosted billing
 * service omits it. The agent page crashed on such a deployment in the 06.4.3-18 walk
 * ("e.conditions is not iterable"; "reading 'find'" of undefined).
 */
function withoutConditions() {
	const deployment = hostedDeploymentFixture();
	const status = { ...deployment.resource.status } as Record<string, unknown>;
	delete status.conditions;
	return {
		...deployment,
		resource: { ...deployment.resource, status },
	} as unknown as typeof deployment;
}

describe("a deployment status without conditions", () => {
	test("reads as no degradation and no advisory", () => {
		const deployment = withoutConditions();
		const status = deployment.resource.status;
		expect(status).toBeDefined();
		if (!status) return;
		expect(hasCurrentRuntimeHealthDegradation(status)).toBe(false);
		expect(currentServingAdvisory(status)).toBeNull();
	});

	test("does not throw when judging runtime UI readiness or polling", () => {
		const deployment = withoutConditions();
		expect(() => deploymentRuntimeUiIsReady(deployment)).not.toThrow();
		expect(() => deploymentPollingState([deployment], new Map(), Date.now())).not.toThrow();
	});
});
