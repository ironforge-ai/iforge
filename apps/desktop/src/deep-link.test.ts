import { expect, test } from "bun:test";
import { connectViewFromArgv, connectViewFromDeepLink } from "./deep-link";

// The scheme is case-insensitive (RFC 3986); built at run time so no uppercase spelling is written.
const upperScheme = "iforge-desktop://connect".replace(/^[^:]+/, (scheme) => scheme.toUpperCase());

test.each(["iforge-desktop://connect", "iforge-desktop://connect/", upperScheme])(
	"opens Connect for %s",
	(url) => {
		expect(connectViewFromDeepLink(url)).toBe("connect");
	},
);

test.each([
	"",
	"connect",
	"iforge-desktop:connect",
	"iforge-desktop:///connect",
	"iforge-desktop://Connect",
	"iforge-desktop://fix-sync",
	"iforge-desktop://exclude-projects",
	"iforge-desktop://connect/extra",
	"iforge-desktop://connect?agent=codex",
	"iforge-desktop://connect#fix-sync",
	"iforge-desktop://user@connect",
	"iforge-desktop://connect:8080",
	"iforge-app://connect/renderer.html",
	"clawdi://connect",
	"https://connect",
])("ignores %s", (url) => {
	expect(connectViewFromDeepLink(url)).toBeNull();
});

test("reads the link from a launch command line", () => {
	expect(connectViewFromArgv(["/opt/iforge/iforge-desktop", "iforge-desktop://connect"])).toBe(
		"connect",
	);
	// Development launches and Chromium switches precede the URL.
	expect(
		connectViewFromArgv([
			"electron",
			"/repo/apps/desktop",
			"--allow-file-access-from-files",
			"iforge-desktop://connect/",
		]),
	).toBe("connect");
});

test("ignores command lines without an accepted link", () => {
	expect(connectViewFromArgv([])).toBeNull();
	expect(connectViewFromArgv(["iforge-desktop", "--hidden"])).toBeNull();
	expect(connectViewFromArgv(["iforge-desktop", "iforge-desktop://connect?x=1"])).toBeNull();
	// The OS passes one URL last; an earlier valid link cannot override it.
	expect(
		connectViewFromArgv(["iforge-desktop", "iforge-desktop://connect", "iforge-desktop://other"]),
	).toBeNull();
});
