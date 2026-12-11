import { describe, expect, test } from "bun:test";
import { welcomeWalletTitle } from "./welcome-wallet";

describe("welcomeWalletTitle", () => {
	test("welcomes the user to iforge before any grant state is known", () => {
		expect(
			welcomeWalletTitle({
				grantApplied: false,
				grantPending: false,
				grantCheckTimedOut: false,
				grantAmount: null,
			}),
		).toBe("Welcome to iforge");
	});
});
