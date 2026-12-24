import { describe, expect, it } from "bun:test";
import {
	EMPTY_SHA256,
	encodeReaderRequest,
	encodeResponseMeta,
	parseReaderRequest,
	parseResponseMeta,
	READER_LIMITS,
	readerClientTimeoutMs,
} from "./protocol";

const ID = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

describe("request encoding", () => {
	it.each([
		{ op: "agents_list" },
		{ op: "sessions_list" },
		{ op: "sessions_list", agent: "main" },
		{ op: "transcript", agentId: "main", sessionId: "s", sessionKey: "agent:main:main" },
		{ op: "skills_install", agent: "main", slug: "owner/skill__handle.1" },
	] as const)("round-trips %j", (request) => {
		expect(parseReaderRequest(ID, encodeReaderRequest(ID, request))).toEqual(request);
	});
});

describe("response metadata is parsed defensively", () => {
	const ok = {
		v: 1,
		id: ID,
		op: "agents_list",
		status: "ok",
		code: 0,
		reason: null,
		bytes: 5,
		sha256: "a".repeat(64),
	} as const;
	const parse = (value: unknown, max = 100) =>
		parseResponseMeta(ID, "agents_list", JSON.stringify(value), max);

	it("accepts a well-formed success and error", () => {
		expect(parse(ok)).toEqual(ok);
		const failure = {
			...ok,
			status: "error",
			code: 1,
			reason: "exit",
			bytes: 0,
			sha256: EMPTY_SHA256,
			detail: "OpenClaw config could not be read",
		} as const;
		expect(parse(failure)).toEqual(failure);
		expect(parseResponseMeta(ID, "agents_list", encodeResponseMeta(ok), 100)).toEqual(ok);
	});

	it.each([
		["not JSON", "nope"],
		["an array", JSON.stringify([])],
		["an unknown key", JSON.stringify({ ...ok, extra: 1 })],
		["a missing key", JSON.stringify({ ...ok, sha256: undefined })],
		["a wrong version", JSON.stringify({ ...ok, v: 2 })],
		["another request's id", JSON.stringify({ ...ok, id: OTHER })],
		["another operation", JSON.stringify({ ...ok, op: "transcript" })],
		["an unknown status", JSON.stringify({ ...ok, status: "maybe" })],
		["a bad digest", JSON.stringify({ ...ok, sha256: "zz" })],
		["a negative size", JSON.stringify({ ...ok, bytes: -1 })],
		["a fractional size", JSON.stringify({ ...ok, bytes: 1.5 })],
		["a success with a failure code", JSON.stringify({ ...ok, code: 1 })],
		["a success with a reason", JSON.stringify({ ...ok, reason: "exit" })],
		["an error without a reason", JSON.stringify({ ...ok, status: "error", code: 1 })],
		["an error that carries output", JSON.stringify({ ...ok, status: "error", reason: "exit" })],
		["an unknown reason", JSON.stringify({ ...ok, status: "error", reason: "rm -rf", bytes: 0 })],
		[
			"free text in detail",
			JSON.stringify({ ...ok, status: "error", reason: "exit", bytes: 0, detail: "sk-secret" }),
		],
		[
			"an exit code out of range",
			JSON.stringify({ ...ok, status: "error", reason: "exit", bytes: 0, code: 999 }),
		],
	])("refuses %s", (_name, text) => {
		expect(() => parseResponseMeta(ID, "agents_list", text, 100)).toThrow();
	});

	it("refuses output above the daemon's own limit even if the reader claims it", () => {
		expect(() => parse({ ...ok, bytes: 101 }, 100)).toThrow(/limit/);
	});
});

describe("timeouts", () => {
	it("keeps the caller's longer deadline and raises a shorter one above the reader's own", () => {
		expect(readerClientTimeoutMs("agents_list", 15_000)).toBe(
			READER_LIMITS.operationTimeoutMs.agents_list + READER_LIMITS.clientSlackMs,
		);
		expect(readerClientTimeoutMs("sessions_list", 600_000)).toBe(600_000);
		expect(readerClientTimeoutMs("transcript", undefined)).toBeGreaterThan(
			READER_LIMITS.operationTimeoutMs.transcript,
		);
	});
});
