import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_DEEP_LINK_SCHEME } from "@iforge/shared/desktop";
import { DASHBOARD_PARTITION, dashboardClerkOrigins } from "./dashboard-window";

// iforge (06.5-25, D-16): the desktop app registers one OS scheme, iforge-desktop, and trusts only
// iforge Clerk hosts. No Clawdi scheme or host is registered or trusted.

const DESKTOP_ROOT = join(import.meta.dir, "..");
const packageJson = JSON.parse(readFileSync(join(DESKTOP_ROOT, "package.json"), "utf8")) as {
	build: { protocols: { name: string; schemes: string[] }[] };
};

describe("desktop identity", () => {
	test("the deep-link scheme is iforge-desktop", () => {
		expect(DESKTOP_DEEP_LINK_SCHEME).toBe("iforge-desktop");
	});

	test("package.json registers that one scheme under dev.iforge.desktop and no other", () => {
		const { protocols } = packageJson.build;
		expect(protocols.map((protocol) => protocol.name)).toEqual(["dev.iforge.desktop"]);
		expect(protocols.flatMap((protocol) => protocol.schemes)).toEqual([DESKTOP_DEEP_LINK_SCHEME]);
	});

	test("the NSIS uninstaller removes the registry key of the registered scheme", () => {
		const nsh = readFileSync(join(DESKTOP_ROOT, "build", "installer.nsh"), "utf8");
		expect(nsh).toContain(`Software\\Classes\\${DESKTOP_DEEP_LINK_SCHEME}`);
	});

	test("the default Clerk origins are the operator-confirmed iforge hosts and no Clawdi host", () => {
		const origins = dashboardClerkOrigins();
		expect(origins).toEqual(["https://clerk.iforge.dev", "https://accounts.iforge.dev"]);
		expect(origins.join(" ")).not.toMatch(/clawdi/i);
	});

	test("the dashboard partition carries the iforge name", () => {
		expect(DASHBOARD_PARTITION).toBe("persist:iforge-dashboard");
	});
});
