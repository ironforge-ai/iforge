import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
	steps?: WorkflowStep[];
}

interface WorkflowDocument {
	concurrency?: Record<string, unknown>;
	jobs: Record<string, WorkflowJob>;
	on?: {
		pull_request?: { paths?: string[] };
		push?: { branches?: string[]; paths?: string[] };
		workflow_run?: { branches?: string[]; types?: string[]; workflows?: string[] };
		workflow_dispatch?: {
			inputs?: Record<string, { description?: string }>;
		};
	};
}

const backendCiSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/backend-ci.yml"),
	"utf8",
);
const backendCi = parse(backendCiSource) as WorkflowDocument;
const imageReleaseSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/iforge-image-release.yml"),
	"utf8",
);
const imageRelease = parse(imageReleaseSource) as WorkflowDocument;
const backendDockerfile = readFileSync(
	resolve(import.meta.dir, "../../../backend/Dockerfile"),
	"utf8",
);
const backendMainSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/app/main.py"),
	"utf8",
);
const channelWorkerSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/app/workers/channels.py"),
	"utf8",
);
const deployConfigSource = readFileSync(
	resolve(import.meta.dir, "../../../config/deploy.yml"),
	"utf8",
);
const rootDockerignore = readFileSync(resolve(import.meta.dir, "../../../.dockerignore"), "utf8");
const releaseRunbook = readFileSync(
	resolve(import.meta.dir, "../../../docs/runbooks/release.md"),
	"utf8",
);

const REQUIRED_DEPLOY_SECRETS = [
	"KAMAL_SECRETS",
	"SSH_PRIVATE_KEY",
	"SSH_KNOWN_HOSTS",
	"DEPLOY_HOST",
	"CLOUDFLARE_ORIGIN_CERT",
	"CLOUDFLARE_ORIGIN_KEY",
	"CHANNEL_WHATSAPP_BAILEYS_SIDECAR_TOKEN",
	"TS_OAUTH_CLIENT_ID",
	"TS_OAUTH_SECRET",
] as const;
const PREFLIGHT_STEP = "Require deploy secrets";
const TAILNET_STEP = "Join the tailnet";

const deploySteps = (): WorkflowStep[] => imageRelease.jobs["deploy-vps"]?.steps ?? [];
const secretExpr = (name: string): string => `\${{ secrets.${name} }}`;

describe("backend image release workflow contract", () => {
	test("coalesces main Backend CI only inside its image-input path gate", () => {
		expect(backendCi.on?.push?.branches).toEqual(["main"]);
		expect(backendCi.on?.push?.paths).toEqual(
			expect.arrayContaining([
				"backend/**",
				"packages/whatsapp-baileys-sidecar/**",
				"config/deploy.yml",
				".dockerignore",
				"packages/shared/src/api/api.generated.ts",
				"package.json",
				"bun.lock",
				"scripts/whatsapp-sidecar-deployment-revision.ts",
				".github/workflows/backend-ci.yml",
				".github/workflows/iforge-image-release.yml",
			]),
		);
		expect(backendCi.on?.push?.paths).not.toContain("**");
		expect(backendCi.on?.push?.paths).not.toContain("apps/web/src/**");
		expect(backendCi.concurrency?.["cancel-in-progress"]).toBe(true);
	});

	test("a dashboard config edit never starts a cloud-api release", () => {
		// A push-path change starts Backend CI on main, and its success starts the image release
		// workflow, whose deploy job deploys cloud-api. The dashboard config renders on pull
		// requests only.
		expect(backendCi.on?.pull_request?.paths).toContain("config/deploy.web.yml");
		expect(backendCi.on?.push?.paths).not.toContain("config/deploy.web.yml");
		expect(backendCiSource).toContain("COPY config/deploy.web.yml config/deploy.web.yml");
		expect(backendCiSource).toContain(
			"scripts/test-kamal-proxy-bind-render.sh config/deploy.web.yml",
		);
	});

	test("builds a started release from its exact successful Backend CI head SHA", () => {
		expect(imageRelease.on?.workflow_run).toEqual({
			workflows: ["Backend CI"],
			types: ["completed"],
			branches: ["main"],
		});
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.conclusion == 'success'",
		);
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.head_branch == 'main'",
		);

		const resolveSourceRef = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Resolve source ref",
		);
		// Refs reach the shell through env; the run script interpolates no expression.
		expect(resolveSourceRef?.env?.WORKFLOW_RUN_HEAD_SHA).toBe(
			`\${{ github.event.workflow_run.head_sha }}`,
		);
		expect(resolveSourceRef?.env?.INPUT_REF).toBe(`\${{ inputs.ref }}`);
		expect(resolveSourceRef?.run).toBeString();
		expect(resolveSourceRef?.run).not.toContain("${{");
		expect(resolveSourceRef?.run).toContain(`ref="\${WORKFLOW_RUN_HEAD_SHA}"`);
		expect(resolveSourceRef?.run).toContain(`ref="\${INPUT_REF}"`);
		const buildCheckout = imageRelease.jobs.build?.steps?.find(
			(step) => step.uses === "actions/checkout@v7",
		);
		expect(buildCheckout?.with?.ref).toBe(`\${{ steps.source-ref.outputs.ref }}`);
		expect(imageRelease.jobs.build?.steps?.find((step) => step.id === "rev")?.run).toContain(
			"git rev-parse HEAD",
		);
		expect(imageReleaseSource).not.toContain("git diff-tree");
		expect(imageReleaseSource).not.toContain("git ls-tree -r --full-tree");
		expect(imageReleaseSource).not.toContain("runtime-changes");
		expect(imageReleaseSource).not.toContain("build_required");
		const sidecarRevision = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Resolve WhatsApp sidecar deployment revision",
		);
		expect(sidecarRevision?.run).toContain(
			"bun run scripts/whatsapp-sidecar-deployment-revision.ts",
		);
		const revisionStepIndex = imageRelease.jobs.build?.steps?.indexOf(sidecarRevision ?? {});
		const setupBunIndex = imageRelease.jobs.build?.steps?.findIndex(
			(step) => step.uses === "oven-sh/setup-bun@v2",
		);
		expect(setupBunIndex).toBeGreaterThanOrEqual(0);
		expect(revisionStepIndex).toBeGreaterThan(setupBunIndex ?? -1);

		const backendBuild = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Build and push backend image",
		);
		expect(backendBuild?.if).toBeUndefined();
		expect(imageReleaseSource).toContain(
			`tags: \${{ env.BACKEND_IMAGE_NAME }}:\${{ steps.rev.outputs.sha }}`,
		);

		const deployCheckout = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.uses === "actions/checkout@v7",
		);
		expect(deployCheckout?.with?.ref).toBe(`\${{ needs.build.outputs.image_tag }}`);
		expect(imageReleaseSource).toContain(
			`kamal deploy -P --version "\${{ needs.build.outputs.image_tag }}"`,
		);
		expect(releaseRunbook).toContain("commit-addressed OCI image tag");
		expect(releaseRunbook).toContain("tags remain mutable");
		expect(releaseRunbook).not.toContain("immutable OCI image tag");
	});

	test("keeps the Kamal secrets directory out of every image build context", () => {
		// The deploy job writes .kamal/secrets into the checkout, and every image builds
		// from the repository root, so the root .dockerignore must exclude it.
		const patterns = rootDockerignore.split("\n").map((line) => line.trim());
		expect(patterns).toContain(".kamal");
		expect(patterns).toContain(".kamal/");
	});

	test("admits privileged workflow_run releases only from same-repository pushes", () => {
		expect(imageRelease.jobs.build?.if).toContain("github.event.workflow_run.event == 'push'");
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.head_repository.full_name == github.repository",
		);
		expect(releaseRunbook).toMatch(
			/a `workflow_run` workflow can access secrets and write\s+tokens/,
		);
		expect(releaseRunbook).toContain("events-that-trigger-workflows.md#workflow_run");
	});

	test("uses one official non-canceling bounded production queue", () => {
		expect(imageRelease.on).toHaveProperty("workflow_dispatch");
		expect(imageRelease.jobs.build?.if).toContain("github.event_name == 'workflow_dispatch'");
		expect(imageRelease.concurrency).toEqual({
			group: "iforge-image-release-production",
			"cancel-in-progress": false,
			queue: "max",
		});
		expect(Object.keys(imageRelease.concurrency ?? {}).sort()).toEqual([
			"cancel-in-progress",
			"group",
			"queue",
		]);
		for (const job of Object.values(imageRelease.jobs)) {
			expect(job.concurrency).toBeUndefined();
		}
		expect(imageRelease.jobs["deploy-vps"]?.needs).toBe("build");
		expect(imageRelease.jobs["deploy-vps"]?.environment).toBe("production");
		expect(releaseRunbook).toContain("`production` GitHub environment");
		expect(imageRelease.jobs["deploy-vps"]?.if).toBeUndefined();
		expect(imageRelease.on?.workflow_dispatch?.inputs?.ref?.description).toContain(
			"Do not use an older ref while an automatic release is running or pending.",
		);
		expect(releaseRunbook).toMatch(/up to 100 pending runs/);
		expect(releaseRunbook).toMatch(/time each\s+run starts waiting/);
		expect(releaseRunbook).toMatch(/workflow dispatch order is not guaranteed/);
		expect(releaseRunbook).toMatch(
			/Do not dispatch an older ref while an automatic release is running or\s+pending\./,
		);
		expect(releaseRunbook).not.toContain("FIFO");
	});

	test("pins the audited Kamal release and keeps the remote deploy lock fail-fast", () => {
		const sidecarKamalContract = backendCi.jobs.sidecar?.steps?.find(
			(step) => step.name === "Kamal 2.12 render contract",
		);
		expect(sidecarKamalContract?.run).toContain('docker build --tag "$contract_image" --file - .');
		expect(sidecarKamalContract?.run).toContain("COPY config/deploy.yml config/deploy.yml");
		expect(sidecarKamalContract?.run).toContain(
			"FROM ruby:3.4.10-bookworm@sha256:8ff02c55f0467a3d03bc6c41b7500f9f0b30086a1861c601cd4e9dc5b8536a66",
		);
		expect(backendCiSource).not.toContain("ruby/setup-ruby");
		// The contract image holds only what it COPYs, so every repository file the render and
		// deploy checks open must be copied in; a missing one fails the job before any assertion.
		const renderCheckSource = readFileSync(
			resolve(import.meta.dir, "../../../scripts/test-kamal-whatsapp-sidecar-render.sh"),
			"utf8",
		);
		const renderCheckReads = [
			...renderCheckSource.matchAll(/\$?\{repo_root\}\/([A-Za-z0-9._/-]+)/g),
		].map((match) => match[1]);
		expect(renderCheckReads).toContain("packages/whatsapp-baileys-sidecar/src/healthcheck.ts");
		for (const path of new Set(renderCheckReads)) {
			expect(sidecarKamalContract?.run).toContain(`COPY ${path} ${path}`);
		}

		const kamalDeploy = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.name === "Kamal deploy",
		);
		expect(kamalDeploy?.run).toContain("gem install kamal -v '2.12.0' --no-document");
		expect(kamalDeploy?.run).toContain('test "$(kamal version)" = "2.12.0"');
		expect(kamalDeploy?.run).toContain(
			`kamal deploy -P --version "\${{ needs.build.outputs.image_tag }}"`,
		);
		expect(imageReleaseSource).not.toContain("~> 2.12");
		expect(imageReleaseSource).not.toContain("--lock-wait");
		expect(deployConfigSource).toMatch(/^minimum_version: 2\.12\.0$/m);
	});

	test("normalizes CI certificate references before Kamal reads secrets", () => {
		const writeSecrets = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.name === "Write Kamal secrets",
		);
		expect(writeSecrets?.run).toContain('print "CLOUDFLARE_ORIGIN_CERT=$CLOUDFLARE_ORIGIN_CERT"');
		expect(writeSecrets?.run).toContain('print "CLOUDFLARE_ORIGIN_KEY=$CLOUDFLARE_ORIGIN_KEY"');
	});

	test("wires Docker health to API and channels-worker readiness", () => {
		expect(backendDockerfile).toContain("ca-certificates curl");
		const healthcheck = backendDockerfile.match(
			/HEALTHCHECK --interval=(\d+)s --timeout=(\d+)s --start-period=(\d+)s --retries=(\d+)/,
		);
		expect(healthcheck).not.toBeNull();
		if (!healthcheck) throw new Error("Backend Docker HEALTHCHECK is missing");
		const integer = (value: string | undefined, name: string): number => {
			if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid ${name}`);
			return Number(value);
		};
		const intervalSeconds = integer(healthcheck[1], "health interval");
		const timeoutSeconds = integer(healthcheck[2], "health timeout");
		const startPeriodSeconds = integer(healthcheck[3], "health start period");
		const retries = integer(healthcheck[4], "health retries");
		expect({ intervalSeconds, retries, startPeriodSeconds, timeoutSeconds }).toEqual({
			intervalSeconds: 5,
			retries: 8,
			startPeriodSeconds: 30,
			timeoutSeconds: 5,
		});
		expect(backendDockerfile).toContain(
			'CMD ["curl", "--fail", "--silent", "--show-error", "--max-time", "4", "http://127.0.0.1:8000/health"]',
		);
		expect(deployConfigSource).toMatch(/servers:\n[\s\S]*?channels-worker:\n[\s\S]*?proxy: false/);
		expect(deployConfigSource).toMatch(/healthcheck:\n\s+path: \/health/);
		const deployTimeout = deployConfigSource.match(/^deploy_timeout: (\d+)\b/m);
		expect(deployTimeout).not.toBeNull();
		if (!deployTimeout) throw new Error("Kamal deploy_timeout is missing");
		const deployTimeoutSeconds = integer(deployTimeout[1], "deploy timeout");
		const conservativeUnhealthySeconds =
			startPeriodSeconds +
			timeoutSeconds +
			intervalSeconds +
			retries * timeoutSeconds +
			(retries - 1) * intervalSeconds;
		expect(conservativeUnhealthySeconds).toBe(115);
		expect(conservativeUnhealthySeconds).toBeLessThan(deployTimeoutSeconds);
		expect(releaseRunbook).toMatch(/conservative 115-second unhealthy\s+deadline/);
		expect(backendMainSource).toContain('@app.get("/health"');
		expect(backendMainSource).toContain('await db.execute(text("SELECT 1"))');
		expect(channelWorkerSource).toContain("return self.ready and not self.stopping");
		expect(channelWorkerSource).toMatch(
			/workers = build_channel_workers\(\)\n\s+if health is not None:\n\s+health\.ready = True/,
		);
		expect(releaseRunbook).toContain("every migration must use an");
		expect(releaseRunbook).toContain("expand/contract sequence");
	});
	test("refuses to start, naming every empty deploy secret, before the tailnet join and ssh-agent", () => {
		const steps = deploySteps();
		const preflight = steps[0];
		expect(preflight?.name).toBe(PREFLIGHT_STEP);
		expect(preflight?.if).toBeUndefined();
		expect(Object.keys(preflight?.env ?? {}).sort()).toEqual([...REQUIRED_DEPLOY_SECRETS].sort());
		for (const name of REQUIRED_DEPLOY_SECRETS) {
			expect(preflight?.env?.[name]).toBe(secretExpr(name));
		}
		const run = preflight?.run ?? "";
		expect(run).toBeString();
		expect(run).not.toBe("");
		expect(run).not.toContain("${{");

		const fixtures: Record<string, string> = {};
		REQUIRED_DEPLOY_SECRETS.forEach((name, index) => {
			fixtures[name] = `fixture-secret-${index}`;
		});
		const runWith = (env: Record<string, string>) =>
			spawnSync("bash", ["-c", run], {
				env: { PATH: process.env.PATH ?? "", ...env },
				encoding: "utf8",
			});

		const ok = runWith(fixtures);
		expect(ok.status).toBe(0);
		expect(ok.stderr).not.toContain("fixture-secret");

		const allEmpty = runWith(Object.fromEntries(REQUIRED_DEPLOY_SECRETS.map((name) => [name, ""])));
		expect(allEmpty.status).toBe(1);
		for (const name of REQUIRED_DEPLOY_SECRETS) {
			expect(allEmpty.stderr).toContain(name);
		}

		for (const name of REQUIRED_DEPLOY_SECRETS) {
			const emptied = runWith({ ...fixtures, [name]: "" });
			const omitted = (() => {
				const copy = { ...fixtures };
				delete copy[name];
				return runWith(copy);
			})();
			for (const result of [emptied, omitted]) {
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(name);
				expect(result.stderr).not.toContain("fixture-secret");
				for (const other of REQUIRED_DEPLOY_SECRETS) {
					if (other !== name) expect(result.stderr).not.toContain(other);
				}
			}
		}
	});

	test("joins the tailnet as an ephemeral tag:iforge-ci node, pinned by commit, before any SSH", () => {
		const steps = deploySteps();
		const tailnet = steps.filter((step) => step.uses?.startsWith("tailscale/github-action@"));
		expect(tailnet).toHaveLength(1);
		const join = tailnet[0];
		expect(join?.name).toBe(TAILNET_STEP);
		expect(join?.uses).toMatch(/^tailscale\/github-action@[0-9a-f]{40}$/);
		expect(imageReleaseSource).toMatch(
			/uses: tailscale\/github-action@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
		);
		expect(Object.keys(join?.with ?? {}).sort()).toEqual([
			"oauth-client-id",
			"oauth-secret",
			"ping",
			"tags",
		]);
		expect(join?.with?.["oauth-client-id"]).toBe(secretExpr("TS_OAUTH_CLIENT_ID"));
		expect(join?.with?.["oauth-secret"]).toBe(secretExpr("TS_OAUTH_SECRET"));
		expect(join?.with?.ping).toBe(secretExpr("DEPLOY_HOST"));
		expect(join?.with?.tags).toBe("tag:iforge-ci");

		const index = (match: (step: WorkflowStep) => boolean): number => steps.findIndex(match);
		const order = [
			index((step) => step.name === PREFLIGHT_STEP),
			index((step) => step.uses === "actions/checkout@v7"),
			index((step) => step.name === TAILNET_STEP),
			index((step) => step.uses?.startsWith("webfactory/ssh-agent@") === true),
			index((step) => step.name === "Pin server host keys"),
			index((step) => step.name === "Kamal deploy"),
		];
		expect(order.every((position) => position >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(new Set(order).size).toBe(order.length);

		const buildUsesTailscale = (imageRelease.jobs.build?.steps ?? []).some((step) =>
			step.uses?.startsWith("tailscale/github-action@"),
		);
		expect(buildUsesTailscale).toBe(false);
	});

	test("never interpolates a secret into a run script", () => {
		for (const job of Object.values(imageRelease.jobs)) {
			for (const step of job.steps ?? []) {
				if (step.run === undefined) continue;
				expect(step.run).not.toMatch(/\$\{\{\s*secrets\./);
			}
		}
	});

	test("the release runbook names the tailnet deploy path and its secrets", () => {
		expect(releaseRunbook).toContain("TS_OAUTH_CLIENT_ID");
		expect(releaseRunbook).toContain("TS_OAUTH_SECRET");
		expect(releaseRunbook).toContain("tag:iforge-ci");
		expect(releaseRunbook).toMatch(/tailnet\s+address/);
	});
});
