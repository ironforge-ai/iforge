import { type ExecFileOptions, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
	OPENCLAW_SDK_EXPORT_PATHS,
	resolveOpenClawSdkExport,
} from "../lib/codex-oauth-native-store";
import { installedOpenClawCommandPath } from "../runtime/hosted-openclaw-context";
import { resolveRuntimeUserCommand } from "../runtime/runtime-user-command";
import { readerRequest, readerRequestForCliArgs } from "./openclaw-reader/client";
import { openClawTransport } from "./openclaw-reader/transport";

const execFileAsync = promisify(execFile);
let commandTail: Promise<void> = Promise.resolve();

export function inheritedOpenClawEnvironment(): Readonly<Record<string, string | undefined>> {
	return {
		OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
		OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
	};
}

/** The OpenClaw executable cannot be located (not the same as a command that ran and failed). */
export class OpenClawCliUnavailableError extends Error {
	constructor() {
		super("installed OpenClaw CLI is unavailable");
		this.name = "OpenClawCliUnavailableError";
	}
}

export class OpenClawSdkExitError extends Error {
	constructor(
		readonly code: number | null,
		readonly signal: NodeJS.Signals | null,
	) {
		super("OpenClaw transcript SDK subprocess failed");
	}
}

type OpenClawCallOptions = Pick<ExecFileOptions, "timeout" | "maxBuffer" | "signal">;

/**
 * Run an `openclaw` command. With `IFORGE_OPENCLAW_READER_DIR` set (a Hosted sync sidecar), the
 * guarded calls go through the keyless reader and nothing is spawned here; without it the command
 * runs directly, exactly as on a non-hosted install. A set-but-unusable reader never falls back to
 * a direct read.
 */
export function runOpenClawCommand(args: string[], options: OpenClawCallOptions): Promise<string> {
	let transport: ReturnType<typeof openClawTransport>;
	try {
		transport = openClawTransport();
	} catch (error) {
		return Promise.reject(error);
	}
	if (transport.mode === "reader") {
		const dir = transport.dir;
		return enqueueOpenClawCommand(async () => {
			options.signal?.throwIfAborted();
			const output = await readerRequest(dir, readerRequestForCliArgs(args), {
				timeoutMs: options.timeout,
				maxBuffer: options.maxBuffer ?? 1024 * 1024,
				signal: options.signal,
			});
			return output.toString("utf8");
		});
	}
	return runOpenClawSubprocess(args, options);
}

export function resolveOpenClawCommandPath(home = process.env.HOME ?? homedir()): string {
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim();
	const executable =
		runtimeUser && runtimeUser !== "root" ? installedOpenClawCommandPath(home) : "openclaw";
	if (!executable) throw new OpenClawCliUnavailableError();
	return executable;
}

/**
 * The part of both SDK helpers that loads the transcript SDK: import it, find its read function (exit 2
 * when this OpenClaw has none) and capture the runtime config the way OpenClaw's own CLI does.
 */
const OPENCLAW_SDK_LOAD = `
	import { createRequire } from 'node:module';
	import { pathToFileURL } from 'node:url';
	const sdk = await import(pathToFileURL(process.argv[1]).href);
	const read = sdk.readVisibleSessionTranscriptMessageEntries;
	if (typeof read !== 'function') process.exit(2);
	let runtimeConfigPath;
	try {
		runtimeConfigPath = createRequire(pathToFileURL(process.argv[1])).resolve('openclaw/plugin-sdk/runtime-config-snapshot');
	} catch (error) {
		if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && error.code !== 'MODULE_NOT_FOUND') throw error;
	}
	if (runtimeConfigPath) {
		const { captureRuntimeConfigAsyncReader } = await import(pathToFileURL(runtimeConfigPath).href);
		if (typeof captureRuntimeConfigAsyncReader === 'function') await captureRuntimeConfigAsyncReader()();
	}
`;

/**
 * The SDK helper's source: it reads a transcript through OpenClaw's own SDK and writes the JSON
 * array to descriptor 3. Shared by the daemon's direct executor and the reader service.
 */
const OPENCLAW_SDK_SOURCE = `
	import { writeFileSync } from 'node:fs';${OPENCLAW_SDK_LOAD}
	const entries = await read(JSON.parse(process.argv[2]));
	writeFileSync(3, JSON.stringify(entries));
`;

/**
 * The reader's long-lived variant of the helper: it loads the SDK once, then answers one request per
 * stdin line, `{"id": <n>, "params": {agentId, sessionId, sessionKey}}`. The answer goes to descriptor 3
 * only (stdout and stderr are not read, so whatever the SDK prints there cannot be taken for an answer):
 * one header line `{"id": <n>, "bytes": <length>, "rss": <resident bytes>}` and then exactly `bytes` bytes
 * of the JSON array, the same bytes the one-shot helper writes. A read that throws ends the process
 * (exit 1), as the one-shot helper did, so a failure never leaves a process in an unknown state. It exits
 * as soon as stdin closes, even in the middle of a read, so it never outlives the reader.
 */
const OPENCLAW_SDK_WORKER_SOURCE = `
	import { writeFileSync } from 'node:fs';
	import { createInterface } from 'node:readline';${OPENCLAW_SDK_LOAD}
	process.stdin.on('close', () => process.exit(0));
	for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
		if (!line) continue;
		const request = JSON.parse(line);
		const text = JSON.stringify(await read(request.params));
		writeFileSync(3, JSON.stringify({ id: request.id, bytes: Buffer.byteLength(text), rss: process.memoryUsage().rss }) + '\\n');
		writeFileSync(3, text);
	}
`;

export interface OpenClawChildInvocation {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	cwd: string | undefined;
}

/** The exact child the daemon spawns for `openclaw <args>`. */
export function openClawCliInvocation(args: string[]): OpenClawChildInvocation {
	const home = process.env.HOME ?? homedir();
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim();
	const child = resolveRuntimeUserCommand(resolveOpenClawCommandPath(home), args, home, {
		environmentOverrides: inheritedOpenClawEnvironment(),
	});
	return {
		command: child.command,
		args: child.args,
		env: child.env,
		cwd: runtimeUser && runtimeUser !== "root" ? home : undefined,
	};
}

/** The SDK helper's `node` child: `source` is the helper's code, `extra` its arguments after the SDK path. */
function openClawSdkChild(
	sdkPath: string,
	source: string,
	extra: string[] = [],
): OpenClawChildInvocation {
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim();
	const home = process.env.HOME ?? homedir();
	const child = resolveRuntimeUserCommand(
		"node",
		["--max-old-space-size=256", "--input-type=module", "-e", source, sdkPath, ...extra],
		home,
		{ environmentOverrides: inheritedOpenClawEnvironment() },
	);
	return {
		command: child.command,
		args: child.args,
		env: child.env,
		cwd: runtimeUser && runtimeUser !== "root" ? home : undefined,
	};
}

/** The long-lived SDK helper (see OPENCLAW_SDK_WORKER_SOURCE) for the reader, or null with no SDK export. */
export function openClawSdkWorkerInvocation(): OpenClawChildInvocation | null {
	const sdkPath = resolveOpenClawSdkExport(
		process.env.HOME ?? homedir(),
		[openClawCommandOnPath()],
		OPENCLAW_SDK_EXPORT_PATHS.sessionTranscript,
	);
	return sdkPath ? openClawSdkChild(sdkPath, OPENCLAW_SDK_WORKER_SOURCE) : null;
}

/**
 * The `openclaw` executable the process would run, found on PATH. In the runtime image the package
 * lives outside HOME (`/app`, with `openclaw` on PATH pointing into it), so the HOME-relative
 * install locations alone never find the SDK.
 */
export function openClawCommandOnPath(): string | null {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "openclaw");
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

// Config and plugin errors can echo credentials. Only OpenClaw's fixed diagnostic prefixes pass.
const SAFE_OPENCLAW_DIAGNOSTIC = /^(OpenClaw config (?:is invalid|could not be read))/;

/**
 * OpenClaw's own fixed diagnostic from captured command output, or undefined. OpenClaw prints
 * `--json` errors on STDOUT as a JSON object, so both the plain lines and `error.message` of a
 * JSON line are checked. Nothing else from the output ever passes.
 */
export function safeOpenClawErrorText(output: string): string | undefined {
	for (const line of output.split(/\r?\n/)) {
		const text = line.trim();
		const direct = SAFE_OPENCLAW_DIAGNOSTIC.exec(text)?.[1];
		if (direct) return direct;
		if (!text.startsWith("{")) continue;
		try {
			const parsed: unknown = JSON.parse(text);
			const error = parsed && typeof parsed === "object" ? Reflect.get(parsed, "error") : undefined;
			const message =
				error && typeof error === "object" ? Reflect.get(error, "message") : undefined;
			const matched =
				typeof message === "string" ? SAFE_OPENCLAW_DIAGNOSTIC.exec(message)?.[1] : undefined;
			if (matched) return matched;
		} catch {
			// Not a JSON error body.
		}
	}
	return undefined;
}

export function runOpenClawSdkCommand(
	sdkPath: string,
	params: { agentId: string; sessionId: string; sessionKey: string },
	options: OpenClawCallOptions,
): Promise<string> {
	let transport: ReturnType<typeof openClawTransport>;
	try {
		transport = openClawTransport();
	} catch (error) {
		return Promise.reject(error);
	}
	if (transport.mode === "reader") {
		// The reader locates the SDK in its own image; the daemon names no path.
		const dir = transport.dir;
		return enqueueOpenClawCommand(async () => {
			options.signal?.throwIfAborted();
			const output = await readerRequest(
				dir,
				{ op: "transcript", ...params },
				{
					timeoutMs: options.timeout,
					maxBuffer: options.maxBuffer ?? 1024 * 1024,
					signal: options.signal,
				},
			);
			return output.toString("utf8");
		});
	}
	// This API returns a whole array. Keep its allocation outside the daemon heap.
	return enqueueOpenClawCommand(
		() =>
			new Promise<string>((resolve, reject) => {
				options.signal?.throwIfAborted();
				const child = openClawSdkChild(sdkPath, OPENCLAW_SDK_SOURCE, [JSON.stringify(params)]);
				const running = spawn(child.command, child.args, {
					stdio: ["ignore", "ignore", "ignore", "pipe"],
					env: child.env,
					cwd: child.cwd,
				});
				const result = running.stdio[3];
				const chunks: Buffer[] = [];
				let bytes = 0;
				let failure: Error | undefined;
				const fail = (error: Error) => {
					failure ??= error;
					running.kill("SIGKILL");
				};
				const abort = () => running.kill("SIGKILL");
				const timer = options.timeout
					? setTimeout(() => fail(new Error("OpenClaw transcript SDK timed out")), options.timeout)
					: undefined;
				options.signal?.addEventListener("abort", abort, { once: true });
				if (options.signal?.aborted) abort();
				if (result instanceof Readable) {
					result.on("data", (chunk: Buffer) => {
						if (failure) return;
						bytes += chunk.length;
						if (bytes > (options.maxBuffer ?? 1024 * 1024)) {
							fail(new Error("OpenClaw transcript SDK result exceeds buffer limit"));
							return;
						}
						chunks.push(chunk);
					});
					result.on("error", fail);
				} else fail(new Error("OpenClaw transcript SDK result pipe unavailable"));
				running.on("error", fail);
				running.once("close", (code, signal) => {
					if (timer) clearTimeout(timer);
					options.signal?.removeEventListener("abort", abort);
					try {
						options.signal?.throwIfAborted();
						if (failure) throw failure;
						if (code !== 0) throw new OpenClawSdkExitError(code, signal);
						resolve(Buffer.concat(chunks).toString("utf8"));
					} catch (error) {
						reject(error);
					}
				});
			}),
	);
}

function runOpenClawSubprocess(args: string[], options: OpenClawCallOptions): Promise<string> {
	// Session reads and async Skill discovery share a subprocess slot, not the event loop.
	return enqueueOpenClawCommand(async () => {
		options.signal?.throwIfAborted();
		const { signal, ...limits } = options;
		const child = openClawCliInvocation(args);
		const running = execFileAsync(child.command, child.args, {
			...limits,
			killSignal: "SIGKILL",
			encoding: "utf8",
			env: child.env,
			cwd: child.cwd,
		});
		const closed = new Promise<void>((resolve) => running.child.once("close", () => resolve()));
		const abort = () => {
			running.child.kill("SIGKILL");
		};
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		try {
			const { stdout } = await running;
			signal?.throwIfAborted();
			return stdout;
		} finally {
			signal?.removeEventListener("abort", abort);
			await closed;
		}
	});
}

function enqueueOpenClawCommand(read: () => Promise<string>): Promise<string> {
	const command = commandTail.then(read);
	commandTail = command.then(
		() => {},
		() => {},
	);
	return command;
}
