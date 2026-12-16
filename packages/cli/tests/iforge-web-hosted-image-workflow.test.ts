import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

interface WorkflowStep {
	env?: Record<string, unknown>;
	id?: string;
	if?: string;
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
}

interface WorkflowJob {
	concurrency?: unknown;
	environment?: unknown;
	if?: string;
	needs?: string;
	outputs?: Record<string, unknown>;
	steps?: WorkflowStep[];
}

interface WorkflowDocument {
	concurrency?: Record<string, unknown>;
	env?: Record<string, unknown>;
	jobs: Record<string, WorkflowJob>;
	on?: {
		workflow_dispatch?: {
			inputs?: Record<string, { description?: string }>;
		};
	} & Record<string, unknown>;
}

const repoRoot = resolve(import.meta.dir, "../../..");
const hostedWorkflowPath = resolve(repoRoot, ".github/workflows/iforge-web-hosted-image.yml");
// The module must load while the workflow is missing, so RED fails on
// assertions rather than at import.
const hostedSource = existsSync(hostedWorkflowPath) ? readFileSync(hostedWorkflowPath, "utf8") : "";
const hosted = (hostedSource ? parse(hostedSource) : {}) as WorkflowDocument;
const imageReleaseSource = readFileSync(
	resolve(repoRoot, ".github/workflows/iforge-image-release.yml"),
	"utf8",
);
const imageRelease = parse(imageReleaseSource) as WorkflowDocument;
const webDockerfile = readFileSync(resolve(repoRoot, "apps/web/Dockerfile"), "utf8");

// A GitHub Actions expression, built so the source holds no literal placeholder.
const EXPR_OPEN = "$" + "{{";
const expr = (inner: string) => `${EXPR_OPEN} ${inner} }}`;

const BUILD_STEP_NAME = "Build and push hosted web image";
const VALIDATE_STEP_NAME = "Validate hosted build values";
const REQUIRED_BUILD_VALUES = [
	"VITE_IFORGE_API_URL",
	"VITE_IFORGE_DEPLOY_API_URL",
	"VITE_CLERK_PUBLISHABLE_KEY",
	"VITE_STRIPE_PUBLISHABLE_KEY",
	"VITE_IFORGE_RUNTIME_HOST_SUFFIXES",
];
// Beta switches baked as reviewed literals (D-20, D-24), never repository vars.
// 06.5.3 D-21/D-20.1: hosted Hermes is offered. The runtime list is explicit so a
// third runtime is never exposed by an empty value.
const BETA_SWITCHES = {
	VITE_IFORGE_TERMINAL_WITHHELD: "true",
	VITE_IFORGE_HOSTED_RUNTIMES: "openclaw,hermes",
} as const;
const PUBLIC_BUILD_VALUES = [
	"VITE_IFORGE_API_URL",
	"VITE_IFORGE_DEPLOY_API_URL",
	"VITE_CLERK_PUBLISHABLE_KEY",
	"VITE_STRIPE_PUBLISHABLE_KEY",
	"VITE_IFORGE_RUNTIME_HOST_SUFFIXES",
	"VITE_POSTHOG_TOKEN",
	"VITE_SENTRY_DSN",
];

function steps(): WorkflowStep[] {
	return hosted.jobs?.build?.steps ?? [];
}

function buildStep(): WorkflowStep | undefined {
	return steps().find((step) => step.name === BUILD_STEP_NAME);
}

function parseBuildArgs(block: unknown): Record<string, string> {
	const args: Record<string, string> = {};
	for (const line of String(block ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		args[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
	}
	return args;
}

function builderStage(): string {
	const start = webDockerfile.indexOf("FROM deps AS builder");
	if (start < 0) return "";
	const rest = webDockerfile.slice(start + "FROM deps AS builder".length);
	const next = rest.search(/^FROM /m);
	return next < 0 ? rest : rest.slice(0, next);
}

describe("hosted web image workflow contract", () => {
	test("runs only on manual dispatch, with one optional ref input", () => {
		expect(Object.keys(hosted.on ?? {})).toEqual(["workflow_dispatch"]);
		expect(Object.keys(hosted.on?.workflow_dispatch?.inputs ?? {})).toEqual(["ref"]);
	});

	test("builds and publishes, and deploys nothing", () => {
		expect(Object.keys(hosted.jobs ?? {})).toEqual(["build"]);
		expect(Object.keys(hosted.jobs ?? {}).some((id) => /deploy/.test(id))).toBe(false);
		expect(hosted.jobs?.build?.needs).toBeUndefined();
		expect(hostedSource.length).toBeGreaterThan(0);
		expect(hostedSource).not.toContain("kamal ");
		expect(hostedSource).not.toContain("workflow_run");
	});

	test("runs in the review-gated production environment with its own queue", () => {
		expect(hosted.jobs?.build?.environment).toBe("production");
		expect(hosted.concurrency?.group).toBe("iforge-web-hosted-image");
		expect(hosted.concurrency?.["cancel-in-progress"]).toBe(false);
	});

	test("tags the hosted image with the full commit sha it built", () => {
		expect(hosted.env?.WEB_HOSTED_IMAGE_NAME).toBe("ghcr.io/ironforge-ai/iforge-web-hosted");
		expect(buildStep()?.with?.tags).toBe(
			`${expr("env.WEB_HOSTED_IMAGE_NAME")}:${expr("steps.rev.outputs.sha")}`,
		);
		const rev = steps().find((step) => step.id === "rev");
		expect(rev?.run).toContain("git rev-parse HEAD");
		const checkout = steps().find((step) => step.uses?.startsWith("actions/checkout@"));
		expect(checkout?.with?.ref).toBe(expr("steps.source-ref.outputs.ref"));
	});

	test("bakes the hosted flag and every public build value from the environment", () => {
		const args = parseBuildArgs(buildStep()?.with?.["build-args"]);
		expect(args.VITE_IFORGE_HOSTED).toBe("true");
		for (const name of PUBLIC_BUILD_VALUES) {
			expect(args[name]).toBe(expr(`vars.${name}`));
		}
		for (const [name, value] of Object.entries(BETA_SWITCHES)) {
			expect(args[name]).toBe(value);
		}
		expect(Object.keys(args).sort()).toEqual(
			["VITE_IFORGE_HOSTED", ...Object.keys(BETA_SWITCHES), ...PUBLIC_BUILD_VALUES].sort(),
		);
	});

	test("the Dockerfile declares both beta switches as empty-by-default build args", () => {
		const stage = builderStage();
		for (const name of Object.keys(BETA_SWITCHES)) {
			expect(stage).toMatch(new RegExp(`^ARG ${name}=$`, "m"));
			expect(stage).toContain(`${name}="\${${name}}"`);
		}
	});

	test("passes no workflow input or secret into the image", () => {
		const block = String(buildStep()?.with?.["build-args"] ?? "");
		expect(block.length).toBeGreaterThan(0);
		expect(block).not.toContain("inputs.");
		expect(block).not.toContain("secrets.");
		expect(hostedSource).not.toContain("secrets.");
	});

	test("never interpolates an expression into a shell script", () => {
		expect(steps().length).toBeGreaterThan(0);
		for (const step of steps()) {
			if (step.run !== undefined) expect(step.run).not.toContain(EXPR_OPEN);
		}
	});

	test("labels the image as the iforge.dev build, not for self-hosting", () => {
		const build = buildStep();
		expect(build?.with?.file).toBe("apps/web/Dockerfile");
		expect(build?.with?.platforms).toBe("linux/amd64");
		expect(build?.with?.push).toBe(true);
		expect(build?.with?.provenance).toBe(false);
		const labels = String(build?.with?.labels ?? "");
		expect(labels).toContain("org.opencontainers.image.title=iforge Web (hosted)");
		expect(labels).toMatch(/org\.opencontainers\.image\.description=.*not for self-hosting/);
		expect(build?.with?.["cache-from"]).toContain("scope=iforge-web-hosted-image");
		expect(build?.with?.["cache-to"]).toContain("scope=iforge-web-hosted-image");
	});

	test("labels the image with config/deploy.web.yml's Kamal service, which kamal setup requires", () => {
		const service = readFileSync(resolve(repoRoot, "config/deploy.web.yml"), "utf8").match(
			/^service:\s*(\S+)\s*$/m,
		)?.[1];
		expect(service).toBe("iforge-web");
		const labels = String(buildStep()?.with?.labels ?? "")
			.split("\n")
			.map((l) => l.trim());
		expect(labels).toContain(`service=${service}`);
	});

	test("refuses a dispatch whose build values are missing or unsafe, before anything is built", () => {
		const all = steps();
		const validateIndex = all.findIndex((step) => step.name === VALIDATE_STEP_NAME);
		const buildIndex = all.findIndex((step) => step.name === BUILD_STEP_NAME);
		expect(validateIndex).toBeGreaterThanOrEqual(0);
		const validate = all[validateIndex];
		expect(validate?.if).toBeUndefined();
		expect(validateIndex).toBeLessThan(buildIndex);
		for (const name of PUBLIC_BUILD_VALUES) {
			expect(validate?.env?.[name]).toBe(expr(`vars.${name}`));
		}

		const run = validate?.run ?? "";
		const valid: Record<string, string> = {
			VITE_IFORGE_API_URL: "https://cloud-api.example.test",
			VITE_IFORGE_DEPLOY_API_URL: "https://deploy-api.example.test",
			VITE_CLERK_PUBLISHABLE_KEY: "pk_live_fixture",
			VITE_STRIPE_PUBLISHABLE_KEY: "pk_live_stripe_fixture",
			VITE_IFORGE_RUNTIME_HOST_SUFFIXES: ".runtime.example.test",
		};
		const validate_with = (overrides: Record<string, string>) => {
			const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...valid, ...overrides };
			return spawnSync("bash", ["-c", run], { env, encoding: "utf8" });
		};

		expect(validate_with({}).status).toBe(0);
		for (const name of REQUIRED_BUILD_VALUES) {
			const result = validate_with({ [name]: "" });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(name);
		}
		for (const name of ["VITE_IFORGE_API_URL", "VITE_IFORGE_DEPLOY_API_URL"]) {
			const result = validate_with({ [name]: "http://insecure.example.test" });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(name);
			expect(result.stderr).not.toContain("insecure.example.test");
		}
		const suffix = validate_with({
			VITE_IFORGE_RUNTIME_HOST_SUFFIXES: "https://runtime.example.test",
		});
		expect(suffix.status).toBe(1);
		expect(suffix.stderr).toContain("VITE_IFORGE_RUNTIME_HOST_SUFFIXES");
		const dsn = validate_with({ VITE_SENTRY_DSN: "http://key@sentry.example.test/1" });
		expect(dsn.status).toBe(1);
		expect(dsn.stderr).toContain("VITE_SENTRY_DSN");
		expect(validate_with({ VITE_SENTRY_DSN: "https://key@sentry.example.test/1" }).status).toBe(0);
	});

	test("prints the image it pushed without interpolating it into the script", () => {
		const summary = steps().find((step) => step.name === "Print image summary");
		expect(summary?.env).toBeDefined();
		const refValue = Object.values(summary?.env ?? {}).find((value) =>
			String(value).includes("env.WEB_HOSTED_IMAGE_NAME"),
		);
		expect(String(refValue)).toContain("steps.rev.outputs.sha");
		const refName = Object.keys(summary?.env ?? {}).find((key) => summary?.env?.[key] === refValue);
		expect(summary?.run).toContain(`\${${refName}}`);
		expect(summary?.run).not.toContain(EXPR_OPEN);
	});

	test("the Dockerfile declares every build value the workflow passes, and nothing secret", () => {
		const stage = builderStage();
		expect(stage.length).toBeGreaterThan(0);
		const names = Object.keys(parseBuildArgs(buildStep()?.with?.["build-args"]));
		expect(names.length).toBeGreaterThan(0);
		for (const name of names) {
			expect(stage).toMatch(new RegExp(`^ARG ${name}(=.*)?$`, "m"));
			expect(stage).toContain(`${name}="\${${name}}"`);
		}
		expect(stage).toContain("NITRO_PRESET=bun");
		const argNames = [...stage.matchAll(/^ARG ([A-Z0-9_]+)/gm)].map((match) => match[1] ?? "");
		for (const name of argNames) {
			expect(name).not.toMatch(/SECRET|PASSWORD|AUTH_TOKEN|PRIVATE/);
		}
	});

	test("the open-source image stays the open-source build", () => {
		expect(imageRelease.env?.WEB_IMAGE_NAME).toBe("ghcr.io/ironforge-ai/iforge-web");
		const webBuild = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Build and push web image",
		);
		expect(parseBuildArgs(webBuild?.with?.["build-args"])).toHaveProperty("VITE_IFORGE_HOSTED", "");
		expect(String(webBuild?.with?.["build-args"])).toContain("\nVITE_IFORGE_HOSTED=\n");
		for (const name of Object.keys(BETA_SWITCHES)) {
			expect(imageReleaseSource).not.toContain(name);
		}
	});
});
