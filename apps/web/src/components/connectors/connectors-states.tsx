import { connectorStateCopy, connectorsEmptyState } from "@iforge/shared/view";
import { Plug } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/api-errors";

/**
 * K1: the backend has no connector credentials. This is a configuration fault,
 * not an empty catalog, so it names the cause and offers one way to re-check.
 */
export function ConnectorsNotConfiguredState({
	isChecking,
	onCheck,
}: {
	isChecking: boolean;
	onCheck: () => void;
}) {
	const copy = connectorStateCopy.notConfigured;
	return (
		<div role="alert">
			<EmptyState
				variant="page"
				icon={Plug}
				title={copy.title}
				description={copy.body}
				action={
					<Button variant="outline" size="sm" disabled={isChecking} onClick={onCheck}>
						{isChecking ? (
							<>
								<Spinner />
								Checking…
							</>
						) : (
							copy.action
						)}
					</Button>
				}
			/>
		</div>
	);
}

export type ConnectorsListContent =
	| { kind: "not_configured" }
	| { kind: "error" }
	| { kind: "loading" }
	| { kind: "empty"; title: string; body: string }
	| { kind: "grid" };

/**
 * Which body the Connectors list shows. K1 wins over everything the catalog
 * read says: an unconfigured backend answers that read with an error, and a
 * catalog it could not build is not an empty one.
 */
export function connectorsListContent({
	configured,
	error,
	isLoading,
	items,
	query,
}: {
	configured: boolean;
	error: Error | null;
	isLoading: boolean;
	items: readonly unknown[];
	query: string;
}): ConnectorsListContent {
	if (!configured) return { kind: "not_configured" };
	if (error) return { kind: "error" };
	if (isLoading) return { kind: "loading" };
	if (items.length === 0) {
		const { title, body } = connectorsEmptyState({ configured, query });
		return { kind: "empty", title, body };
	}
	return { kind: "grid" };
}

export type ConnectorDetailUnavailableState = "not_configured" | "not_allowlisted" | "error";

/**
 * Why a connector detail page has no catalog entry. A 503 means the backend has
 * no connector credentials (K1); a 404, or no error at all, means the connector
 * is not on the allowlist (K6, a direct link or a stale tab); anything else is
 * a real failure the caller shows with Retry.
 */
export function connectorDetailUnavailableState(error: unknown): ConnectorDetailUnavailableState {
	if (error === null || error === undefined) return "not_allowlisted";
	if (error instanceof ApiError) {
		if (error.status === 503) return "not_configured";
		if (error.status === 404) return "not_allowlisted";
	}
	return "error";
}

/** K6: this connector is not on the allowlist. It cannot succeed on retry, so there is no action. */
export function ConnectorUnavailableState() {
	const copy = connectorStateCopy.notAllowlisted;
	return <EmptyState variant="page" icon={Plug} title={copy.title} description={copy.body} />;
}
