import { describe, expect, test } from "bun:test";
import { RUNTIME_AUTH_TOKEN_SECRET_REF, readRuntimeCredential } from "./auth-token";

describe("runtime credential reads", () => {
	test("resolves only the canonical manifest secret value", () => {
		expect(
			readRuntimeCredential({
				[RUNTIME_AUTH_TOKEN_SECRET_REF]: "runtime-token",
			}),
		).toBe("runtime-token");
		expect(readRuntimeCredential({})).toBeNull();
	});

	test("resolves the iforge ref and fails closed on the retired one", () => {
		expect(RUNTIME_AUTH_TOKEN_SECRET_REF).toBe("secret://iforge/auth-token");
		expect(readRuntimeCredential({ "secret://iforge/auth-token": "runtime-token" })).toBe(
			"runtime-token",
		);
		expect(readRuntimeCredential({ "secret://clawdi/auth-token": "retired-token" })).toBeNull();
	});

	test("does not accept ambient or legacy secret aliases", () => {
		expect(
			readRuntimeCredential({
				CLAWDI_AUTH_TOKEN: "bare-alias",
				"env://CLAWDI_AUTH_TOKEN": "environment-alias",
			}),
		).toBeNull();
	});
});
