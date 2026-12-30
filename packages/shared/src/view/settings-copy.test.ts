import { expect, test } from "bun:test";
import { billingCopy } from "./settings-copy";

test("the plan cards promise no protection of the server that nothing proves", () => {
	const lines = Object.values(billingCopy);
	expect(lines).toContain("Choose OpenClaw or Hermes");
	expect(lines.filter((line) => /confidential|enclave|attested/i.test(line))).toEqual([]);
});
