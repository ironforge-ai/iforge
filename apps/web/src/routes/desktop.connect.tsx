import { createFileRoute, notFound } from "@tanstack/react-router";
import { routeHeadTitle } from "@/lib/document-title";
import { DesktopConnectPage } from "@/pages/desktop-connect";

export const Route = createFileRoute("/desktop/connect")({
	// iforge D-11: web never opens the Desktop handoff, so the launch page does not exist.
	beforeLoad: () => {
		throw notFound();
	},
	head: () => routeHeadTitle("Open iforge Desktop"),
	component: DesktopConnectPage,
});
