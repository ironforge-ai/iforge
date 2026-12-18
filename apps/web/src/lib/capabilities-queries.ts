import type { OpenApiClient } from "@/lib/api";

/**
 * Deployment-wide feature flags (`GET /v1/capabilities`). Surfaces branch on
 * these to name why a section is unavailable instead of showing an empty one.
 */
export function capabilitiesQueryOptions(api: OpenApiClient) {
	return api.queryOptions("get", "/v1/capabilities", {}, { staleTime: 60_000 });
}
