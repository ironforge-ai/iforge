import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryAdd, memoryList, memoryUpdate } from "../../src/commands/memory";
import { stateRootFor } from "../../src/lib/state-root";
import { jsonResponse, mockFetch } from "./helpers";

let tmpHome: string;
let origHome: string | undefined;
let origApiUrl: string | undefined;

beforeEach(() => {
	origHome = process.env.HOME;
	origApiUrl = process.env.CLAWDI_API_URL;
	tmpHome = join(tmpdir(), `clawdi-memory-${Date.now()}-${Math.random().toString(36)}`);
	mkdirSync(stateRootFor(tmpHome), { recursive: true });
	writeFileSync(
		join(stateRootFor(tmpHome), "auth.json"),
		JSON.stringify({
			apiKey: "test-key",
			endpointBinding: { version: 1, cloudApiOrigin: "https://api.test" },
		}),
	);
	process.env.HOME = tmpHome;
	process.env.CLAWDI_API_URL = "https://api.test";
});

afterEach(() => {
	if (origHome) process.env.HOME = origHome;
	else delete process.env.HOME;
	if (origApiUrl) process.env.CLAWDI_API_URL = origApiUrl;
	else delete process.env.CLAWDI_API_URL;
	rmSync(tmpHome, { recursive: true, force: true });
});

describe("memoryAdd", () => {
	it("rejects likely secrets before posting", async () => {
		const { captured, restore } = mockFetch([]);

		try {
			await expect(memoryAdd("OpenAI key is sk-abcdefghijklmnopqrstuvwxyz123456")).rejects.toThrow(
				"Store secrets with `iforge vault set <KEY> --stdin`",
			);
		} finally {
			restore();
		}

		expect(captured).toHaveLength(0);
	});

	it("posts ordinary memories", async () => {
		const { captured, restore } = mockFetch([
			{
				method: "POST",
				path: "/v1/memories",
				response: () => jsonResponse({ id: "00000000-0000-0000-0000-000000000abc" }),
			},
		]);
		const origLog = console.log;
		console.log = () => {};

		try {
			await memoryAdd("The user prefers concise PR summaries.", {
				category: "preference",
			});
		} finally {
			console.log = origLog;
			restore();
		}

		expect(captured).toHaveLength(1);
		expect(captured[0].body).toEqual({
			content: "The user prefers concise PR summaries.",
			category: "preference",
			source: "manual",
		});
	});
});

it("prints the complete memory UUID in human output", async () => {
	const id = "00000000-0000-0000-0000-000000000abc";
	const { restore } = mockFetch([
		{
			method: "GET",
			path: "/v1/memories",
			response: () =>
				jsonResponse({
					items: [{ id, content: "Use tabs", category: "preference", created_at: "2026-08-27" }],
					total: 1,
				}),
		},
	]);
	const output: string[] = [];
	const originalLog = console.log;
	const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	console.log = (value?: unknown) => output.push(String(value));
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	try {
		await memoryList();
	} finally {
		console.log = originalLog;
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Object.defineProperty(process.stdout, "isTTY", { value: undefined, configurable: true });
		restore();
	}

	expect(output.join("\n")).toContain(id);
});

it("prints the iforge schema id for memory list --json", async () => {
	const { restore } = mockFetch([
		{
			method: "GET",
			path: "/v1/memories",
			response: () => jsonResponse({ items: [], total: 0 }),
		},
	]);
	const output: string[] = [];
	const originalLog = console.log;
	console.log = (value?: unknown) => output.push(String(value));
	try {
		await memoryList({ json: true });
	} finally {
		console.log = originalLog;
		restore();
	}

	const parsed = JSON.parse(output.join("\n"));
	expect(parsed.schemaVersion).toBe("iforge.memoryList.v2");
	expect(parsed.total).toBe(0);
});

it("updates exact content only and rejects secrets before the request", async () => {
	const id = "00000000-0000-0000-0000-000000000abc";
	const { captured, restore } = mockFetch([
		{
			method: "PATCH",
			path: `/v1/memories/${id}`,
			response: () => jsonResponse({ status: "updated", memory_id: id }),
		},
	]);
	const originalLog = console.log;
	console.log = () => {};
	try {
		await expect(memoryUpdate(id, `ghp_${"a".repeat(36)}`)).rejects.toThrow("Store secrets");
		expect(captured).toHaveLength(0);
		await memoryUpdate(id, "Use tabs", { json: true });
		expect(captured).toHaveLength(1);
		expect(captured[0]?.body).toEqual({ content: "Use tabs" });
	} finally {
		console.log = originalLog;
		restore();
	}
});
