import { describe, expect, it } from "bun:test";
import {
	SKILL_SYNC_PROTOCOL_AGENT_AUTHORITATIVE_V1,
	SKILL_SYNC_PROTOCOL_HEADER,
} from "./skill-sync-protocol";

describe("skill sync protocol wire constants", () => {
	it("names the header X-Iforge-Skill-Sync-Protocol with no retired alias", () => {
		expect(SKILL_SYNC_PROTOCOL_HEADER).toBe("X-Iforge-Skill-Sync-Protocol");
		expect(SKILL_SYNC_PROTOCOL_AGENT_AUTHORITATIVE_V1).toBe("agent-authoritative-v1");
	});
});
