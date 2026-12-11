import { describe, expect, test } from "bun:test";
import { DESTINATIONS } from "@iforge/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppNotFound } from "./app-not-found";

describe("AppNotFound", () => {
	test("offers working exits from the missing page", () => {
		const markup = renderToStaticMarkup(createElement(AppNotFound));

		expect(markup).toContain('href="/"');
		expect(markup).toContain("Back to dashboard");
		// The marketing link is `VITE_IFORGE_MARKETING_URL`, whose default is the apex homepage
		// from the destinations authority.
		expect(markup).toContain(`href="${DESTINATIONS.webOrigin}"`);
	});
});
