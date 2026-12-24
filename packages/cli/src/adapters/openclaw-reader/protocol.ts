/**
 * Wire format of the OpenClaw reader exchange.
 *
 * WHY THIS EXISTS. OpenClaw refuses every state-database read (`agents list`, `sessions`, the SDK
 * transcript read, `skills install`) from a process it cannot place in the live gateway's PID
 * namespace. The hosted sync daemon holds the sync key and must stay in its own PID and mount
 * namespaces (joining the gateway's would let a gateway-side process read the key and kill the
 * daemon). A third, KEYLESS container (the "reader") therefore joins the gateway's namespaces,
 * runs exactly four fixed OpenClaw operations and answers through a directory both containers
 * mount. The reader holds no key; the daemon holds the key and never writes it anywhere here.
 *
 * TRUST. The gateway side runs as the same uid and can write the exchange directory. Nothing in it
 * is trusted:
 *
 * - the READER treats every request as hostile input (fixed operation allowlist, strictly
 *   validated arguments, no path arguments, size limits, no symlink following);
 * - the DAEMON treats every response as hostile (parsed defensively, size limited, no symlink
 *   following). A forged response can only mislead what the daemon believes OpenClaw returned; it
 *   can never make the daemon run or read anything. The `sha256` field detects torn writes. It is
 *   not authentication: any secret the reader held would be readable by the gateway side too.
 *
 * LAYOUT, under `IFORGE_OPENCLAW_READER_DIR` (an absolute path inside the runtime-state volume):
 *
 *     req/<id>.json     one request, written by the daemon (tmp file + rename)
 *     res/<id>.out      the operation's stdout bytes, written by the reader (tmp file + rename)
 *     res/<id>.json     the response metadata, written LAST by the reader (tmp file + rename)
 *     stage/<id>/       a skill directory staged by the daemon for `skills_install`
 *
 * `<id>` is 32 lowercase hex characters (16 random bytes) chosen by the daemon. All three
 * subdirectories are real directories owned by the running uid (never symlinks); every file is a
 * regular file owned by that uid, mode 0600.
 *
 * REQUEST `req/<id>.json`, one JSON object, at most {@link READER_LIMITS}.requestBytes bytes,
 * unknown keys refused:
 *
 *     {"v":1,"id":"<id>","op":"agents_list"}
 *     {"v":1,"id":"<id>","op":"sessions_list"}                  // all agents
 *     {"v":1,"id":"<id>","op":"sessions_list","agent":"main"}   // one agent
 *     {"v":1,"id":"<id>","op":"transcript","agentId":"main","sessionId":"...","sessionKey":"..."}
 *     {"v":1,"id":"<id>","op":"skills_install","agent":"main","slug":"my-skill"}
 *
 * Each operation runs exactly the OpenClaw call the daemon makes today:
 *
 *     agents_list    openclaw agents list --json
 *     sessions_list  openclaw sessions --json (--all-agents | --agent <agent>) --limit all
 *     transcript     the SDK transcript read (readVisibleSessionTranscriptMessageEntries), whose
 *                    result is a JSON array. The reader locates the SDK itself.
 *     skills_install openclaw skills install <root>/stage/<id> --agent <agent> --as <slug> --force
 *
 * `agent` and `agentId` match `^[a-z0-9][a-z0-9_-]{0,63}$`. `sessionId` is 1..256 and `sessionKey`
 * 1..512 characters without NUL. `slug` is up to 4 `/`-separated segments of
 * `[A-Za-z0-9][A-Za-z0-9._-]{0,254}`, at most 512 characters (a Skill key plus the shared-owner
 * suffix, which the daemon already validates). The staged directory is always
 * `stage/<id>` for the request's own id: a request carries NO path.
 *
 * RESPONSE `res/<id>.json`, one JSON object, at most {@link READER_LIMITS}.responseMetaBytes bytes:
 *
 *     {"v":1,"id":"<id>","op":"<op>","status":"ok","code":0,"reason":null,"bytes":N,"sha256":"<hex>"}
 *     {"v":1,"id":"<id>","op":"<op>","status":"error","code":1,"reason":"exit","bytes":0,
 *      "sha256":"<sha256 of empty>","detail":"OpenClaw config could not be read"}
 *
 * `reason` is one of {@link READER_FAILURE_REASONS}; `code` is the child's exit code or null;
 * `detail` is optional and only ever one of OpenClaw's own fixed diagnostics (never raw output).
 * On `status: "ok"`, `res/<id>.out` holds exactly `bytes` bytes whose sha256 is `sha256`. On an
 * error there is no `.out`. The daemon deletes both response files after reading them; either side
 * removes anything older than {@link READER_LIMITS}.staleAgeMs.
 *
 * LIMITS (all in {@link READER_LIMITS}; the reader and the daemon read the same constants):
 *
 *     request                    64 KiB
 *     response metadata          4 KiB
 *     response output            16 MiB   (the reader writes each pipe chunk to disk as it arrives and
 *                                          kills the child when the cap is crossed: it never buffers
 *                                          the output, so its memory does not grow with the transcript)
 *     staged skill tree          1,024 entries / 1,024 files / 16 MiB per file / 32 MiB total
 *                                (the same ceilings as the daemon's own skill extraction), depth 16
 *     operation timeout          agents_list 60 s, sessions_list 120 s, transcript 120 s,
 *                                skills_install 120 s (the reader kills the whole process group)
 *     daemon wait                operation timeout + 15 s slack, never less than the caller's
 *                                own deadline (the 15 s workspace deadline is raised on this path)
 *     stale files                10 minutes; at most 256 removals and 512 inspected entries per sweep
 *
 * FAILURE IS NEVER EMPTY SUCCESS. A missing, late, oversized, malformed, mismatched or refused
 * response is an error on the daemon side. The daemon never falls back to reading OpenClaw state
 * itself when the reader path is configured.
 */

import { z } from "zod";

export const READER_ENV_VAR = "IFORGE_OPENCLAW_READER_DIR";
export const READER_PROTOCOL_VERSION = 1;
export const READER_SUBDIRECTORIES = ["req", "res", "stage"] as const;

export const READER_OPERATIONS = [
	"agents_list",
	"sessions_list",
	"transcript",
	"skills_install",
] as const;
export type ReaderOperation = (typeof READER_OPERATIONS)[number];

/** Why a response is an error. A closed set: the daemon never prints reader-supplied free text. */
export const READER_FAILURE_REASONS = [
	"invalid_request",
	"unsupported_op",
	"refused",
	"exit",
	"timeout",
	"output_limit",
	"spawn_failed",
	"internal",
] as const;
export type ReaderFailureReason = (typeof READER_FAILURE_REASONS)[number];

export interface ReaderLimits {
	requestBytes: number;
	responseMetaBytes: number;
	responseBytes: number;
	stageEntries: number;
	stageFiles: number;
	stageFileBytes: number;
	stageTotalBytes: number;
	stageDepth: number;
	stageNameBytes: number;
	/** The reader's own deadline per operation. */
	operationTimeoutMs: Readonly<Record<ReaderOperation, number>>;
	/** Added to the operation deadline for the daemon's wait. */
	clientSlackMs: number;
	/** How often the daemon looks for a response. */
	clientPollIntervalMs: number;
	/** How often the reader looks for a request. */
	pollIntervalMs: number;
	staleAgeMs: number;
	sweepIntervalMs: number;
	sweepMaxRemovals: number;
	sweepMaxInspected: number;
	/** Request files inspected per tick, so a flooded `req/` cannot starve the reader. */
	tickMaxRequests: number;
}

export const READER_LIMITS: ReaderLimits = Object.freeze({
	requestBytes: 64 * 1024,
	responseMetaBytes: 4 * 1024,
	responseBytes: 16 * 1024 * 1024,
	// Mirrors MANAGED_SKILL_TREE_LIMITS (runtime/hosted-bundled-skill.ts): the daemon cannot stage
	// a tree its own extraction would have refused.
	stageEntries: 1_024,
	stageFiles: 1_024,
	stageFileBytes: 16 * 1024 * 1024,
	stageTotalBytes: 32 * 1024 * 1024,
	stageDepth: 16,
	stageNameBytes: 255,
	operationTimeoutMs: Object.freeze({
		agents_list: 60_000,
		sessions_list: 120_000,
		transcript: 120_000,
		skills_install: 120_000,
	}),
	clientSlackMs: 15_000,
	clientPollIntervalMs: 100,
	pollIntervalMs: 200,
	staleAgeMs: 10 * 60_000,
	sweepIntervalMs: 30_000,
	sweepMaxRemovals: 256,
	sweepMaxInspected: 512,
	tickMaxRequests: 64,
});

export const READER_REQUEST_ID = /^[0-9a-f]{32}$/;
export const READER_AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SLUG_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const noNul = (value: string): boolean => !value.includes("\u0000");
const id = z.string().regex(READER_REQUEST_ID);
const agent = z.string().regex(READER_AGENT_ID);
const slug = z
	.string()
	.min(1)
	.max(512)
	.refine((value) => {
		const segments = value.split("/");
		return segments.length <= 4 && segments.every((segment) => SLUG_SEGMENT.test(segment));
	});
const base = { v: z.literal(READER_PROTOCOL_VERSION), id };

const requestSchema = z.discriminatedUnion("op", [
	z.strictObject({ ...base, op: z.literal("agents_list") }),
	z.strictObject({ ...base, op: z.literal("sessions_list"), agent: agent.optional() }),
	z.strictObject({
		...base,
		op: z.literal("transcript"),
		agentId: agent,
		sessionId: z.string().min(1).max(256).refine(noNul),
		sessionKey: z.string().min(1).max(512).refine(noNul),
	}),
	z.strictObject({ ...base, op: z.literal("skills_install"), agent, slug }),
]);

export type ReaderRequest =
	| { op: "agents_list" }
	| { op: "sessions_list"; agent?: string }
	| { op: "transcript"; agentId: string; sessionId: string; sessionKey: string }
	| { op: "skills_install"; agent: string; slug: string };

export class ReaderProtocolError extends Error {
	constructor(
		readonly reason: ReaderFailureReason,
		message: string,
	) {
		super(message);
		this.name = "ReaderProtocolError";
	}
}

export function encodeReaderRequest(id: string, request: ReaderRequest): string {
	return JSON.stringify({ v: READER_PROTOCOL_VERSION, id, ...request });
}

/** Parse a request body. `id` is the id taken from the file name; the body must agree. */
export function parseReaderRequest(id: string, text: string): ReaderRequest {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ReaderProtocolError("invalid_request", "request is not JSON");
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const op = Reflect.get(value, "op");
		if (typeof op !== "string" || !(READER_OPERATIONS as readonly string[]).includes(op)) {
			throw new ReaderProtocolError("unsupported_op", "operation is not served by the reader");
		}
	}
	const parsed = requestSchema.safeParse(value);
	if (!parsed.success) throw new ReaderProtocolError("invalid_request", "request is invalid");
	if (parsed.data.id !== id)
		throw new ReaderProtocolError("invalid_request", "request id mismatch");
	const { v: _v, id: _id, ...request } = parsed.data;
	return request;
}

// Only OpenClaw's own fixed diagnostics may travel in `detail`.
const DETAIL = /^OpenClaw config (?:is invalid|could not be read)$/;

const metaSchema = z.strictObject({
	v: z.literal(READER_PROTOCOL_VERSION),
	id,
	op: z.enum(READER_OPERATIONS),
	status: z.enum(["ok", "error"]),
	code: z.number().int().min(0).max(255).nullable(),
	reason: z.enum(READER_FAILURE_REASONS).nullable(),
	bytes: z.number().int().min(0),
	sha256: z.string().regex(SHA256_HEX),
	detail: z.string().regex(DETAIL).optional(),
});

export type ReaderResponseMeta = z.infer<typeof metaSchema>;

export function encodeResponseMeta(meta: ReaderResponseMeta): string {
	return JSON.stringify(meta);
}

/** Parse a response body defensively. Anything unexpected is a {@link ReaderProtocolError}. */
export function parseResponseMeta(
	id: string,
	op: ReaderOperation,
	text: string,
	maxBytes: number,
): ReaderResponseMeta {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ReaderProtocolError("internal", "response is not JSON");
	}
	const parsed = metaSchema.safeParse(value);
	if (!parsed.success) throw new ReaderProtocolError("internal", "response is invalid");
	const meta = parsed.data;
	if (meta.id !== id || meta.op !== op)
		throw new ReaderProtocolError("internal", "response does not answer this request");
	if (meta.status === "ok" && (meta.code !== 0 || meta.reason !== null))
		throw new ReaderProtocolError("internal", "response status is inconsistent");
	if (meta.status === "error" && meta.reason === null)
		throw new ReaderProtocolError("internal", "response error has no reason");
	if (meta.bytes > maxBytes)
		throw new ReaderProtocolError("output_limit", "response exceeds the output limit");
	if (meta.status === "error" && meta.bytes !== 0)
		throw new ReaderProtocolError("internal", "response error carries output");
	return meta;
}

/** How long the daemon waits: never less than the caller's own deadline, nor than the reader's plus slack. */
export function readerClientTimeoutMs(
	op: ReaderOperation,
	callerTimeoutMs: number | undefined,
	limits = READER_LIMITS,
): number {
	return Math.max(callerTimeoutMs ?? 0, limits.operationTimeoutMs[op] + limits.clientSlackMs);
}
