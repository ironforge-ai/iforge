import { describe, expect, test } from "bun:test";
import * as fixture from "./e2e/native-fixture";

// The compiled native binary can legitimately hold the version literal more than the three
// times the version constant is bundled, for example when a source constant such as a
// minimum-CLI-version equals the release version. The fixture must rewrite every occurrence
// and require at least three; the --version / --native-identity smoke checks that follow in
// deriveNativeVersion are the real proof that the derived binary is coherent.
function bufferWithOccurrences(version: string, count: number): Buffer {
	const parts: string[] = [];
	for (let i = 0; i < count; i++) parts.push(`\0marker-${i}\0${version}`);
	return Buffer.from(parts.join(""));
}

describe("native fixture version rewrite", () => {
	test("accepts a binary holding the version literal four times and rewrites all of them", () => {
		const bytes = bufferWithOccurrences("0.14.0", 4);
		const replaced = fixture.replaceCompiledVersion(bytes, "0.14.0", "0.14.9");
		expect(replaced).toBe(4);
		expect(bytes.toString("latin1")).not.toContain("0.14.0");
		expect(bytes.toString("latin1").split("0.14.9").length - 1).toBe(4);
	});

	test("accepts exactly three occurrences", () => {
		const bytes = bufferWithOccurrences("0.14.0", 3);
		expect(fixture.replaceCompiledVersion(bytes, "0.14.0", "0.14.9")).toBe(3);
	});

	test("rejects fewer than three occurrences", () => {
		const bytes = bufferWithOccurrences("0.14.0", 2);
		expect(() => fixture.replaceCompiledVersion(bytes, "0.14.0", "0.14.9")).toThrow(
			"expected at least three compiled version strings, found 2",
		);
	});
});
