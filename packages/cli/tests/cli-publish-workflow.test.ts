import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";

import {
	NATIVE_BINARY_NAME,
	NATIVE_RELEASE_MANIFEST_V2_NAME,
	NATIVE_RELEASE_REPOSITORY,
	nativeAssetName,
	nativeReleaseBaseUrl,
} from "../src/lib/native-release-manifest";

interface WorkflowJob {
	if?: string;
	needs?: unknown;
	"runs-on"?: string;
	env?: Record<string, string>;
	permissions?: Record<string, string>;
	steps?: Array<Record<string, unknown>>;
}

interface WorkflowDocument {
	on: { workflow_dispatch: { inputs: Record<string, unknown> } };
	jobs: Record<string, WorkflowJob>;
}

const workflow = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/cli-publish.yml"),
	"utf8",
);
const workflowDocument = parse(workflow) as WorkflowDocument;
const releaseRunbookDoc = readFileSync(
	resolve(import.meta.dir, "../../../docs/runbooks/release.md"),
	"utf8",
);
const cliDevelopmentDoc = readFileSync(
	resolve(import.meta.dir, "../../../docs/cli-development.md"),
	"utf8",
);
const managedRuntimeDoc = readFileSync(
	resolve(import.meta.dir, "../../../docs/managed-runtime.md"),
	"utf8",
);
const publishManifestCheckerPath = resolve(
	import.meta.dir,
	"../scripts/check-publish-manifest.mjs",
);
const publishManifestChecker = readFileSync(publishManifestCheckerPath, "utf8");
const manifestContract = readFileSync(
	resolve(import.meta.dir, "../src/runtime/manifest-contract.ts"),
	"utf8",
);
const installScript = readFileSync(resolve(import.meta.dir, "../../../install.sh"), "utf8");
const cliPackage = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../package.json"), "utf8"),
) as {
	name: string;
	version: string;
	publishConfig?: { access?: string; tag?: unknown };
};
const appleCredentials = {
	CSC_LINK: "fixture",
	CSC_KEY_PASSWORD: "fixture",
	APPLE_API_KEY_CONTENT: "fixture",
	APPLE_API_KEY_ID: "fixture",
	APPLE_API_ISSUER: "fixture",
};

describe("CLI pack inventory", () => {
	const packed = {
		id: `${cliPackage.name}@${cliPackage.version}`,
		name: cliPackage.name,
		version: cliPackage.version,
		filename: `${cliPackage.name}-${cliPackage.version}.tgz`,
		files: [
			{ path: "package.json" },
			{ path: "egress-addon/iforge_egress_addon.py" },
			{ path: "skills/future-skill/SKILL.md" },
		],
	};
	const check = (inventory: unknown) =>
		spawnSync("node", [publishManifestCheckerPath, "--pack-json"], {
			input: JSON.stringify(inventory),
			encoding: "utf8",
		});

	test("accepts the exact source and additional intentional skill files", () => {
		for (const inventory of [[packed], { [cliPackage.name]: packed }]) {
			const result = check(inventory);
			expect(result.status).toBe(0);
			expect(result.stdout.trim()).toBe(packed.filename);
		}
	});

	test("rejects Python cache directories and bytecode anywhere in the package", () => {
		for (const path of [
			"egress-addon/__pycache__/cache.json",
			"egress-addon/addon.pyc",
			"skills/future-skill/cache.pyo",
		]) {
			const result = check([{ ...packed, files: [...packed.files, { path }] }]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(path);
			expect(result.stdout).toBe("");
		}
	});

	test("fails closed for invalid inventory, identity or missing addon source", () => {
		for (const inventory of [
			null,
			[],
			[packed, packed],
			{ [cliPackage.name]: packed, other: packed },
			{ other: packed },
			{ [cliPackage.name]: [packed] },
			...[[packed], { [cliPackage.name]: packed }].flatMap((shape) =>
				[
					{ ...packed, id: "other@1.0.0" },
					{ ...packed, name: "other" },
					{ ...packed, version: "unreviewed" },
					{ ...packed, filename: `../${packed.filename}` },
					...["../escape", "/absolute", "a/../b", "a//b", "./file", "a\\b", "C:drive", "a\n"].map(
						(path) => ({ ...packed, files: [...packed.files, { path }] }),
					),
				].map((entry) => (Array.isArray(shape) ? [entry] : { [cliPackage.name]: entry })),
			),
			[{ ...packed, files: [{ path: 1 }] }],
			[{ ...packed, files: [{ path: "package.json" }] }],
		]) {
			const result = check(inventory);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
		}
	});
});

describe("CLI publish workflow contract", () => {
	test("publishes only v2 and verifies all eight native archives", () => {
		const build = workflowDocument.jobs["build-immutable-artifact"];
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"];
		expect(build.steps?.find((step) => step.id === "pack_release")?.run).toContain(
			'cp dist-release/iforge-cli-manifest-v2.txt "$release_dir/"',
		);
		const verification = publish.steps?.find((step) => step.id === "verify_release")?.run;
		expect(workflow).not.toContain("iforge-cli-manifest.txt");
		expect(verification).toContain("test -s iforge-cli-manifest-v2.txt");
		expect(verification).toContain(
			"for target in linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-x64 darwin-arm64 win32-x64 win32-arm64; do",
		);
		const release = publish.steps?.find((step) => step.id === "release")?.run;
		expect(typeof release).toBe("string");
		if (typeof release !== "string") throw new Error("release step is missing");
		expect(release.match(/release\/iforge-cli-manifest-v2\.txt/g)).toHaveLength(2);
	});

	test("ships the Unix installer as a verified release asset and no PowerShell installer", () => {
		const build = workflowDocument.jobs["build-immutable-artifact"];
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"];
		const pack = build.steps?.find((step) => step.id === "pack_release")?.run;
		expect(pack).toContain('cp ../../install.sh "$release_dir/"');
		expect(pack).not.toContain("install.ps1");
		const verification = publish.steps?.find((step) => step.id === "verify_release")?.run;
		expect(verification).toContain("test -s install.sh");
		expect(verification).not.toContain("install.ps1");
		const release = publish.steps?.find((step) => step.id === "release")?.run;
		if (typeof release !== "string") throw new Error("release step is missing");
		expect(release.match(/release\/install\.sh/g)).toHaveLength(2);
		expect(release).not.toContain("install.ps1");
	});

	test("attests native archives and the v2 manifest after verification and before release", () => {
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"];
		const steps = publish.steps ?? [];
		const attestIndex = steps.findIndex((step) => step.uses === "actions/attest@v4");
		expect(attestIndex).toBeGreaterThan(steps.findIndex((step) => step.id === "verify_release"));
		expect(attestIndex).toBeLessThan(steps.findIndex((step) => step.id === "release"));
		expect(steps[attestIndex]?.with).toEqual({
			"subject-path": "release/iforge-cli-*.tar.gz\nrelease/iforge-cli-manifest-v2.txt\n",
		});
		for (const permission of ["id-token", "attestations", "artifact-metadata"]) {
			expect(publish.permissions?.[permission]).toBe("write");
		}
	});

	test("keeps current-run release decisions inside the protected publish topology", () => {
		const build = workflowDocument.jobs["build-immutable-artifact"];
		const sign = workflowDocument.jobs["sign-macos-native"];
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"];

		expect(Object.keys(workflowDocument.jobs)).toEqual([
			"release-check",
			"build-immutable-artifact",
			"sign-macos-native",
			"publish-immutable-artifact-with-oidc",
		]);
		expect(build.permissions).toEqual({ contents: "read" });
		expect(build.needs).toBe("release-check");
		expect(build.if).toBe("needs.release-check.outputs.publish == 'true'");
		expect(sign.needs).toBe("build-immutable-artifact");
		expect(publish.needs).toEqual(["build-immutable-artifact", "sign-macos-native"]);
		expect(publish.permissions).toEqual({
			contents: "write",
			"id-token": "write",
			attestations: "write",
			"artifact-metadata": "write",
		});
		expect(build.steps?.find((step) => step.id === "check")?.["working-directory"]).toBe(
			"packages/cli",
		);
		expect(build.steps?.map((step) => step.id).filter(Boolean)).toEqual([
			"check",
			"build_native_release",
			"pack_release",
		]);
		for (const stepId of ["build_native_release", "pack_release"]) {
			expect(build.steps?.find((step) => step.id === stepId)?.["working-directory"]).toBe(
				"packages/cli",
			);
		}
		expect(publish.steps?.map((step) => step.id).filter(Boolean)).toEqual([
			"verify_release",
			"release",
			"publish",
		]);
	});

	test("keeps the protected OIDC publish fully repository-local", () => {
		const build = workflow.indexOf("  build-immutable-artifact:");
		const publish = workflow.indexOf("  publish-immutable-artifact-with-oidc:");
		const buildJob = workflow.slice(build, publish);
		const publishJob = workflow.slice(publish);

		expect(build).toBeGreaterThan(-1);
		expect(publish).toBeGreaterThan(build);
		expect(buildJob).toContain(
			`runs-on: \${{ vars.CI_RUNNER || 'blacksmith-16vcpu-ubuntu-2404' }}`,
		);
		expect(publishJob).toContain("runs-on: ubuntu-latest");
		expect(publishJob).not.toContain("vars.CI_RUNNER");
		expect(workflow).toContain("needs: [build-immutable-artifact, sign-macos-native]");
		expect(workflow).toContain("environment: npm");
		expect(workflow).toContain("id-token: write");
		expect(publishJob).toContain('node-version: "24"');
		expect(publishJob).toContain("npm install --global npm@11.5.1");
		expect(publishJob).toContain('test "$(npm --version)" = "11.5.1"');
		expect(workflow.match(/test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/g)).toHaveLength(2);
		expect(workflow).not.toContain("git checkout --detach");
		expect(workflow).not.toContain("source_commit");
		expect(workflow).not.toContain("Clawdi-AI/clawdi-hosted");
		expect(workflow).not.toContain("uses: Clawdi-AI/");
		expect(workflow).not.toContain("repository_dispatch");
		expect(workflow).not.toContain("workflow_run");
		expect(workflow).not.toContain("repository: Clawdi-AI/");
	});

	test("opts into ad-hoc signing only on explicit dispatch and records the mode", () => {
		const sign = workflowDocument.jobs["sign-macos-native"];
		expect(workflowDocument.on.workflow_dispatch.inputs.macos_signing).toMatchObject({
			type: "choice",
			default: "developer-id",
			options: ["developer-id", "adhoc"],
		});
		expect(sign.env?.MACOS_SIGNING).toBe(
			`\${{ github.event_name == 'workflow_dispatch' && inputs.macos_signing == 'adhoc' && 'adhoc' || 'developer-id' }}`,
		);
		const steps = sign.steps ?? [];
		const developer = steps.find(
			(step) => step.name === "Sign and notarize macOS native CLI archives",
		);
		const adhoc = steps.find((step) => step.name === "Ad-hoc sign macOS native CLI archives");
		expect(developer?.if).toBe("env.MACOS_SIGNING == 'developer-id'");
		expect(adhoc?.if).toBe("env.MACOS_SIGNING == 'adhoc'");
		expect(JSON.stringify([sign.env, ...steps.filter((step) => step !== developer)])).not.toContain(
			"secrets.",
		);
		expect(adhoc?.run).not.toMatch(/APPLE_API|CSC_|keychain|notarytool/);
		expect(adhoc?.run).toContain("codesign --force --sign - --options runtime");
		expect(adhoc?.run).toContain('--entitlements "$entitlements"');
		expect(adhoc?.run).toContain('codesign --verify --strict --verbose=2 "$cli"');
		expect(adhoc?.run).toContain('version="$("$cli" --version)"');
		expect(adhoc?.run).toContain('test "$version" = "$CLI_VERSION"');
		const summary = steps.find((step) => step.name === "Record macOS signing mode")?.run;
		expect(summary).toContain('"$MACOS_SIGNING" >> "$GITHUB_STEP_SUMMARY"');
		const manifest = steps.find(
			(step) => step.name === "Refresh and verify native release manifest",
		);
		expect(manifest?.if).toBeUndefined();
		expect(manifest?.run).toMatch(
			/refresh-native-release-manifest\.mjs[\s\S]*check-native-release\.mjs/,
		);
		const manifestIndex = steps.indexOf(manifest ?? {});
		expect(manifestIndex).toBeGreaterThan(steps.indexOf(developer ?? {}));
		expect(manifestIndex).toBeGreaterThan(steps.indexOf(adhoc ?? {}));
		expect(manifestIndex).toBeLessThan(
			steps.findIndex((step) => step.uses === "actions/upload-artifact@v7"),
		);
	});

	test("verifies Developer ID and notarization before repacking macOS archives", () => {
		const sign = workflowDocument.jobs["sign-macos-native"];
		const signRun = sign.steps?.find((step) =>
			String(step.name).startsWith("Sign and notarize"),
		)?.run;
		expect(sign?.["runs-on"]).toBe("macos-15");
		expect(typeof signRun).toBe("string");
		if (typeof signRun !== "string") throw new Error("signing step is missing");
		for (const secret of Object.keys(appleCredentials)) {
			expect(signRun).toContain(secret);
		}
		expect(signRun).toContain("with-signing-keychain.sh");
		expect(signRun).toContain(
			"bash ./apps/desktop/scripts/with-signing-keychain.sh bash -s <<'SIGN'",
		);
		expect(signRun).toContain("codesign --force --options runtime --timestamp");
		expect(signRun).toContain("--identifier dev.iforge.cli");
		expect(signRun).toContain("--entitlements");
		expect(signRun).toContain("^Authority=Developer ID Application:");
		expect(signRun).toContain("^TeamIdentifier=[A-Z0-9]{10}$");
		expect(signRun).toContain("xcrun notarytool submit");
		expect(signRun).toContain("xcrun notarytool log");
		expect(signRun).toContain("submission_status");
		expect(signRun).toContain("status=$" + "{submission_status:-unknown}");
		expect(signRun).toContain("Apple notarization did not succeed");
		expect(signRun).toContain("notarizing_macos_software_before_distribution");
		expect(signRun).toContain("TN2206");
		expect(signRun).toContain("spctl --assess --type execute");
		expect(signRun).toContain("if ! spctl --assess --type execute");
		expect(signRun).toContain("informational assessment rejected the bare CLI");
		expect(signRun.indexOf("xcrun notarytool log")).toBeLessThan(
			signRun.indexOf("if ! spctl --assess --type execute"),
		);
		expect(signRun).toContain("Bare executables cannot be stapled");
		expect(signRun).toContain("for target in darwin-x64 darwin-arm64; do");
		expect(signRun).toContain('tar -xpzf "$archive" -C "$stage"');
		// The target travels as the script's third argument: the workflow surface carries no
		// upstream-named environment variable.
		expect(signRun).toContain("bun run packages/cli/scripts/package-native-release.mjs");
		expect(signRun).toContain('"$stage" "$PWD/release" "$target"');
		expect(signRun.indexOf("if ! spctl --assess --type execute")).toBeLessThan(
			signRun.indexOf("package-native-release.mjs"),
		);
		const buildScript = readFileSync(
			resolve(import.meta.dir, "../scripts/build-native-release.mjs"),
			"utf8",
		);
		expect(buildScript).toContain('run(resolve(scriptDir, "package-native-release.mjs")');
		expect(signRun).not.toContain("exit 0");
	});

	test("fails before signing or final upload when any release credential is missing", () => {
		const sign = workflowDocument.jobs["sign-macos-native"];
		const signStep = sign.steps?.find((step) => String(step.name).startsWith("Sign and notarize"));
		const run = signStep?.run;
		if (typeof run !== "string") throw new Error("signing step is missing");
		expect(signStep?.["continue-on-error"]).toBeUndefined();
		for (const missing of Object.keys(appleCredentials)) {
			const result = spawnSync("bash", ["--noprofile", "--norc", "-c", run], {
				encoding: "utf8",
				env: { PATH: process.env.PATH, ...appleCredentials, [missing]: "" },
			});
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("credentials are incomplete");
			expect(result.stdout).toBe("");
		}
		const steps = sign.steps ?? [];
		expect(steps.findIndex((step) => step.uses === "actions/upload-artifact@v7")).toBeGreaterThan(
			steps.indexOf(signStep ?? {}),
		);
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"];
		expect(publish.needs).toContain("sign-macos-native");
		expect(publish.if).toBeUndefined();
	});

	test.each(["developer-id", "adhoc"])("%s refreshes hashes for both signed archives", (mode) => {
		const steps = workflowDocument.jobs["sign-macos-native"].steps ?? [];
		const signing = steps.find((step) => step.if === `env.MACOS_SIGNING == '${mode}'`)?.run;
		const manifestCheck = steps.find(
			(step) => step.name === "Refresh and verify native release manifest",
		)?.run;
		if (typeof signing !== "string" || typeof manifestCheck !== "string")
			throw new Error("signing or manifest step is missing");
		const adhoc = mode === "adhoc";
		const unexpectedAppleTool =
			"echo 'Unexpected Apple credential or notarization tool' >&2; exit 1";
		const directory = mkdtempSync(join(tmpdir(), "iforge-signing-workflow-"));
		try {
			const bin = join(directory, "bin");
			const release = join(directory, "release");
			const runnerTemp = join(directory, "runner-temp");
			for (const path of [bin, release, runnerTemp, join(directory, "apps/desktop/scripts")])
				mkdirSync(path, { recursive: true });
			symlinkSync(
				resolve(import.meta.dir, "../../../packages"),
				join(directory, "packages"),
				"dir",
			);
			writeFileSync(
				join(directory, "apps/desktop/scripts/with-signing-keychain.sh"),
				adhoc ? unexpectedAppleTool : 'exec "$@"\n',
			);
			// Apple tooling is unavailable on Linux. Exercise the real shell gates,
			// archive repacking and manifest checks with only the OS tools replaced.
			const tools: Record<string, string> = {
				codesign: `case "$1" in
  --force) for cli do :; done; printf '\n# signed fixture\n' >> "$cli" ;;
  -dv) printf '%s\n' '${adhoc ? "Signature=adhoc" : "Authority=Developer ID Application: Fixture\nTeamIdentifier=ABCDE12345"}' >&2 ;;
esac`,
				xcrun: adhoc
					? unexpectedAppleTool
					: `case "$2" in
  submit) printf '{"id":"fixture-submission","status":"Accepted"}\n' ;;
  *) printf '{}\n' ;;
esac`,
				ditto: adhoc ? unexpectedAppleTool : "exit 0",
				spctl: adhoc ? unexpectedAppleTool : "exit 1",
				security: unexpectedAppleTool,
			};
			for (const [name, script] of Object.entries(tools))
				writeFileSync(join(bin, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 });
			const targets = [
				"linux-x64",
				"linux-arm64",
				"linux-x64-musl",
				"linux-arm64-musl",
				"darwin-x64",
				"darwin-arm64",
				"win32-x64",
				"win32-arm64",
			];
			const before = new Map<string, string>();
			for (const target of targets) {
				const stage = join(directory, target);
				for (const file of [
					target.startsWith("win32") ? "iforge.exe" : "iforge",
					"egress-addon/iforge_egress_addon.py",
					"skills/iforge/SKILL.md",
					"skills/hosted-versions/1/iforge/SKILL.md",
				]) {
					mkdirSync(resolve(stage, file, ".."), { recursive: true });
					const payload =
						file === "iforge" && target.startsWith("darwin")
							? '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\nprintf "%s\\n" "$CLI_VERSION"\n'
							: "fixture payload";
					writeFileSync(join(stage, file), payload, { mode: 0o755 });
				}
				const pack = spawnSync(
					process.execPath,
					[resolve(import.meta.dir, "../scripts/package-native-release.mjs"), stage, release],
					{ encoding: "utf8", env: { ...process.env, CLAWDI_NATIVE_TARGET: target } },
				);
				expect(pack.status).toBe(0);
				before.set(
					target,
					createHash("sha256")
						.update(readFileSync(join(release, `iforge-cli-${target}.tar.gz`)))
						.digest("hex"),
				);
			}
			const run = (script: string) =>
				spawnSync("bash", ["--noprofile", "--norc", "-ec", script], {
					cwd: directory,
					encoding: "utf8",
					env: {
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						RUNNER_TEMP: runnerTemp,
						CLI_VERSION: cliPackage.version,
						...(!adhoc ? appleCredentials : {}),
					},
				});
			const signed = run(signing);
			expect(signed.stderr).not.toContain("Unexpected Apple");
			expect(signed.status).toBe(0);
			const result = run(manifestCheck);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("v2: 8 targets");
			const manifest = readFileSync(join(release, "iforge-cli-manifest-v2.txt"), "utf8");
			for (const target of targets) {
				const digest = createHash("sha256")
					.update(readFileSync(join(release, `iforge-cli-${target}.tar.gz`)))
					.digest("hex");
				expect(digest === before.get(target)).toBe(!target.startsWith("darwin"));
				expect(manifest).toContain(`artifact\t${target}\tiforge-cli-${target}.tar.gz\t${digest}`);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("keeps every macOS shell step free of GNU-only commands", () => {
		const sign = workflowDocument.jobs["sign-macos-native"];
		for (const step of sign.steps ?? []) {
			if (typeof step.run !== "string") continue;
			expect(step.run).not.toMatch(/--(?:owner|group|numeric-owner|sort|mtime)(?:[=\s]|$)/);
			expect(step.run).not.toMatch(/\b(?:sha256sum|mapfile|readarray)\b|\bsed\s+-i\b/);
			expect(step.run).not.toMatch(/\btar\s[^\n]*\s-\w*c\w*/);
		}
	});

	test("builds and publishes the same verified tarball exactly once", () => {
		const publishCommands = workflow.match(/npm publish /g) ?? [];

		expect(publishCommands).toHaveLength(1);
		expect(workflow).not.toContain("publishConfig");
		expect(workflow).toContain(
			`NPM_TAG: \${{ needs['build-immutable-artifact'].outputs.npm_tag }}`,
		);
		expect(workflow).toContain(
			'npm publish "./release/$CLI_TARBALL_FILENAME" --access public --provenance --ignore-scripts --tag "$NPM_TAG"',
		);
		expect(cliPackage.version).not.toContain("-");
		expect(cliPackage.publishConfig).toEqual({ access: "public" });
		expect(publishManifestChecker).toContain(
			'Object.hasOwn(packageJson.publishConfig ?? {}, "tag")',
		);
		expect(publishManifestChecker).toContain(
			"published CLI package must not declare publishConfig.tag",
		);
		expect(workflow).toContain("node scripts/check-publish-manifest.mjs");
		expect(workflow).toContain("CLI_ARTIFACT_NAME: iforge-cli-release");
		expect(workflow).toContain(
			`CLI_TARBALL_FILENAME: \${{ needs['build-immutable-artifact'].outputs.cli_tarball_filename }}`,
		);
		expect(workflow).toContain('tarball="$CLI_TARBALL_FILENAME"');
		expect(workflow).toContain(`name: \${{ env.CLI_ARTIFACT_NAME }}`);
		expect(workflow).toContain("run: bun run typecheck");
		expect(workflow).toContain("- name: Test (ephemeral internal suite)");
		expect(workflow).toContain("run: bun test --isolate --max-concurrency=1 packages/cli");
		expect(workflow).toContain("- name: Native lifecycle (ephemeral internal suite)");
		expect(workflow.indexOf("- name: Build package and native release matrix")).toBeLessThan(
			workflow.indexOf("- name: Native lifecycle"),
		);
		expect(workflow).toContain('npm install "$tarball_path" --ignore-scripts --no-audit --no-fund');
		expect(workflow).toContain('sha256sum --check "$tarball.sha256"');
		expect(workflow.match(/npm pack /g) ?? []).toHaveLength(1);
		expect(workflow.indexOf("npm pack ")).toBeLessThan(workflow.indexOf("npm publish "));
		expect(workflow).not.toMatch(/npm dist-tag (?:add|rm)/);
		expect(workflow).not.toContain("npm stage publish");
		expect(workflow).not.toContain("NPM_TOKEN");
	});

	test("publishes only an absent exact version and verifies artifact integrity", () => {
		const publishJob = workflow.slice(workflow.indexOf("  publish-immutable-artifact-with-oidc:"));
		const absenceCheck = publishJob.indexOf("if ! npm_release_visible; then");
		const publishCommand = publishJob.indexOf("npm publish ");
		const visibilityWait = publishJob.indexOf("for attempt in $(seq 1 12); do", publishCommand);
		const versionRead = publishJob.indexOf(
			'registry_version=$(npm view "@iforge/cli@$VERSION" version)',
		);
		const integrityRead = publishJob.indexOf(
			'published_integrity=$(npm view "@iforge/cli@$VERSION" dist.integrity)',
		);

		expect(workflow).toContain('- "packages/cli/package.json"');
		expect(absenceCheck).toBeGreaterThan(-1);
		expect(absenceCheck).toBeLessThan(publishCommand);
		expect(visibilityWait).toBeGreaterThan(publishCommand);
		expect(visibilityWait).toBeLessThan(versionRead);
		expect(versionRead).toBeLessThan(integrityRead);
		expect(publishJob).toContain('test "$registry_version" = "$VERSION"');
		expect(publishJob).toContain('if [ "$published_integrity" != "$local_integrity" ]; then');
		expect(publishJob).toContain(
			'echo "@iforge/cli@$VERSION registry integrity does not match this workflow artifact" >&2',
		);
		expect(workflow).toContain('if [ "$attempt" -lt 12 ]; then sleep 5; fi');
		expect(workflow).toContain(
			'echo "@iforge/cli@$VERSION was not visible in the npm registry after 60 seconds" >&2',
		);
	});

	test("creates or completes only the current commit GitHub release", () => {
		expect(workflow.indexOf('release create "$tag"')).toBeLessThan(
			workflow.indexOf("npm publish "),
		);
		expect(workflow.lastIndexOf('gh release edit "$tag" --draft=false')).toBeLessThan(
			workflow.indexOf("npm publish "),
		);
		expect(workflow).toContain('if [ "$tag_commit" != "$GITHUB_SHA" ]; then');
		expect(workflow).toContain("release.targetCommitish !== process.env.EXPECTED_COMMIT");
		expect(workflow).toContain('console.log(release.isDraft ? "resume-draft" : "none")');
		expect(workflow).toContain('gh release upload "$tag"');
		expect(workflow).toContain("--clobber");
		expect(workflow).toContain('--target "$GITHUB_SHA"');
		expect(workflow).toContain("--draft");
		expect(workflow).toContain('gh release edit "$tag" --draft=false');
		expect(workflow.match(/gh release upload /g)).toHaveLength(1);
		expect(workflow.match(/gh release edit "\$tag" --draft=false/g)).toHaveLength(2);
		expect(workflow.match(/release create "\$tag"/g)).toHaveLength(1);
		expect(workflow).toContain('case "$NPM_TAG" in');
		expect(workflow).toContain("args+=(--prerelease)");
		expect(workflow).toContain("latest) ;;");
		expect(workflow).toContain('echo "unsupported npm release tag: $NPM_TAG" >&2');
		expect(workflow).not.toContain("pull_request:");
	});

	test("keeps Hosted production semantics exact-version only", () => {
		for (const surface of [workflow, cliDevelopmentDoc, releaseRunbookDoc, manifestContract]) {
			expect(surface).not.toMatch(/(?:clawdi|@iforge\/cli)@agent-v2(?!-)/);
		}
		expect(workflow).toContain("npm install -g @iforge/cli@$VERSION");
		expect(cliDevelopmentDoc).toMatch(
			/explicitly supplies the exact\s+`@iforge\/cli@<semver>` package spec/,
		);
		expect(cliDevelopmentDoc).toContain("fails closed when the exact input is missing");
		expect(releaseRunbookDoc).toMatch(
			/supplies the exact\s+`@iforge\/cli@<semver>`\s+package\s+spec/,
		);
		expect(releaseRunbookDoc).toMatch(/fails when the exact spec is\s+missing/);
		for (const surface of [cliDevelopmentDoc, releaseRunbookDoc]) {
			expect(surface).toMatch(/never\s+resolves\s+an\s+npm\s+dist-tag/);
			expect(surface).not.toContain("resolves that candidate");
		}
		expect(manifestContract).toContain("must be @iforge/cli@<exact-semver>");
		expect(workflow).not.toContain("npm view @iforge/cli@agent-v2");
	});

	test("documents and verifies only the scoped @iforge/cli package, never upstream's", () => {
		expect(releaseRunbookDoc).toContain('npm view "@iforge/cli@$CLI_VERSION" version');
		expect(cliDevelopmentDoc).toContain("npm view @iforge/cli@<exact-version> version");
		// The retired spellings: the unscoped package spec, key and source, its layout path, and
		// an `npm view` of it. CHANGELOG.md is the one place they stay, because those releases
		// were published under that name (D-14).
		const retired = [
			/clawdi@/,
			/npm:clawdi/,
			/clawdiCli/,
			/npm view clawdi/,
			/node_modules\/clawdi/,
		];
		for (const surface of [releaseRunbookDoc, cliDevelopmentDoc, managedRuntimeDoc]) {
			for (const pattern of retired) expect(surface).not.toMatch(pattern);
		}
		expect(managedRuntimeDoc).toContain("iforgeCli.source");
		expect(managedRuntimeDoc).toContain("`npm:@iforge/cli`");
	});

	// `native-release-manifest.ts` is the single TypeScript authority for the release
	// protocol, but neither this workflow nor `install.sh` can import a TypeScript module,
	// so both are unlinked duplicates of it. Every literal below is derived from that
	// authority rather than retyped, so a rename on either side fails here instead of
	// silently shipping a workflow that uploads assets no installer can find. These
	// workflows never execute against this repository's origin, so this is the only signal.
	test("spells the release protocol exactly as native-release-manifest.ts defines it", () => {
		const assetPrefix = nativeAssetName("linux-x64").replace(/linux-x64\.tar\.gz$/, "");
		const releaseBase = nativeReleaseBaseUrl("0.0.0");
		const releaseTagPrefix = releaseBase.slice(releaseBase.lastIndexOf("/") + 1, -"0.0.0".length);

		expect(assetPrefix).toBe("iforge-cli-");
		expect(releaseTagPrefix).toBe("iforge-cli-v");

		// The upload/download artifact name shares the asset prefix: one naming scheme.
		expect(workflow).toContain(`CLI_ARTIFACT_NAME: ${assetPrefix}release`);
		expect(workflow).toContain(`release_dir="$RUNNER_TEMP/${assetPrefix}release"`);
		expect(workflow).toContain(`path: \${{ runner.temp }}/${assetPrefix}release/`);

		// The npm tarball, the native archives and the manifest, as the build job names them.
		expect(workflow).toContain(
			`cli_tarball_filename: \`${assetPrefix}\${process.env.VERSION}.tgz\``,
		);
		expect(workflow).toContain(`cp dist-release/${assetPrefix}*.tar.gz "$release_dir/"`);
		expect(workflow).toContain(
			`cp dist-release/${NATIVE_RELEASE_MANIFEST_V2_NAME} "$release_dir/"`,
		);
		expect(workflow).toContain(`"$install_dir/node_modules/.bin/${NATIVE_BINARY_NAME}" --version`);

		// The same names again in the publish job, which only ever sees the artifact.
		expect(workflow).toContain(`test -s ${NATIVE_RELEASE_MANIFEST_V2_NAME}`);
		expect(workflow).toContain(`test -s "${assetPrefix}$target.tar.gz"`);
		// `(?<!dist-)` keeps the build job's `cp dist-release/...` out of the count: the three
		// expected matches are the attestation subject, the resume-draft upload and the
		// create-draft argument list.
		const uploadedAssets = new RegExp(`(?<!dist-)release/${assetPrefix}\\*\\.tar\\.gz`, "g");
		const uploadedManifest = new RegExp(
			`(?<!dist-)release/${NATIVE_RELEASE_MANIFEST_V2_NAME.replace(/\./g, "\\.")}`,
			"g",
		);
		expect(workflow.match(uploadedAssets)).toHaveLength(3);
		expect(workflow.match(uploadedManifest)).toHaveLength(3);

		// The GitHub release tag, and the tag listing that finds the previous one.
		expect(workflow).toContain(`tag="${releaseTagPrefix}$VERSION"`);
		expect(workflow).toContain(`git tag --list '${releaseTagPrefix}*'`);

		// The install one-liner in the release notes, and install.sh itself, must both
		// address this fork's repository and build the same download base as the CLI reader.
		expect(workflow).toContain(
			`https://raw.githubusercontent.com/${NATIVE_RELEASE_REPOSITORY}/main/install.sh`,
		);
		expect(installScript).toContain(
			`release_base="https://github.com/${NATIVE_RELEASE_REPOSITORY}/releases/download/${releaseTagPrefix}$version"`,
		);

		// Nothing may still carry the pre-rebrand release protocol.
		for (const surface of [workflow, installScript]) {
			expect(surface).not.toContain("clawdi-cli-");
		}
	});

	// The release-check step runs on a runner, so the tests run its real script against a stub npm.
	function runReleaseCheck(npmStub: string, version = "0.14.0") {
		const dir = mkdtempSync(join(tmpdir(), "release-check-"));
		try {
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "npm"), `#!/bin/bash\n${npmStub}\n`, { mode: 0o755 });
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@iforge/cli", version }));
			const output = join(dir, "github-output");
			writeFileSync(output, "");
			const script = workflowDocument.jobs["release-check"]?.steps?.find(
				(step) => step.id === "check",
			)?.run;
			if (typeof script !== "string") throw new Error("release-check script is missing");
			const result = spawnSync("bash", ["-e", "-c", script], {
				cwd: dir,
				encoding: "utf8",
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					EVENT_NAME: "workflow_dispatch",
					PREVIOUS_SHA: "",
					GITHUB_OUTPUT: output,
				},
			});
			return { ...result, githubOutput: readFileSync(output, "utf8") };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("release check turns an npm E404 into an explicit bootstrap failure", () => {
		const result = runReleaseCheck(
			'echo "npm error code E404" >&2; echo "npm error 404 Not Found - GET https://registry.npmjs.org/@iforge%2fcli" >&2; exit 1',
		);
		expect(result.status).not.toBe(0);
		expect(result.githubOutput).not.toContain("publish=");
		expect(`${result.stdout}${result.stderr}`).toContain("docs/cli-development.md");
		expect(`${result.stdout}${result.stderr}`).toContain("Bootstrap");
	});

	test("release check still fails on other registry errors without a publish verdict", () => {
		const result = runReleaseCheck('echo "npm error code ECONNRESET" >&2; exit 1');
		expect(result.status).not.toBe(0);
		expect(result.githubOutput).not.toContain("publish=");
	});

	test("release check accepts npm printing one version as a JSON string", () => {
		const published = runReleaseCheck("echo '\"0.14.0\"'");
		expect(published.status).toBe(0);
		expect(published.githubOutput).toContain("publish=false");
		const unpublished = runReleaseCheck("echo '\"0.0.0-bootstrap.0\"'");
		expect(unpublished.status).toBe(0);
		expect(unpublished.githubOutput).toContain("publish=true");
	});

	test("release check still accepts npm printing a JSON array", () => {
		const result = runReleaseCheck('echo \'["0.0.0-bootstrap.0", "0.13.0"]\'');
		expect(result.status).toBe(0);
		expect(result.githubOutput).toContain("publish=true");
	});

	test("bootstrap docs describe the one-time placeholder publish and the trusted-publisher step", () => {
		const start = cliDevelopmentDoc.indexOf("### Bootstrap");
		const end = cliDevelopmentDoc.indexOf("### To ship a new version");
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		const bootstrap = cliDevelopmentDoc.slice(start, end);
		for (const required of [
			"0.0.0-bootstrap.0",
			"--tag bootstrap",
			"trust github @iforge/cli",
			"--allow-publish",
			"macos_signing=adhoc",
			"two days",
			"workflow_dispatch",
		]) {
			expect(bootstrap).toContain(required);
		}
		const trusted = cliDevelopmentDoc.slice(cliDevelopmentDoc.indexOf("### Trusted publisher"));
		expect(trusted).toContain("11.15");
		// Upstream's `clawdi` npm package is a different product; no doc may point at it.
		for (const surface of [bootstrap, trusted, releaseRunbookDoc]) {
			expect(surface).not.toMatch(/npm (view|install|publish)[^\n]*\bclawdi\b(?!-)/);
		}
	});

	test("the first iforge release entry names @iforge/cli and the package is not below it", () => {
		const changelog = readFileSync(resolve(import.meta.dir, "../../../CHANGELOG.md"), "utf8");
		expect(changelog).toContain("## iforge CLI v0.14.0\n\nPackage: `@iforge/cli@0.14.0`");
		const [major = 0, minor = 0] = cliPackage.version.split(".").map(Number);
		expect(major > 0 || minor >= 14).toBe(true);
	});

	test("publisher uses OIDC, provenance and a GitHub-hosted runner, never an npm token", () => {
		const publish = workflowDocument.jobs["publish-immutable-artifact-with-oidc"] as WorkflowJob & {
			environment?: string;
		};
		expect(publish.environment).toBe("npm");
		expect(publish.permissions?.["id-token"]).toBe("write");
		expect(publish["runs-on"]).toBe("ubuntu-latest");
		const commands = (publish.steps ?? [])
			.map((step) => step.run)
			.filter((run): run is string => typeof run === "string");
		const publishCommand = commands.find((run) => run.includes("npm publish"));
		expect(publishCommand).toContain("--access public");
		expect(publishCommand).toContain("--provenance");
		expect(publishCommand).toContain("--ignore-scripts");
		expect(workflow).not.toContain("NPM_TOKEN");
		expect(workflow).not.toContain("NODE_AUTH_TOKEN");
	});
});
describe("CLI publish eligibility", () => {
	function checkRelease(options: {
		previousVersion?: string;
		publishedVersions?: string[];
		eventName?: string;
		npmFailure?: boolean;
		gitFailure?: boolean;
		invalidRegistryResponse?: boolean;
	}) {
		const run = workflowDocument.jobs["release-check"].steps?.find(
			(step) => step.id === "check",
		)?.run;
		if (typeof run !== "string") throw new Error("release eligibility step is missing");
		const directory = mkdtempSync(join(tmpdir(), "clawdi-release-check-"));
		try {
			const bin = join(directory, "bin");
			mkdirSync(bin);
			writeFileSync(join(directory, "package.json"), JSON.stringify(cliPackage));
			writeFileSync(join(directory, "outputs"), "");
			writeFileSync(
				join(bin, "git"),
				'#!/bin/sh\n[ "$GIT_FAILURE" != true ] || exit 1\nprintf \'%s\\n\' "$PREVIOUS_PACKAGE"\n',
				{ mode: 0o755 },
			);
			writeFileSync(
				join(bin, "npm"),
				'#!/bin/sh\necho queried > "$NPM_CALL"\n[ "$NPM_FAILURE" != true ] || exit 1\nprintf \'%s\\n\' "$REGISTRY_VERSIONS"\n',
				{ mode: 0o755 },
			);
			const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], {
				cwd: directory,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					GITHUB_OUTPUT: join(directory, "outputs"),
					EVENT_NAME: options.eventName ?? "push",
					PREVIOUS_SHA: "previous-push-commit",
					PREVIOUS_PACKAGE: JSON.stringify({ version: options.previousVersion ?? "0.0.0" }),
					REGISTRY_VERSIONS: options.invalidRegistryResponse
						? "null"
						: JSON.stringify(options.publishedVersions ?? []),
					NPM_CALL: join(directory, "npm-call"),
					NPM_FAILURE: String(options.npmFailure ?? false),
					GIT_FAILURE: String(options.gitFailure ?? false),
				},
			});
			return {
				...result,
				outputs: readFileSync(join(directory, "outputs"), "utf8"),
			};
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	test("skips non-version edits without querying npm", () => {
		const result = checkRelease({ previousVersion: cliPackage.version, npmFailure: true });
		expect(result.status).toBe(0);
		expect(result.outputs).toBe("publish=false\n");
		expect(result.stdout).toContain("did not change");
	});

	test("skips a version that npm already contains", () => {
		const result = checkRelease({ publishedVersions: [cliPackage.version] });
		expect(result.status).toBe(0);
		expect(result.outputs).toBe("publish=false\n");
		expect(result.stdout).toContain("is already on npm");
	});

	test("allows an unpublished bumped version", () => {
		const result = checkRelease({});
		expect(result.status).toBe(0);
		expect(result.outputs).toBe("publish=true\n");
	});

	test("allows a manual retry of an unpublished version without a push baseline", () => {
		const result = checkRelease({ eventName: "workflow_dispatch", gitFailure: true });
		expect(result.status).toBe(0);
		expect(result.outputs).toBe("publish=true\n");
	});

	test("fails closed on registry, baseline, or invalid response errors", () => {
		for (const options of [
			{ npmFailure: true },
			{ gitFailure: true },
			{ invalidRegistryResponse: true },
		]) {
			const result = checkRelease(options);
			expect(result.status).not.toBe(0);
			expect(result.outputs).toBe("");
		}
	});
});
