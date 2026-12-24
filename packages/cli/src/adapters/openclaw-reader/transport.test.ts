import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOpenClawCommand } from "../openclaw-command";
import { READER_ENV_VAR } from "./protocol";
import {
	forceDirectOpenClawTransport,
	OpenClawReaderError,
	openClawTransport,
	resetOpenClawTransportForTests,
} from "./transport";

const saved = { path: process.env.PATH, reader: process.env[READER_ENV_VAR] };
const roots: string[] = [];

afterEach(() => {
	resetOpenClawTransportForTests();
	if (saved.path === undefined) delete process.env.PATH;
	else process.env.PATH = saved.path;
	if (saved.reader === undefined) delete process.env[READER_ENV_VAR];
	else process.env[READER_ENV_VAR] = saved.reader;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("transport selection", () => {
	it("is direct without the variable, with an empty value, and when forced", () => {
		expect(openClawTransport({})).toEqual({ mode: "direct" });
		expect(openClawTransport({ [READER_ENV_VAR]: "" })).toEqual({ mode: "direct" });
		expect(openClawTransport({ [READER_ENV_VAR]: "   " })).toEqual({ mode: "direct" });
		expect(openClawTransport({ [READER_ENV_VAR]: "/x/y" })).toEqual({
			mode: "reader",
			dir: "/x/y",
		});
		forceDirectOpenClawTransport();
		expect(openClawTransport({ [READER_ENV_VAR]: "/x/y" })).toEqual({ mode: "direct" });
	});

	it("refuses a relative directory instead of falling back to a direct read", () => {
		expect(() => openClawTransport({ [READER_ENV_VAR]: "rel/dir" })).toThrow(OpenClawReaderError);
	});

	it("spawns openclaw directly, exactly as before, when no reader is configured", async () => {
		const root = mkdtempSync(join(tmpdir(), "iforge-transport-"));
		roots.push(root);
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "openclaw"),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(root, "calls")}'\nprintf direct\n`,
		);
		chmodSync(join(bin, "openclaw"), 0o755);
		process.env.PATH = `${bin}:${saved.path ?? ""}`;
		delete process.env[READER_ENV_VAR];
		expect(await runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 })).toBe(
			"direct",
		);
		expect(readFileSync(join(root, "calls"), "utf8")).toBe("agents list --json\n");
	});

	it("never spawns directly when the reader variable is set but nothing serves it", async () => {
		const root = mkdtempSync(join(tmpdir(), "iforge-transport-"));
		roots.push(root);
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "openclaw"),
			`#!/bin/sh\ntouch '${join(root, "ran")}'\nprintf direct\n`,
		);
		chmodSync(join(bin, "openclaw"), 0o755);
		process.env.PATH = `${bin}:${saved.path ?? ""}`;
		process.env[READER_ENV_VAR] = join(root, "no-such-exchange");
		await expect(
			runOpenClawCommand(["agents", "list", "--json"], { maxBuffer: 1024 }),
		).rejects.toMatchObject({ failure: "unavailable" });
		expect(() => readFileSync(join(root, "ran"))).toThrow();
	});
});
