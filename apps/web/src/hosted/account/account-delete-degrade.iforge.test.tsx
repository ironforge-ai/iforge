import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHostedComputeClient } from "@iforge/shared/api";
import { accountDeletionCopy, deleteAccountThenSignOut } from "@iforge/shared/view";

/**
 * Fork-owned pins for 06.5-26 (D-10, T-06.5-54, T-06.5-55): `DELETE /v1/me` is
 * new in the merged client and the iforge hosted service does not serve it yet.
 * The account dialog must show an error and keep the user signed in when the
 * hosted service answers 404, 405 or 501, so a click on "Permanently delete
 * account" never looks like a deletion that did not happen.
 *
 * The dialog's page component is private and needs a Clerk session, so these
 * cases run the dialog's own sequence (`createHostedComputeClient` ->
 * `deleteAccountThenSignOut`) against a stubbed hosted service, then pin the
 * dialog's source for what it does with the outcome. Source reads strip
 * comments, and each extracted slice is asserted non-empty so a pin that
 * matches nothing fails.
 *
 * The file lives beside the dialog, not in an upstream-tracked test, so an
 * upstream merge cannot drop it (03.1 D-02).
 */

const NOT_SERVED = [404, 405, 501] as const;

function strippedSource(relative: string): string {
	const code = readFileSync(new URL(relative, import.meta.url), "utf8");
	return code
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.map((line) => {
			const comment = line.indexOf("//");
			return comment === -1 ? line : line.slice(0, comment);
		})
		.join("\n");
}

/** A hosted service that answers every request with `status`, recording what it was asked. */
function hostedAnswering(status: number) {
	const seen: Array<{ method: string; path: string }> = [];
	const client = createHostedComputeClient({
		baseUrl: "https://deploy.example.test",
		getToken: async () => "test-token",
		fetch: async (request) => {
			const target = request instanceof Request ? request : new Request(request);
			seen.push({ method: target.method, path: new URL(target.url).pathname });
			return new Response(JSON.stringify({ detail: "not served" }), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	});
	return { client, seen };
}

async function deleteAgainst(status: number) {
	const { client, seen } = hostedAnswering(status);
	let sessionEnded = 0;
	const result = await deleteAccountThenSignOut({
		deleteAccount: () => client.deleteAccount(),
		endSession: async () => {
			sessionEnded += 1;
			return "signed-out" as never;
		},
	});
	return { result, sessionEnded, seen };
}

describe("06.5-26: account delete degrades when the hosted service does not serve DELETE /v1/me", () => {
	test("a 404, 405 or 501 answer is an error outcome, not a deletion", async () => {
		for (const status of NOT_SERVED) {
			const { result, seen } = await deleteAgainst(status);
			expect(result.outcome).toBe("uncertain");
			expect(seen).toEqual([{ method: "DELETE", path: "/v1/me" }]);
		}
	});

	test("the user stays signed in: no session ends on a 404, 405 or 501", async () => {
		for (const status of NOT_SERVED) {
			const { sessionEnded } = await deleteAgainst(status);
			expect(sessionEnded).toBe(0);
		}
	});

	test("the request is never retried automatically", async () => {
		for (const status of NOT_SERVED) {
			const { seen } = await deleteAgainst(status);
			expect(seen).toHaveLength(1);
		}
	});

	test("a 204 acknowledgement still ends the session (the contract this degrades from)", async () => {
		const { result, sessionEnded } = await deleteAgainst(204);
		expect(result.outcome).toBe("deleted");
		expect(sessionEnded).toBe(1);
	});

	test("the dialog turns an uncertain outcome into a destructive alert and keeps a Sign out button", () => {
		const code = strippedSource("./account-profile-dialog.tsx");
		expect(code).toContain('if (result.outcome === "uncertain") setOutcome("uncertain")');
		const uncertainBranch = code.slice(code.indexOf('<Alert variant="destructive">'));
		expect(uncertainBranch.length).toBeGreaterThan(0);
		expect(uncertainBranch).toContain("{copy.uncertain}");
		expect(uncertainBranch).toContain("{copy.signOut}");
		expect(accountDeletionCopy.uncertain).toContain("Deletion has not been confirmed");
	});

	test("the dialog ends the session only through the deleted outcome or the explicit Sign out button", () => {
		const code = strippedSource("./account-profile-dialog.tsx");
		// `endSession` is defined once, handed to deleteAccountThenSignOut, and called by `leave`.
		const uses = code.match(/\bendSession\b/g) ?? [];
		expect(uses).toHaveLength(3);
		expect(code).toContain("endSession,\n\t\t});");
		expect(code).toMatch(
			/const leave = async \(\) => \{\s*setSigningOut\(true\);\s*await endSession\(\);/,
		);
		// The confirm handler never signs out itself.
		const confirm = code.slice(
			code.indexOf("const confirm = async"),
			code.indexOf("return (\n\t\t<div"),
		);
		expect(confirm.length).toBeGreaterThan(0);
		expect(confirm).not.toContain("signOut(");
		expect(confirm).not.toContain("window.location");
	});
});
