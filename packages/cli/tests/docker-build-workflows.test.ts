import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

interface WorkflowDocument {
	env?: Record<string, unknown>;
	jobs?: Record<string, { steps?: WorkflowStep[] }>;
}

interface WorkflowStep {
	if?: string;
	id?: string;
	name?: string;
	uses?: string;
	with?: Record<string, unknown>;
	env?: Record<string, unknown>;
	run?: string;
}

const workflowsDirectory = resolve(import.meta.dir, "../../../.github/workflows");
const workflows = readdirSync(workflowsDirectory)
	.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
	.map((name) => ({
		name,
		workflow: parse(readFileSync(resolve(workflowsDirectory, name), "utf8")) as WorkflowDocument,
	}));
const mirrorAction = parse(
	readFileSync(
		resolve(import.meta.dir, "../../../.github/actions/setup-docker-hub-mirror/action.yml"),
		"utf8",
	),
) as { runs: { steps: WorkflowStep[] } };

describe("Docker build workflow contract", () => {
	test("disables build record artifact uploads for every build-push action", () => {
		const buildWorkflows = workflows.filter(({ workflow }) =>
			Object.values(workflow.jobs ?? {}).some((job) =>
				job.steps?.some((step) => step.uses?.startsWith("docker/build-push-action@")),
			),
		);

		expect(buildWorkflows.length).toBeGreaterThan(0);
		for (const { name, workflow } of buildWorkflows) {
			expect(workflow.env?.DOCKER_BUILD_RECORD_UPLOAD, name).toBe("false");
		}
	});

	test("creates one pinned mirrored builder and selects it for plain Docker builds", () => {
		const steps = mirrorAction.runs.steps;
		const builders = steps.filter((step) => step.uses?.startsWith("docker/setup-buildx-action@"));
		expect(builders).toHaveLength(1);
		expect(builders[0]?.uses).toMatch(/^docker\/setup-buildx-action@[a-f0-9]{40}$/);
		expect(builders[0]?.with?.use).toBe(true);
		expect(builders[0]?.with?.["buildkitd-config-inline"]).toMatch(
			/\[registry\."docker\.io"\]\s+mirrors\s*=\s*\["mirror\.gcr\.io"\]/,
		);
		const selection = steps.find((step) => step.run?.includes("BUILDX_BUILDER="));
		expect(selection?.env?.MIRROR_BUILDER).toBe(`\${{ steps.${builders[0]?.id}.outputs.name }}`);
		expect(selection?.run).toContain("DOCKER_BUILD_LOAD=1");
	});

	// clean-test-runner-ci.yml is the fork's own workflow (06.5-04 R2) and keeps its own builder.
	// D-15 keeps the mirror action with the callers that still use it (06.5 ledger (c)). Upstream moved
	// backend-ci.yml:sidecar and client-ci.yml:whatsapp-native-e2e to direct authenticated Hub pulls
	// (#1668, taken in step 5), so those two follow the direct-pull contract below.
	test.each([
		["cli-systemd-e2e.yml", "privileged-systemd-e2e", "Test systemd command failure boundaries"],
		[
			"hermes-upstream-contract.yml",
			"contract",
			"Run adapter contract against the latest official Hermes install",
		],
	])(
		"configures the mirrored builder before container scripts in %s:%s",
		(name, jobName, containerStep) => {
			const workflow = workflows.find((entry) => entry.name === name)?.workflow;
			const steps = workflow?.jobs?.[jobName]?.steps ?? [];
			const mirror = steps.findIndex(
				(step) => step.uses === "./.github/actions/setup-docker-hub-mirror",
			);
			expect(mirror).toBeGreaterThanOrEqual(0);
			expect(mirror).toBeLessThan(steps.findIndex((step) => step.name === containerStep));
		},
	);

	test.each([
		["backend-ci.yml", "sidecar", "Kamal 2.12 render contract"],
		["client-ci.yml", "whatsapp-native-e2e", "Test stock OpenClaw and Hermes WhatsApp plugins"],
	])(
		"uses direct authenticated Hub pulls before building in %s:%s",
		(name, jobName, containerStep) => {
			const workflow = workflows.find((entry) => entry.name === name)?.workflow;
			const steps = workflow?.jobs?.[jobName]?.steps ?? [];
			const login = steps.findIndex((step) => step.uses === "docker/login-action@v4");
			const builder = steps.findIndex((step) =>
				step.uses?.startsWith("docker/setup-buildx-action@"),
			);
			expect(login).toBeGreaterThanOrEqual(0);
			expect(login).toBeLessThan(builder);
			expect(builder).toBeLessThan(steps.findIndex((step) => step.name === containerStep));
			expect(steps[login]).toMatchObject({
				if: "env.DOCKERHUB_USERNAME != '' && env.DOCKERHUB_TOKEN != ''",
				with: {
					username: `\${{ env.DOCKERHUB_USERNAME }}`,
					password: `\${{ env.DOCKERHUB_TOKEN }}`,
				},
			});
			expect(steps[builder]?.with?.["buildkitd-config-inline"]).toBeUndefined();
			expect(steps.some((step) => step.uses === "./.github/actions/setup-docker-hub-mirror")).toBe(
				false,
			);
			if (jobName === "sidecar") {
				const selection = steps.findIndex((step) => step.run?.includes("BUILDX_BUILDER="));
				expect(steps[selection]?.env?.BUILDER).toBe(`\${{ steps.buildx.outputs.name }}`);
				expect(selection).toBeLessThan(steps.findIndex((step) => step.name === containerStep));
			}
		},
	);

	test("prefetches the BuildKit runtime before bootstrapping builders", () => {
		const prefetch = mirrorAction.runs.steps.findIndex((step) => step.id === "prefetch");
		const builder = mirrorAction.runs.steps.findIndex((step) =>
			step.uses?.startsWith("docker/setup-buildx-action@"),
		);
		expect(prefetch).toBeGreaterThanOrEqual(0);
		expect(prefetch).toBeLessThan(builder);
		for (const { workflow } of workflows) {
			for (const job of Object.values(workflow.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					if (step.uses !== "./.github/actions/setup-docker-hub-mirror") continue;
					expect(String(step.with?.["prefetch-images"]).split(/\s+/)).toContain(
						"moby/buildkit:buildx-stable-1",
					);
				}
			}
		}
	});

	test("loads script-built runtime images only when CI requests it", () => {
		for (const script of [
			"test-systemd-command.sh",
			"test-runtime-official-installer-systemd.sh",
			"test-hermes-upstream-contract.sh",
		]) {
			const source = readFileSync(resolve(import.meta.dir, "../../../scripts", script), "utf8");
			expect(source, script).toMatch(/if \[\[ "\$\{DOCKER_BUILD_LOAD:-0\}" == "1" \]\]/);
			expect(source, script).toContain("load_args+=(--load)");
			expect(source, script).toMatch(/docker build[^\n]*"\$\{load_args\[@\]\}"/);
			expect(source.indexOf("docker build"), script).toBeLessThan(source.indexOf("docker run --"));
		}
		const runner = readFileSync(resolve(import.meta.dir, "../../../scripts/test.sh"), "utf8");
		expect(runner).toMatch(
			/if \[\[ "\$\{DOCKER_BUILD_LOAD:-0\}" == "1" \]\]; then[\s\S]*?docker buildx bake[^\n]*--load "\$\{bake_args\[@\]\}" test-runner[\s\S]*?else\s+compose build "\$\{build_args\[@\]\}" test-runner/,
		);
	});
});
