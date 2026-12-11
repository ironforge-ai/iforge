import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Fork-owned wiring pins for 06.4.3-10 (D-25). The behavior lives in
 * `byok-escrow.logic.test.ts`; this file pins how the wizard uses it, so a merge or a
 * refactor cannot start a Checkout before the key is escrowed or leak the key.
 */

const wizard = readFileSync(new URL("./deploy-wizard.tsx", import.meta.url), "utf8");
const lines = wizard.split("\n");

function count(pattern: RegExp): number {
	return (
		wizard.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`))?.length ?? 0
	);
}

describe("the wizard escrows the key before every Checkout, Wallet deploy or create", () => {
	test("each of the four starts runs through withEscrowFirst when a key is needed", () => {
		const starts = count(/const start = \(\) =>/);
		expect(starts).toBe(4);
		expect(count(/withEscrowFirst\(\{ \.\.\.escrowSteps\(/)).toBe(starts);
		// The unguarded alternative is only ever the same `start()`.
		expect(count(/needsKey\s*\?\s*withEscrowFirst/)).toBe(starts);
	});

	test("no create or checkout call sits outside a start closure", () => {
		const calls = lines
			.map((line, index) => ({ line, index }))
			.filter(
				({ line }) =>
					/createSubscription\s*$|createSubscription\.execute\(/.test(line) ||
					/billingClient\.createDeployment\(/.test(line) ||
					/^\s*\.execute\(/.test(line),
			);
		for (const { index } of calls) {
			const window = lines.slice(Math.max(0, index - 3), index + 1).join("\n");
			// Upstream's expired-attempt retry (06.5 step 1) factors the checkout call into an
			// `execute(attempt)` closure that only `start` invokes, so it counts as inside a start.
			expect(window).toMatch(
				/const start = \(\) =>|const execute = \(attempt: IdempotencyAttempt\) =>/,
			);
		}
	});

	test("the deploy config names the attempt's deploy request id only when a key is needed", () => {
		expect(count(/withDeployRequestId\(/)).toBe(4);
		expect(wizard).toContain("const mintAttemptKey = needsKey ? () => newDeployRequestId()");
	});
});

describe("an escrow refusal stops the submit", () => {
	test("409 already accepted opens the existing deployment with no toast; the rest toast", () => {
		const start = wizard.indexOf("async function recoverEscrowStop");
		const end = wizard.indexOf("async function onDeploy");
		const body = wizard.slice(start, end);
		const accepted = body.slice(0, body.indexOf("return;"));
		expect(accepted).toContain('stopped.outcome === "already_accepted"');
		expect(accepted).toContain('kind: "deploy_request"');
		expect(accepted).not.toContain("toast");
		expect(body).toContain("escrowFailureToast(");
		expect(body).toContain('id: "deploy-submit-error"');
		// Escrow toasts offer no Retry: the key is cleared after every attempt.
		expect(body).not.toContain("action:");
	});
});

describe("the key stays out of everything but the escrow request", () => {
	test("providerKeyRef never shares a line with a sink", () => {
		const sink =
			/toast|console\.|posthog|captureEvent|Sentry|localStorage|sessionStorage|buildDeployRequest|aiFields|deployConfig|searchParams|href/i;
		const using = lines.filter((line) => line.includes("providerKeyRef"));
		expect(using.length).toBeGreaterThan(0);
		for (const line of using) expect(line).not.toMatch(sink);
	});

	test("the field is a masked, non-autofilled, hosted-gated input", () => {
		expect(wizard).toContain('type="password"');
		expect(wizard).toContain('autoComplete="new-password"');
		expect(wizard).toContain("const needsKey = needsProviderKey(keySelection, IS_HOSTED)");
		expect(wizard).toContain("{needsKey ? (");
	});

	test("the key holder is cleared when the selection stops needing a key", () => {
		expect(wizard).toMatch(/if \(!needsKey\) clearProviderKey\(\)/);
	});
});

describe("unsupported saved providers render unavailable (user decision 1)", () => {
	test("the card issue and the selectable list both consult the BYOK rule", () => {
		expect(wizard).toContain("byokAvailabilityIssue(provider, IS_HOSTED)");
		expect(wizard).toContain("const issue = providerIssue(provider);");
		expect(wizard).toMatch(
			/\.filter\(\s*\(provider\) => byokAvailabilityIssue\(provider, IS_HOSTED\) === null/,
		);
	});
});
