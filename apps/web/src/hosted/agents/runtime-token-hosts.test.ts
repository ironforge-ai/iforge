import { describe, expect, test } from "bun:test";
import * as runtimeHosts from "./runtime-token-hosts";

const { isTrustedRuntimeTokenUrl, parseRuntimeHostSuffixes } = runtimeHosts;

const suffixes = parseRuntimeHostSuffixes(" .agents.example , files.example ");

describe("runtime token hosts", () => {
	test("parses and normalizes suffixes", () => {
		expect(suffixes).toEqual(["agents.example", "files.example"]);
		expect(parseRuntimeHostSuffixes(undefined)).toEqual([]);
	});

	test("accepts an https hdep host one label below a configured suffix", () => {
		expect(
			isTrustedRuntimeTokenUrl(
				"https://hdep-42.agents.example/.well-known/openclaw/browser-session",
				suffixes,
				false,
			),
		).toBe(true);
		expect(isTrustedRuntimeTokenUrl("https://hdep-1.files.example/", suffixes, false)).toBe(true);
	});

	test("accepts only an hdep label one level below a suffix", () => {
		expect(runtimeHosts.RUNTIME_HOST_LABEL?.source).toBe("^hdep-[a-z0-9]{1,58}$");
		const shared = ["iforge.example"];
		for (const url of [
			"https://hdep-ab12.iforge.example/.well-known/openclaw/browser-session",
			"https://hdep-0.iforge.example/",
			`https://hdep-${"a".repeat(58)}.iforge.example/`,
		]) {
			expect(isTrustedRuntimeTokenUrl(url, shared, false)).toBe(true);
		}
	});

	test("refuses control-plane names that share the suffix", () => {
		const shared = ["iforge.example"];
		for (const url of [
			"https://api.iforge.example/",
			"https://cloud.iforge.example/",
			"https://cloud-api.iforge.example/",
			"https://clerk.iforge.example/",
			"https://iforge.example/",
			"https://agent-42.agents.example/.well-known/openclaw/browser-session",
		]) {
			expect(isTrustedRuntimeTokenUrl(url, shared, false)).toBe(false);
		}
		expect(
			isTrustedRuntimeTokenUrl(
				"https://agent-42.agents.example/.well-known/openclaw/browser-session",
				suffixes,
				false,
			),
		).toBe(false);
	});

	test("refuses deeper names and malformed labels", () => {
		const shared = ["iforge.example"];
		for (const url of [
			"https://x.hdep-ab12.iforge.example/",
			"https://hdep-ab12.run.iforge.example/",
			"https://hdep-.iforge.example/",
			"https://hdep-a-b.iforge.example/",
			`https://hdep-${"a".repeat(59)}.iforge.example/`,
		]) {
			expect(isTrustedRuntimeTokenUrl(url, shared, false)).toBe(false);
		}
	});

	test("refuses other hosts, lookalikes, the bare suffix and non-https", () => {
		for (const url of [
			"https://evil.example/",
			"https://agents.example.evil.example/",
			"https://evilagents.example/",
			"https://agents.example/",
			"http://hdep-42.agents.example/",
			"https://user@hdep-42.agents.example/",
			"https://hdep-42.agents.example/?next=x",
			"not a url",
		]) {
			expect(isTrustedRuntimeTokenUrl(url, suffixes, false)).toBe(false);
		}
	});

	test("unconfigured suffixes refuse unless explicitly allowed outside production", () => {
		expect(isTrustedRuntimeTokenUrl("https://any.example/", [], false)).toBe(false);
		expect(isTrustedRuntimeTokenUrl("https://any.example/", [], true)).toBe(true);
		expect(isTrustedRuntimeTokenUrl("http://any.example/", [], true)).toBe(false);
	});
});
