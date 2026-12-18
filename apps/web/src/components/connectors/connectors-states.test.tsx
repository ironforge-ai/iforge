import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const load = () => import("@/components/connectors/connectors-states");

const K1_TITLE = "Connectors aren't configured";
const K1_BODY =
	"Connectors aren't set up on this iforge deployment yet, so there is nothing to connect. Contact support to enable them.";

// renderToStaticMarkup escapes apostrophes, so compare against the escaped form.
function escaped(text: string) {
	return text.replaceAll("'", "&#x27;");
}

const base = { configured: true, error: null, isLoading: false, items: [], query: "" } as const;

test("ConnectorsNotConfiguredState renders K1 as an alert with the Plug tile and Check again", async () => {
	const { ConnectorsNotConfiguredState } = await load();
	const html = renderToStaticMarkup(
		<ConnectorsNotConfiguredState isChecking={false} onCheck={() => {}} />,
	);
	expect(html).toContain(escaped(K1_TITLE));
	expect(html).toContain(escaped(K1_BODY));
	expect(html).toContain("Check again");
	expect(html).toContain('role="alert"');
	expect(html).toContain("lucide-plug");
	expect(html.toLowerCase()).not.toContain("composio");
});

test("ConnectorsNotConfiguredState disables the button and reads Checking while it refetches", async () => {
	const { ConnectorsNotConfiguredState } = await load();
	const html = renderToStaticMarkup(<ConnectorsNotConfiguredState isChecking onCheck={() => {}} />);
	expect(html).toContain("Checking…");
	expect(html).not.toContain("Check again");
	expect(html).toContain("disabled");
});

test("connectorsListContent chooses not_configured before anything the catalog read says", async () => {
	const { connectorsListContent } = await load();
	expect(connectorsListContent({ ...base, configured: false }).kind).toBe("not_configured");
	// An unconfigured backend answers the catalog read with an error; K1 still wins.
	expect(connectorsListContent({ ...base, configured: false, error: new Error("503") }).kind).toBe(
		"not_configured",
	);
	expect(connectorsListContent({ ...base, configured: false, isLoading: true }).kind).toBe(
		"not_configured",
	);
});

test("connectorsListContent separates K2 no match from K3 empty catalog", async () => {
	const { connectorsListContent } = await load();
	const noMatch = connectorsListContent({ ...base, query: "zzz" });
	expect(noMatch).toEqual({ kind: "empty", title: "No matches", body: 'Nothing matches "zzz".' });
	const emptyCatalog = connectorsListContent(base);
	expect(emptyCatalog).toEqual({
		kind: "empty",
		title: "No connectors available",
		body: "Connectors aren't available for this account yet.",
	});
});

test("connectorsListContent chooses grid, error and loading for a configured backend", async () => {
	const { connectorsListContent } = await load();
	expect(connectorsListContent({ ...base, items: [{ name: "gmail" }] }).kind).toBe("grid");
	expect(connectorsListContent({ ...base, error: new Error("boom") }).kind).toBe("error");
	expect(connectorsListContent({ ...base, isLoading: true }).kind).toBe("loading");
});

test("connectorDetailUnavailableState maps the catalog read to a state", async () => {
	const { connectorDetailUnavailableState } = await load();
	const { ApiError, ApiNetworkError } = await import("@/lib/api-errors");
	expect(connectorDetailUnavailableState(new ApiError(503, "Composio not configured"))).toBe(
		"not_configured",
	);
	expect(connectorDetailUnavailableState(new ApiError(404, "Connector not found"))).toBe(
		"not_allowlisted",
	);
	expect(connectorDetailUnavailableState(null)).toBe("not_allowlisted");
	expect(connectorDetailUnavailableState(undefined)).toBe("not_allowlisted");
	expect(connectorDetailUnavailableState(new ApiError(500, "boom"))).toBe("error");
	expect(connectorDetailUnavailableState(new ApiNetworkError("offline"))).toBe("error");
});

test("ConnectorUnavailableState renders K6 with no retry and no vendor name", async () => {
	const { ConnectorUnavailableState } = await load();
	const html = renderToStaticMarkup(<ConnectorUnavailableState />);
	expect(html).toContain("Connector unavailable");
	expect(html).toContain(escaped("This connector isn't available on iforge."));
	expect(html).not.toContain("<button");
	expect(html).toContain("lucide-plug");
	expect(html.toLowerCase()).not.toContain("composio");
});
