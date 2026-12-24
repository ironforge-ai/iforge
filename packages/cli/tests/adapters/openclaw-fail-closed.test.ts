import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionBatchScan, SessionScanBatch } from "../../src/adapters/base";
import { createOpenClawProfileReaders, OpenClawAdapter } from "../../src/adapters/openclaw";
import { cleanupTmp, copyFixtureToTmp } from "./helpers";

/**
 * The daemon's OpenClaw session scan is the source of the hosted "is the user idle" signal.
 * A refused or failed official inventory read must therefore throw. It must never degrade to a
 * COMPLETE scan with zero sessions (a false "no user input" claim). The legacy sessions.json
 * path stays available only where the official inventory is genuinely unsupported.
 */

const REFUSED = `printf '%s\\n' '{"ok":false,"error":{"type":"cli_error","message":"OpenClaw config could not be read: ~/.openclaw/openclaw.json"}}'; exit 1`;
const MODERN_HELP = [
	"Usage: openclaw sessions [options]",
	"",
	"Options:",
	"  --json                 Output JSON",
	"  --all-agents           Aggregate sessions across all configured agents",
	"  --agent <id>           Read one agent",
	"  --limit <n|all>        Maximum number of sessions",
].join("\n");
const LEGACY_HELP = [
	"Usage: openclaw sessions [options]",
	"",
	"Options:",
	"  --json                 Output JSON",
	"  --store <path>         Session store path",
].join("\n");

type Help = "modern" | "legacy" | "fails";

let home: string;
const saved = new Map<string, string | undefined>();

function stubOpenClaw(options: { sessions: string; help: Help }): void {
	const help =
		options.help === "fails"
			? "exit 1"
			: `cat <<'HELP'\n${options.help === "modern" ? MODERN_HELP : LEGACY_HELP}\nHELP\n  exit 0`;
	const bin = join(home, "bin");
	mkdirSync(bin, { recursive: true });
	const path = join(bin, "openclaw");
	writeFileSync(
		path,
		`#!/bin/sh
case "$*" in
  "sessions --help")
  ${help}
  ;;
  "sessions --json --all-agents --limit all"|"sessions --json --agent main --limit all")
  ${options.sessions}
  ;;
esac
exit 1
`,
	);
	chmodSync(path, 0o755);
}

async function drain(scan: SessionBatchScan): Promise<{
	coverage: SessionBatchScan["coverage"];
	userActivity: SessionBatchScan["userActivity"];
	batches: SessionScanBatch[];
}> {
	const batches: SessionScanBatch[] = [];
	for await (const batch of scan.batches) batches.push(batch);
	return { coverage: scan.coverage, userActivity: scan.userActivity, batches };
}

function scanContext() {
	return {
		signal: new AbortController().signal,
		userActivityObservedAt: Date.parse("2026-04-20T10:30:00Z"),
		materializeUserActivity: true,
	};
}

async function scanComplete(adapter = new OpenClawAdapter()) {
	return drain(await adapter.sessions.scan({ kind: "complete" }, new Map(), scanContext()));
}

beforeEach(() => {
	for (const key of ["HOME", "PATH", "OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_ID"]) {
		saved.set(key, process.env[key]);
	}
	delete process.env.OPENCLAW_STATE_DIR;
	delete process.env.OPENCLAW_AGENT_ID;
	home = copyFixtureToTmp("openclaw");
	process.env.HOME = home;
	process.env.PATH = `${join(home, "bin")}:/usr/bin:/bin`;
	// The fixture carries a legacy sessions.json. These tests need the official path to be the
	// only source of truth, so the legacy index is what a fail-open scan would silently use.
});

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	cleanupTmp(home);
});

describe("official OpenClaw session inventory fails closed", () => {
	it("throws, rather than report a complete empty scan, when the CLI refuses the read", async () => {
		// Exactly the production shape: exit 1, a JSON error on stdout, empty stderr.
		stubOpenClaw({ sessions: REFUSED, help: "modern" });
		rmSync(join(home, ".openclaw", "agents", "main", "sessions", "sessions.json"));
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
	});

	it("does not fall back to sessions.json when a CLI that supports the inventory refuses", async () => {
		stubOpenClaw({ sessions: REFUSED, help: "modern" });
		// sessions.json and its transcript are intact: a fail-open scan would upload them.
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
		await expect(new OpenClawAdapter().sessions.resolve("oc-session-001")).rejects.toThrow(
			/session inventory/i,
		);
	});

	it("also throws for an incremental paths scan", async () => {
		stubOpenClaw({ sessions: REFUSED, help: "modern" });
		const transcript = join(
			home,
			".openclaw",
			"agents",
			"main",
			"sessions",
			"oc-session-001.jsonl",
		);
		await expect(
			new OpenClawAdapter().sessions.scan(
				{ kind: "paths", paths: [transcript] },
				new Map(),
				scanContext(),
			),
		).rejects.toThrow(/session inventory/i);
	});

	it("names the failure without echoing the CLI output", async () => {
		stubOpenClaw({
			sessions: `printf '%s\\n' 'token=sk-live-should-not-leak'; exit 1`,
			help: "modern",
		});
		const error = await scanComplete().then(
			() => null,
			(failure: unknown) => failure,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain("sk-live-should-not-leak");
	});

	it("keeps a genuinely empty agent a successful complete scan", async () => {
		stubOpenClaw({
			sessions: `printf '%s\\n' '{"stores":[],"sessions":[]}'; exit 0`,
			help: "modern",
		});
		rmSync(join(home, ".openclaw", "agents", "main", "sessions"), { recursive: true });
		const result = await scanComplete();
		expect(result.coverage).toBe("complete");
		expect(result.batches.flatMap((batch) => batch.sessions)).toEqual([]);
		expect(result.userActivity).toEqual({
			lastUserInputAt: null,
			recentUserInputCount: 0,
			complete: true,
		});
	});

	it.each([
		["output that is not JSON", "printf 'not json'; exit 0"],
		["a JSON array", "printf '[]'; exit 0"],
		["an object without a sessions array", `printf '%s' '{"stores":[]}'; exit 0`],
		["a sessions value that is not an array", `printf '%s' '{"sessions":"none"}'; exit 0`],
		["empty output", "exit 0"],
	])("throws for a successful exit with %s", async (_name, sessions) => {
		stubOpenClaw({ sessions, help: "modern" });
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
	});

	it("throws when the CLI exists but cannot be executed", async () => {
		stubOpenClaw({ sessions: "exit 0", help: "modern" });
		chmodSync(join(home, "bin", "openclaw"), 0o644);
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
	});

	it("throws when a refusing CLI cannot say whether it supports the inventory", async () => {
		// Feature detection must prove "unsupported". A failed probe proves nothing.
		stubOpenClaw({ sessions: REFUSED, help: "fails" });
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
	});

	it("rejects every profile reader when the shared inventory read is refused", async () => {
		stubOpenClaw({ sessions: REFUSED, help: "modern" });
		const readers = createOpenClawProfileReaders(["main"], join(home, ".openclaw"));
		const reader = readers.get("main");
		if (!reader?.scan) throw new Error("profile reader must scan");
		await expect(reader.scan({ kind: "complete" }, new Map(), scanContext())).rejects.toThrow(
			/session inventory/i,
		);
	});

	it("aborts, rather than fails, when the scan is cancelled during the read", async () => {
		stubOpenClaw({ sessions: "exec sleep 5", help: "modern" });
		const controller = new AbortController();
		const scanning = new OpenClawAdapter().sessions.scan({ kind: "complete" }, new Map(), {
			...scanContext(),
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(new Error("cancelled")), 100);
		await expect(scanning).rejects.toThrow("cancelled");
	});
});

describe("the legacy sessions.json path needs a proven unsupported inventory", () => {
	it("is used when no openclaw command exists", async () => {
		process.env.PATH = "/usr/bin:/bin";
		const result = await scanComplete();
		expect(result.coverage).toBe("complete");
		const sessions = result.batches.flatMap((batch) => batch.sessions);
		expect(sessions.map((session) => session.localSessionId)).toEqual(["oc-session-001"]);
	});

	it("is used when the CLI's own help shows it has no official inventory", async () => {
		stubOpenClaw({
			sessions: "echo 'error: unknown option --all-agents' >&2; exit 1",
			help: "legacy",
		});
		const result = await scanComplete();
		const sessions = result.batches.flatMap((batch) => batch.sessions);
		expect(sessions.map((session) => session.localSessionId)).toEqual(["oc-session-001"]);
		expect((await new OpenClawAdapter().sessions.resolve("oc-session-001"))?.localSessionId).toBe(
			"oc-session-001",
		);
	});

	it("stops being used once the CLI supports the inventory and refuses", async () => {
		stubOpenClaw({
			sessions: "echo 'error: unknown option --all-agents' >&2; exit 1",
			help: "legacy",
		});
		expect((await scanComplete()).batches.flatMap((batch) => batch.sessions)).toHaveLength(1);
		// The CLI is upgraded and now refuses the read: the earlier verdict must not stick.
		stubOpenClaw({ sessions: REFUSED, help: "modern" });
		await expect(scanComplete()).rejects.toThrow(/session inventory/i);
	});
});
