import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { clawdiDesktopBridge } from "@iforge/shared/desktop";
import { isNotFound } from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as api from "@/lib/api";
import { Route } from "@/routes/desktop.connect";
import { AddAgentSetup } from "./add-agent-setup";
import { useConnectAgent } from "./use-connect-agent";

/**
 * Fork-owned pins for D-11 (06.5): the web dashboard never hands Add agent off to iforge
 * Desktop and never emits the desktop URL scheme.
 *
 * Upstream (#1789) renders `DesktopConnectHandoff` at the top of `AddAgentSetup` and serves
 * `/desktop/connect`, a launch page that assigns `window.location` to the desktop deep link.
 * The fork keeps both files in place and stops web from reaching them with two small edits:
 * the handoff render is removed from `add-agent-setup.tsx`, and the route throws `notFound()`
 * before it renders. This file proves the gate holds from three sides (rendered markup, the
 * route definition, a source scan) so a later upstream merge that restores either edit fails
 * here instead of shipping a scheme link.
 *
 * The file lives beside the component, not in an upstream-tracked test, so an upstream rewrite
 * cannot drop it in a merge resolution (03.1 D-02).
 */

const DESKTOP_SCHEMES = ["iforge-desktop:"] as const;

function renderAddAgentSetup(): string {
	const spy = spyOn(api, "useOpenApi").mockReturnValue({
		useQuery: () => ({ data: [] }),
	} as unknown as ReturnType<typeof api.useOpenApi>);
	try {
		return renderToStaticMarkup(createElement(AddAgentSetup));
	} finally {
		spy.mockRestore();
	}
}

describe("Add agent stays in the browser (D-11)", () => {
	test("AddAgentSetup renders no Desktop handoff and no desktop-scheme target", () => {
		const markup = renderAddAgentSetup();

		// Sanity: the manual setup the handoff used to sit above is still there.
		expect(markup).toContain("Run commands");
		expect(markup).not.toContain("desktop-connect-handoff-title");
		expect(markup).not.toContain("/desktop/connect");
		for (const scheme of DESKTOP_SCHEMES) {
			expect(markup).not.toContain(scheme);
		}
	});

	test("the /desktop/connect route throws notFound() before rendering", async () => {
		const beforeLoad = (Route.options as { beforeLoad?: (ctx: unknown) => unknown }).beforeLoad;
		expect(beforeLoad).toBeFunction();
		let thrown: unknown;
		try {
			await (beforeLoad as (ctx: unknown) => unknown)({});
		} catch (error) {
			thrown = error;
		}
		expect(isNotFound(thrown)).toBe(true);
	});

	test("no web source imports the handoff component or the launch path", () => {
		const srcRoot = join(import.meta.dir, "..", "..");
		const allowed = new Set([
			"components/dashboard/desktop-connect-handoff.tsx",
			"pages/desktop-connect.tsx",
			"components/dashboard/desktop-handoff-gate.iforge.test.tsx",
		]);
		const offenders: string[] = [];

		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) {
					walk(path);
					continue;
				}
				if (!/\.(ts|tsx)$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
				const rel = relative(srcRoot, path);
				if (allowed.has(rel) || rel === "routeTree.gen.ts") continue;
				const text = readFileSync(path, "utf8");
				if (
					/\bDesktopConnectHandoff\b/.test(text) ||
					/\bDESKTOP_CONNECT_LAUNCH_PATH\b/.test(text) ||
					/\bDESKTOP_CONNECT_DEEP_LINK\b/.test(text)
				) {
					offenders.push(rel);
				}
			}
		};
		walk(srcRoot);

		expect(offenders).toEqual([]);
	});

	test("upstream's handoff files stay in place (the gate only stops web reaching them)", () => {
		const srcRoot = join(import.meta.dir, "..", "..");
		expect(existsSync(join(srcRoot, "components/dashboard/desktop-connect-handoff.tsx"))).toBe(
			true,
		);
		expect(existsSync(join(srcRoot, "pages/desktop-connect.tsx"))).toBe(true);
	});
});

/**
 * #1843 (`useConnectAgent`): every connect entry point goes through one hook. Inside Desktop
 * the hook calls the injected bridge; in a browser (no bridge) it opens the in-browser Add agent
 * dialog. Web itself never builds a desktop URL, never calls the Desktop ticket endpoint, and
 * keeps the Desktop-only session route out of reach of a plain browser.
 */
describe("#1843 connect entry points stay in the browser (D-11)", () => {
	const srcRoot = join(import.meta.dir, "..", "..");
	const read = (rel: string) => readFileSync(join(srcRoot, rel), "utf8");

	const nonTestSources = (): { rel: string; text: string }[] => {
		const found: { rel: string; text: string }[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) {
					walk(path);
					continue;
				}
				if (!/\.(ts|tsx)$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
				const rel = relative(srcRoot, path);
				if (rel === "routeTree.gen.ts") continue;
				found.push({ rel, text: readFileSync(path, "utf8") });
			}
		};
		walk(srcRoot);
		return found;
	};

	test("without the desktop bridge the hook takes the browser path and renders the dialog", () => {
		expect(typeof window).toBe("undefined");
		let bridgeSeen: unknown = "unset";
		function Probe() {
			const { connect, dialog } = useConnectAgent();
			bridgeSeen = typeof connect;
			return createElement("div", null, dialog);
		}
		// A normal browser has no `window.clawdiDesktop`; the reader is null, so `connect` can
		// only open the dialog. The rendered closed dialog carries no desktop target either.
		expect(clawdiDesktopBridge()).toBeNull();
		const markup = renderToStaticMarkup(createElement(Probe));
		expect(bridgeSeen).toBe("function");
		for (const scheme of DESKTOP_SCHEMES) expect(markup).not.toContain(scheme);
		expect(markup).not.toContain("/desktop/connect");
	});

	test("the hook reaches Desktop only through the injected bridge, behind a null check", () => {
		const hook = read("components/dashboard/use-connect-agent.tsx");
		// The one desktop effect is `bridge.openConnector()`, guarded by `if (bridge)`; the
		// browser branch is `setOpen(true)` (the Add agent dialog).
		expect(hook).toMatch(/if \(bridge\) bridge\.openConnector\(\);\s*else setOpen\(true\);/);
		expect(hook).not.toMatch(/location|window\.open|DESKTOP_|iforge-desktop/);
	});

	test("every useConnectAgent consumer renders the browser dialog it is handed", () => {
		const consumers = nonTestSources().filter(
			({ rel, text }) =>
				rel !== "components/dashboard/use-connect-agent.tsx" && /\buseConnectAgent\(/.test(text),
		);
		expect(consumers.map(({ rel }) => rel).sort()).toEqual([
			"components/dashboard/new-agent-button.tsx",
			"components/dashboard/onboarding-card.tsx",
			"pages/dashboard/page.tsx",
		]);
		for (const { rel, text } of consumers) {
			const destructured = /const \{ connect, dialog(?:: (\w+))? \} = useConnectAgent\(\)/.exec(
				text,
			);
			expect(destructured, rel).not.toBeNull();
			const dialogName = destructured?.[1] ?? "dialog";
			expect(text, rel).toContain(`{${dialogName}}`);
		}
	});

	test("web source emits no desktop scheme and never calls the Desktop ticket endpoint", () => {
		const offenders: string[] = [];
		for (const { rel, text } of nonTestSources()) {
			if (DESKTOP_SCHEMES.some((scheme) => text.includes(scheme))) offenders.push(`scheme: ${rel}`);
			if (/oauth\/desktop-(ticket|session)/.test(text)) offenders.push(`ticket: ${rel}`);
		}
		expect(offenders).toEqual([]);
	});
});
