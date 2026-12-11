import { expect, test } from "bun:test";
import {
	allowsDashboardNavigation,
	allowsDashboardPermission,
	assertDashboardSender,
	dashboardAuthRedirect,
	dashboardClerkOrigins,
	dashboardOrigin,
	dashboardSessionIds,
	dashboardWindowOptions,
	desktopDashboardConfig,
	readDesktopWebSession,
	strictHttpsUrl,
} from "./dashboard-window";

test("dashboard uses its own persistent session partition", () => {
	expect(dashboardWindowOptions("/app/shell-preload.cjs").webPreferences?.partition).toBe(
		"persist:iforge-dashboard",
	);
});

test("navigation trusts exact iforge and first-party Clerk origins only", () => {
	for (const url of [
		"https://cloud.iforge.dev/desktop-auth",
		"https://clerk.iforge.dev/",
		"https://accounts.iforge.dev/sign-in",
	]) {
		expect(allowsDashboardNavigation(url)).toBe(true);
	}
	for (const url of [
		"https://cloud.iforge.dev.evil.test/",
		"https://other.clerk.accounts.dev/",
		"https://evil.test/?next=https://cloud.iforge.dev",
		"https://cloud.iforge.dev:444/",
		"http://cloud.iforge.dev/",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https://user:password@cloud.iforge.dev/",
		"iforge-desktop://connect",
		"invalid",
	])
		expect(allowsDashboardNavigation(url)).toBe(false);
});

test("external URLs reject credentials and unsafe protocols", () => {
	expect(strictHttpsUrl("https://docs.example.test/start")?.href).toBe(
		"https://docs.example.test/start",
	);
	for (const value of [
		"javascript:alert(1)",
		"file:///tmp/x",
		"http://localhost/",
		"mailto:a@test.com",
		"https://u:p@test.com/",
		"x".repeat(8193),
	]) {
		expect(strictHttpsUrl(value)).toBeNull();
	}
});

test("configured web origin is used for navigation, bridge and window security", () => {
	const origin = dashboardOrigin("https://preview.example.test");
	expect(allowsDashboardNavigation(`${origin}/desktop-auth`, origin)).toBe(true);
	expect(allowsDashboardNavigation("https://cloud.iforge.dev", origin)).toBe(false);

	for (const raw of [
		"http://example.test:3000",
		"https://cloud.iforge.dev/path",
		"https://cloud.iforge.dev?q=x",
		"https://cloud.iforge.dev/#x",
	])
		expect(() => dashboardOrigin(raw)).toThrow();
});

test("packaged desktop ignores dashboard environment overrides", () => {
	const config = desktopDashboardConfig(
		true,
		"https://preview.example.test",
		"https://clerk.preview.example.test",
	);
	expect(config.origin).toBe("https://cloud.iforge.dev");
	expect(config.clerkOrigins).toEqual(["https://clerk.iforge.dev", "https://accounts.iforge.dev"]);

	const development = desktopDashboardConfig(
		false,
		"https://preview.example.test",
		"https://clerk.preview.example.test",
	);
	expect(development.origin).toBe("https://preview.example.test");
	expect(development.clerkOrigins).toEqual(["https://clerk.preview.example.test"]);
});

test("IPC requires the dashboard main frame; tickets require the exact auth page", () => {
	const frame = { url: "https://cloud.iforge.dev/desktop-auth" };
	const sender = { mainFrame: frame };
	const event = { sender, senderFrame: frame };
	expect(() => assertDashboardSender(event, sender, true)).not.toThrow();
	expect(() => assertDashboardSender(event, { mainFrame: frame })).toThrow();
	expect(() =>
		assertDashboardSender({ ...event, senderFrame: { url: frame.url } }, sender),
	).toThrow();
	expect(() => assertDashboardSender({ ...event, senderFrame: null }, sender)).toThrow();
	for (const url of [
		"https://cloud.iforge.dev/",
		"https://clerk.iforge.dev/desktop-auth",
		"https://evil.test/desktop-auth",
		"https://cloud.iforge.dev/desktop-auth?ticket=x",
		"https://cloud.iforge.dev/desktop-auth#ticket=x",
	]) {
		frame.url = url;
		expect(() => assertDashboardSender(event, sender, true)).toThrow();
	}
});

test("loopback web and configured Clerk origins work without trusting other tenants", () => {
	for (const value of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])
		expect(dashboardOrigin(value)).toBe(value);
	const origins = dashboardClerkOrigins("https://clerk.staging.test,http://localhost:4000");
	expect(
		allowsDashboardNavigation(
			"https://clerk.staging.test/sign-in",
			"https://staging.test",
			origins,
		),
	).toBe(true);
	expect(
		allowsDashboardNavigation("https://clerk.iforge.dev", "https://staging.test", origins),
	).toBe(false);
	expect(() => dashboardClerkOrigins("https://clerk.test/path")).toThrow();
});

test("subframes match web HTTPS CSP while the main frame stays restricted", () => {
	for (const url of [
		"https://js.stripe.com/v3/",
		"https://bank.test/3ds",
		"https://app.chatwoot.com/widget",
		"https://challenges.cloudflare.com/",
		"about:blank",
	]) {
		expect(allowsDashboardNavigation(url, undefined, undefined, false)).toBe(true);
		expect(allowsDashboardNavigation(url)).toBe(false);
	}
	for (const url of ["file:///tmp/x", "javascript:alert(1)", "http://evil.test/"])
		expect(allowsDashboardNavigation(url, undefined, undefined, false)).toBe(false);
});

test("only the web main frame may write sanitized clipboard content", () => {
	expect(
		allowsDashboardPermission("clipboard-sanitized-write", "https://cloud.iforge.dev", true),
	).toBe(true);
	expect(allowsDashboardPermission("clipboard-read", "https://cloud.iforge.dev", true)).toBe(false);
	expect(
		allowsDashboardPermission("clipboard-sanitized-write", "https://cloud.iforge.dev", false),
	).toBe(false);
	expect(allowsDashboardPermission("clipboard-sanitized-write", "https://evil.test", true)).toBe(
		false,
	);
	expect(dashboardAuthRedirect("https://cloud.iforge.dev/sign-in?redirect=x")).toBe(
		"https://cloud.iforge.dev/desktop-auth",
	);
	expect(dashboardAuthRedirect("https://evil.test/sign-in")).toBeNull();
});

test("session inputs and cookie ID hints are bounded and validated", () => {
	const current = { userId: "user_fixture", sessionId: "sess_fixture" };
	expect(readDesktopWebSession(current)).toEqual(current);
	expect(readDesktopWebSession(null)).toBeNull();
	for (const value of [
		undefined,
		{},
		{ ...current, sessionId: "../revoke" },
		{ ...current, userId: "x".repeat(257) },
	])
		expect(() => readDesktopWebSession(value)).toThrow();
	const jwt =
		"header." +
		Buffer.from(JSON.stringify({ sid: "sess_fixture" })).toString("base64url") +
		".signature";
	expect(
		dashboardSessionIds([
			{ name: "__session", value: jwt },
			{ name: "__session_suffix", value: jwt },
		]),
	).toEqual(["sess_fixture"]);
	expect(dashboardSessionIds([{ name: "unrelated", value: "secret" }])).toEqual([]);
	expect(() => dashboardSessionIds([{ name: "__session", value: "malformed" }])).toThrow();
});
