import { expect, test } from "bun:test";
import { desktopDaemonReconciliationAction, needsDaemonRuntimeRefresh } from "./daemon-runtime";

test("next macOS/Linux launch reconciles an older live daemon even at the same executable path", () => {
	for (const [platform, executable] of [
		["darwin", "/Applications/iforge.app/Contents/Resources/native/iforge"],
		["linux", "/data/runtimes/2.0.0/iforge"],
	] as const) {
		const input = {
			installed: true,
			supervisorRunning: true,
			authenticated: true,
			alreadyReconciled: false,
			isAppImage: platform === "linux",
		};
		for (const version of ["1.1.0", "1.2.0"]) {
			const liveRuntimeMismatch = needsDaemonRuntimeRefresh(
				"1.2.0",
				executable,
				[{ version, executable }],
				platform,
			);
			expect(desktopDaemonReconciliationAction({ ...input, liveRuntimeMismatch })).toBe(
				version === "1.1.0" ? "install" : null,
			);
		}
	}
});

test("stopped AppImage old units install the new path once before startup restart", () => {
	const stopped = {
		installed: true,
		supervisorRunning: false,
		authenticated: true,
		alreadyReconciled: false,
		isAppImage: true,
		liveRuntimeMismatch: false,
	};
	expect(desktopDaemonReconciliationAction(stopped)).toBe("install");
	expect(desktopDaemonReconciliationAction({ ...stopped, supervisorRunning: true })).toBeNull();
	expect(
		desktopDaemonReconciliationAction({
			...stopped,
			supervisorRunning: true,
			liveRuntimeMismatch: true,
		}),
	).toBe("install");
	expect(desktopDaemonReconciliationAction({ ...stopped, alreadyReconciled: true })).toBeNull();
	expect(desktopDaemonReconciliationAction({ ...stopped, isAppImage: false })).toBeNull();
	expect(desktopDaemonReconciliationAction({ ...stopped, installed: false })).toBeNull();
	expect(desktopDaemonReconciliationAction({ ...stopped, authenticated: false })).toBeNull();
	expect(
		desktopDaemonReconciliationAction({ ...stopped, isAppImage: false, liveRuntimeMismatch: true }),
	).toBe("install");
});

test("manual upgrades refresh an older daemon on every platform, but matching runtimes stay untouched", () => {
	for (const [platform, executable] of [
		["darwin", "/Applications/iforge.app/Contents/Resources/native/iforge"],
		["linux", "/opt/iforge/resources/native/iforge"],
		["win32", "C:\\Users\\User\\iforge\\resources\\native\\clawdi.exe"],
	] as const) {
		expect(
			needsDaemonRuntimeRefresh("1.2.0", executable, [{ version: "1.1.0", executable }], platform),
		).toBe(true);
		expect(
			needsDaemonRuntimeRefresh("1.2.0", executable, [{ version: "1.2.0", executable }], platform),
		).toBe(false);
		expect(
			needsDaemonRuntimeRefresh(
				"1.2.0",
				executable,
				[{ version: null, executable: null }],
				platform,
			),
		).toBe(true);
		expect(needsDaemonRuntimeRefresh("1.2.0", executable, [], platform)).toBe(false);
	}
});

test("moved bundles and AppImage generations refresh even without a CLI version bump", () => {
	expect(
		needsDaemonRuntimeRefresh(
			"1.2.0",
			"/data/runtimes/2.0.0/iforge",
			[{ version: "1.2.0", executable: "/data/runtimes/1.0.0/iforge" }],
			"linux",
		),
	).toBe(true);
	expect(
		needsDaemonRuntimeRefresh(
			"1.2.0",
			"/Applications/iforge.app/iforge",
			[{ version: "1.2.0", executable: "/Applications/Old.app/iforge" }],
			"darwin",
		),
	).toBe(true);
	expect(
		needsDaemonRuntimeRefresh(
			"1.2.0",
			"C:\\iforge\\iforge.exe",
			[{ version: "1.2.0", executable: "c:/iforge/iforge.exe" }],
			"win32",
		),
	).toBe(false);
	expect(
		needsDaemonRuntimeRefresh(
			"1.2.0",
			"/app/iforge",
			[{ version: "1.2.0", executable: null }],
			"linux",
		),
	).toBe(true);
});
