import chalk from "chalk";
import { publicNameFor } from "../lib/brand-env";
import { emit, wantsJson } from "../lib/command-output";
import {
	CONFIG_KEYS,
	type ConfigKey,
	type ConfigValue,
	getClawdiDir,
	getConfig,
	getEffectiveConfig,
	getStoredConfig,
	setConfigKey,
	unsetConfigKey,
} from "../lib/config";
import { detectRuntimeMode, getRuntimePaths } from "../runtime/paths";

function isKnownKey(k: string): k is ConfigKey {
	return (CONFIG_KEYS as readonly string[]).includes(k);
}

/**
 * The name to SHOW the user for an internal register name we READ.
 *
 * The read site does not move — `process.env.CLAWDI_API_URL` is still what decides the override
 * (D-01: no upstream-aligned read site moves). Only the label changes, to the public spelling the
 * user actually typed, derived from the alias map so a contract change cannot leave it behind.
 */
function envLabel(internalName: string): string {
	return publicNameFor(internalName) ?? internalName;
}

function unknownKey(k: string) {
	console.error(chalk.red(`Unknown config key: ${k}`));
	console.error(chalk.gray(`  Known keys: ${CONFIG_KEYS.join(", ")}`));
}

export function formatConfigValue(value: ConfigValue): string {
	return Array.isArray(value) ? value.join(",") : String(value);
}

/** Effective config with env sources shown under their public (`IFORGE_*`) names. */
function publicEffectiveConfig() {
	const effective = getEffectiveConfig();
	return Object.fromEntries(
		Object.entries(effective).map(([key, entry]) => [
			key,
			{ ...entry, source: envLabel(entry.source) },
		]),
	) as typeof effective;
}

export function configList(opts: { json?: boolean } = {}) {
	const effective = publicEffectiveConfig();
	if (opts.json) {
		emit({ schemaVersion: "iforge.config.v1", values: effective });
		return;
	}

	for (const key of CONFIG_KEYS) {
		const entry = effective[key];
		console.log(
			`  ${chalk.cyan(key)} = ${formatConfigValue(entry.value)} ${chalk.gray(`(${entry.source})`)}`,
		);
	}
}

export function configGet(key: string) {
	if (!isKnownKey(key)) {
		unknownKey(key);
		process.exit(1);
	}
	console.log(formatConfigValue(getEffectiveConfig()[key].value));
}

export function configSet(key: string, value: string) {
	if (!isKnownKey(key)) {
		unknownKey(key);
		process.exit(1);
	}
	setConfigKey(key, value);
	console.log(chalk.green(`✓ Set ${key}`));
}

export function configUnset(key: string) {
	if (!isKnownKey(key)) {
		unknownKey(key);
		process.exit(1);
	}
	unsetConfigKey(key);
	console.log(chalk.green(`✓ Unset ${key}`));
}

function apiUrlSource(): string {
	if (process.env.CLAWDI_API_URL) return envLabel("CLAWDI_API_URL");
	if (getStoredConfig().apiUrl) return "config.json";
	return "default";
}

function deployApiUrlSource(): string {
	if (process.env.CLAWDI_DEPLOY_API_URL) return envLabel("CLAWDI_DEPLOY_API_URL");
	if (getStoredConfig().deployApiUrl) return "config.json";
	return "default";
}

export function configPaths(opts: { json?: boolean } = {}) {
	const mode = detectRuntimeMode();
	const paths = getRuntimePaths({ mode });
	const hostedPaths = getRuntimePaths({ mode: "hosted" });
	const payload = {
		schemaVersion: "iforge.configPaths.v1",
		runtimeMode: mode,
		apiUrl: getConfig().apiUrl,
		apiUrlSource: apiUrlSource(),
		deployApiUrl: getConfig().deployApiUrl,
		deployApiUrlSource: deployApiUrlSource(),
		local: {
			iforgeHome: getClawdiDir(),
			config: paths.localConfig,
			auth: paths.localAuth,
			pendingAuth: paths.localPendingAuth,
			environments: paths.localEnvironments,
			serveState: paths.serveState,
		},
		hosted: {
			hostPolicy: hostedPaths.hostPolicy,
			serviceStateRoot: hostedPaths.serviceStateRoot,
			managedCliBin: hostedPaths.cliManagedBin,
			cliNpmPrefix: hostedPaths.cliNpmPrefix,
			cliBootstrapStatus: hostedPaths.cliBootstrapStatus,
			runRoot: hostedPaths.runRoot,
			persistentHome: hostedPaths.userHome,
			workspaceRoot: hostedPaths.workspaceRoot,
		},
	};

	if (wantsJson(opts)) {
		emit(payload);
		return;
	}

	console.log(chalk.bold("iforge config paths"));
	console.log();
	console.log(chalk.bold("  Local"));
	console.log(chalk.gray(`    iforgeHome: ${payload.local.iforgeHome}`));
	console.log(chalk.gray(`    config:     ${payload.local.config}`));
	console.log(chalk.gray(`    auth:       ${payload.local.auth}`));
	console.log(chalk.gray(`    envs:       ${payload.local.environments}`));
	console.log();
	console.log(chalk.bold("  Hosted"));
	console.log(chalk.gray(`    policy:     ${payload.hosted.hostPolicy}`));
	console.log(chalk.gray(`    state:      ${payload.hosted.serviceStateRoot}`));
	console.log(chalk.gray(`    run:        ${payload.hosted.runRoot}`));
	console.log(chalk.gray(`    home:       ${payload.hosted.persistentHome}`));
	console.log();
	console.log(chalk.gray(`  API URL: ${payload.apiUrl} (${payload.apiUrlSource})`));
	console.log(
		chalk.gray(`  Deploy API URL: ${payload.deployApiUrl} (${payload.deployApiUrlSource})`),
	);
}
