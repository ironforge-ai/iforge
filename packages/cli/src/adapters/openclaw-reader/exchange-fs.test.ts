import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertExchangeDirectory,
	ExchangeFileSink,
	ExchangeFsError,
	listExchangeDirectory,
	readExchangeFile,
	removeExchangeEntry,
	validateStageTree,
	writeExchangeFileAtomic,
} from "./exchange-fs";

let root: string;
const uid = process.geteuid?.() ?? 0;
const limits = {
	entries: 10,
	files: 10,
	fileBytes: 100,
	totalBytes: 200,
	depth: 3,
	nameBytes: 20,
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "iforge-exchange-fs-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("readExchangeFile", () => {
	it("reads a regular file and refuses links, FIFOs, directories, oversize and foreign owners", () => {
		const file = join(root, "ok");
		writeFileSync(file, "hello");
		expect(readExchangeFile(file, 100).toString()).toBe("hello");
		symlinkSync(file, join(root, "link"));
		expect(() => readExchangeFile(join(root, "link"), 100)).toThrow(ExchangeFsError);
		execFileSync("mkfifo", [join(root, "fifo")]);
		expect(() => readExchangeFile(join(root, "fifo"), 100)).toThrow(/regular file/);
		mkdirSync(join(root, "dir"));
		expect(() => readExchangeFile(join(root, "dir"), 100)).toThrow(/regular file/);
		expect(() => readExchangeFile(file, 4)).toThrow(/limit/);
		expect(() => readExchangeFile(file, 100, uid + 1)).toThrow(/another user/);
		expect(() => readExchangeFile(join(root, "missing"), 100)).toThrow(/missing/);
	});
});

describe("assertExchangeDirectory", () => {
	it("accepts a private real directory and refuses links, files, group/world writes and foreign owners", () => {
		const real = join(root, "real");
		mkdirSync(real, { mode: 0o700 });
		expect(() => assertExchangeDirectory(real)).not.toThrow();
		symlinkSync(real, join(root, "link"));
		expect(() => assertExchangeDirectory(join(root, "link"))).toThrow(/real directory/);
		writeFileSync(join(root, "file"), "x");
		expect(() => assertExchangeDirectory(join(root, "file"))).toThrow(/real directory/);
		expect(() => assertExchangeDirectory(real, uid + 1)).toThrow(/another user/);
		chmodSync(real, 0o770);
		expect(() => assertExchangeDirectory(real)).toThrow(/writable by other users/);
		expect(() => assertExchangeDirectory(join(root, "none"))).toThrow(/missing/);
	});
});

describe("writeExchangeFileAtomic and the sink", () => {
	it("renames over a planted symlink instead of writing through it", () => {
		const victim = join(root, "victim");
		writeFileSync(victim, "keep");
		const target = join(root, "answer.json");
		symlinkSync(victim, target);
		writeExchangeFileAtomic(target, "new");
		expect(readFileSync(victim, "utf8")).toBe("keep");
		expect(readFileSync(target, "utf8")).toBe("new");
	});

	it("streams, counts, hashes and enforces its cap without writing past it", () => {
		const target = join(root, "answer.out");
		const sink = new ExchangeFileSink(target, 10);
		expect(sink.write(Buffer.from("12345"))).toBe(true);
		expect(sink.write(Buffer.from("123456"))).toBe(false);
		expect(sink.write(Buffer.from("67890"))).toBe(true);
		const result = sink.commit();
		expect(result.bytes).toBe(10);
		expect(readFileSync(target, "utf8")).toBe("1234567890");
		const capped = new ExchangeFileSink(join(root, "b.out"), 3);
		expect(capped.write(Buffer.from("abcd"))).toBe(false);
		capped.discard();
		expect(existsSync(capped.tempPath)).toBe(false);
	});

	it("removes a stale entry as a link and never follows it", () => {
		const outside = join(root, "outside");
		writeFileSync(outside, "keep");
		symlinkSync(outside, join(root, "stale"));
		removeExchangeEntry(join(root, "stale"));
		expect(existsSync(join(root, "stale"))).toBe(false);
		expect(readFileSync(outside, "utf8")).toBe("keep");
	});
});

describe("listExchangeDirectory", () => {
	it("returns at most `limit` entries of a flooded directory and nothing for a missing one", () => {
		for (let index = 0; index < 60; index++) writeFileSync(join(root, `entry-${index}`), "x");
		expect(listExchangeDirectory(root, 10)).toHaveLength(10);
		expect(listExchangeDirectory(root, 1000)).toHaveLength(60);
		expect(listExchangeDirectory(join(root, "missing"), 10)).toEqual([]);
	});
});

describe("validateStageTree", () => {
	function tree(files: Record<string, string>): string {
		const stage = join(root, "stage");
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(stage, name, ".."), { recursive: true });
			writeFileSync(join(stage, name), content);
		}
		return stage;
	}

	it("accepts a plain tree and counts its files", () => {
		expect(validateStageTree(tree({ "SKILL.md": "x", "a/b.md": "y" }), limits)).toBe(2);
	});

	it.each([
		["a missing SKILL.md", { "readme.md": "x" }],
		["a file over the cap", { "SKILL.md": "x".repeat(101) }],
		["a total over the cap", { "SKILL.md": "x".repeat(100), a: "x".repeat(101) }],
		["a tree that is too deep", { "SKILL.md": "x", "a/b/c/d/e.md": "x" }],
		["an over-long name", { "SKILL.md": "x", [`${"n".repeat(21)}.md`]: "x" }],
	])("refuses %s", (_name, files) => {
		expect(() => validateStageTree(tree(files), limits)).toThrow(ExchangeFsError);
	});

	it("refuses a symlink, a foreign owner and a missing root", () => {
		const stage = tree({ "SKILL.md": "x" });
		symlinkSync(join(root, "elsewhere"), join(stage, "link"));
		expect(() => validateStageTree(stage, limits)).toThrow(/non-regular/);
		expect(() => validateStageTree(tree({ "SKILL.md": "x" }), limits, uid + 1)).toThrow(
			ExchangeFsError,
		);
		expect(() => validateStageTree(join(root, "none"), limits)).toThrow(ExchangeFsError);
	});
});
