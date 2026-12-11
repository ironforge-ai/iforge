import { DESTINATIONS } from "@iforge/shared/destinations";
import type { NotificationConstructorOptions } from "electron";

export function desktopUpdateNotification(
	version: string,
	ready: boolean,
): NotificationConstructorOptions {
	return {
		title: "iforge Desktop",
		body: ready
			? `iforge Desktop ${version} is ready — restart to update`
			: `iforge Desktop ${version} is available — download the new version`,
	};
}

export function desktopUpdateDownloadUrl(version: string): string {
	if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version))
		throw new Error("Invalid Desktop download version.");
	return `${DESTINATIONS.githubUrl}/releases/tag/desktop-v${encodeURIComponent(version)}`;
}
