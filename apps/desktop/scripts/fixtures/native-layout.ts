import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeNativeInstallIdentity } from "../../../../packages/cli/src/lib/native-distribution";
import {
	NATIVE_RELEASE_MANIFEST_V2_SCHEMA,
	nativeAssetName,
	nativeBuildTargetForPlatform,
} from "../../../../packages/cli/src/lib/native-release-manifest";

/** Fake release metadata for resolver tests; never used as a real release. */
export function writeFixtureNativeMetadata(
	directory: string,
	version: string,
	installedBy?: "desktop",
): void {
	const target = nativeBuildTargetForPlatform();
	if (!target) throw new Error("Unsupported native CLI fixture target.");
	const manifest = `${NATIVE_RELEASE_MANIFEST_V2_SCHEMA}\nversion\t${version}\nartifact\t${target}\t${nativeAssetName(target)}\t${"a".repeat(64)}\n`;
	mkdirSync(join(directory, "skills", "iforge"), { recursive: true });
	mkdirSync(join(directory, "egress-addon"), { recursive: true });
	writeFileSync(join(directory, "skills", "iforge", "SKILL.md"), "# Fixture\n");
	writeFileSync(join(directory, "egress-addon", "iforge_egress_addon.py"), "# Fixture\n");
	writeFileSync(join(directory, "iforge-cli-manifest-v2.txt"), manifest);
	writeNativeInstallIdentity(directory, { version, target }, manifest, installedBy);
}
