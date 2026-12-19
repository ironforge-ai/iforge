import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hostedCliPackageSpecSchema } from "../src/runtime/manifest-contract";

const repoRoot = resolve(import.meta.dir, "../../..");
const uatScript = readFileSync(resolve(repoRoot, "scripts/uat-hosted-runtime.sh"), "utf8");
const uatDockerfile = readFileSync(
	resolve(repoRoot, "docker/hosted-runtime-uat.Dockerfile"),
	"utf8",
);

const BOOTSTRAP_TARBALL = "/usr/local/share/iforge/bootstrap/iforge-local.tgz";

describe("hosted runtime UAT image and script", () => {
	test("seed the scoped CLI spec the manifest contract accepts", () => {
		expect(uatScript).toContain("@iforge/cli@$VERSION");
		expect(hostedCliPackageSpecSchema.safeParse("@iforge/cli@1.2.3-test").success).toBe(true);
		expect(uatScript).not.toMatch(/clawdi@/);
		expect(uatDockerfile).not.toMatch(/clawdi@/);
	});

	test("agree on one iforge-named bootstrap tarball path and the script packs the same name", () => {
		expect(uatDockerfile).toContain(BOOTSTRAP_TARBALL);
		expect(uatScript).toContain(`TARBALL=${BOOTSTRAP_TARBALL}`);
		expect(uatScript).toContain(`"packageSpec": "${BOOTSTRAP_TARBALL}"`);
		expect(uatScript).toContain('"$BUILD_DIR/iforge-local.tgz"');
		expect(uatDockerfile).toContain("COPY --chown=root:root iforge-local.tgz");
	});

	test("name no retired bootstrap directory or tarball", () => {
		for (const text of [uatScript, uatDockerfile]) {
			expect(text).not.toContain("share/clawdi");
			expect(text).not.toContain("clawdi-local.tgz");
		}
	});
});
