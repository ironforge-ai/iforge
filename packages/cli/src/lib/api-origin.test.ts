import { describe, expect, test } from "bun:test";
import { DESTINATIONS } from "@iforge/shared";
import {
	canonicalApiOrigin,
	normalizeCloudApiBaseUrl,
	normalizeHostedDeployApiBaseUrl,
} from "./api-origin";

describe("the authority's origins route through this module's validation", () => {
	test("the cloud API origin survives normalizeCloudApiBaseUrl unchanged", () => {
		expect(normalizeCloudApiBaseUrl(DESTINATIONS.cloudApiOrigin)).toBe(DESTINATIONS.cloudApiOrigin);
		expect(canonicalApiOrigin(DESTINATIONS.cloudApiOrigin)).toBe(DESTINATIONS.cloudApiOrigin);
	});

	test("the deploy API origin survives normalizeHostedDeployApiBaseUrl unchanged", () => {
		expect(normalizeHostedDeployApiBaseUrl(DESTINATIONS.deployApiOrigin)).toBe(
			DESTINATIONS.deployApiOrigin,
		);
		expect(normalizeHostedDeployApiBaseUrl(`${DESTINATIONS.deployApiOrigin}/v2`)).toBe(
			DESTINATIONS.deployApiOrigin,
		);
	});

	test("the validation the authority is routed through still refuses hostile authorities", () => {
		expect(() => normalizeCloudApiBaseUrl("https://user:pw@cloud-api.iforge.dev")).toThrow(
			"must not contain credentials",
		);
		expect(() => normalizeCloudApiBaseUrl("https://cloud-api.iforge.dev?x=1")).toThrow(
			"must not contain a query or fragment",
		);
		expect(() => normalizeCloudApiBaseUrl("http://cloud-api.iforge.dev")).toThrow("must use HTTPS");
		expect(() => normalizeCloudApiBaseUrl("https://cloud-api.iforge.dev/v1")).toThrow(
			"must not contain a non-root path",
		);
	});
});
