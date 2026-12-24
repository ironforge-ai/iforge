import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { READER_SUBDIRECTORIES } from "./protocol";

/**
 * Filesystem primitives for the exchange directory. The directory is shared with a process of the
 * same uid that this code does not trust, so every read and write here refuses links and
 * non-regular files and bounds sizes. Nothing follows a symlink for the final path component, and
 * every directory is checked to be a real directory owned by the running user.
 */

export class ExchangeFsError extends Error {
	constructor(
		readonly kind: "unavailable" | "unsafe" | "too_large" | "changed",
		message: string,
	) {
		super(message);
		this.name = "ExchangeFsError";
	}
}

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_FLAGS =
	constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** The uid every exchange entry must belong to. `undefined` where the platform has no uids. */
export function exchangeOwnerUid(): number | undefined {
	return process.geteuid?.();
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** `path` must be a real directory (not a link) owned by `uid`, and not group/world writable. */
export function assertExchangeDirectory(path: string, uid = exchangeOwnerUid()): void {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch (error) {
		if (isMissing(error)) throw new ExchangeFsError("unavailable", "exchange directory is missing");
		throw new ExchangeFsError("unavailable", "exchange directory cannot be inspected");
	}
	if (stat.isSymbolicLink() || !stat.isDirectory())
		throw new ExchangeFsError("unsafe", "exchange path is not a real directory");
	if (uid !== undefined && stat.uid !== uid)
		throw new ExchangeFsError("unsafe", "exchange directory is owned by another user");
	if ((stat.mode & 0o022) !== 0)
		throw new ExchangeFsError("unsafe", "exchange directory is writable by other users");
}

/** The root and its three subdirectories, each checked. The reader creates them; the daemon only checks. */
export function ensureExchangeDirectories(root: string, create: boolean): void {
	if (create) {
		for (const dir of [root, ...READER_SUBDIRECTORIES.map((name) => join(root, name))]) {
			try {
				mkdirSync(dir, { mode: 0o700 });
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
		}
	}
	assertExchangeDirectory(root);
	for (const name of READER_SUBDIRECTORIES) assertExchangeDirectory(join(root, name));
}

/** A regular file owned by the running user, opened without following a final symlink. */
function openRegular(path: string, uid = exchangeOwnerUid()): { fd: number; size: number } {
	let fd: number;
	try {
		fd = openSync(path, READ_FLAGS);
	} catch (error) {
		if (isMissing(error)) throw new ExchangeFsError("unavailable", "exchange file is missing");
		throw new ExchangeFsError("unsafe", "exchange file cannot be opened without following links");
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new ExchangeFsError("unsafe", "exchange file is not a regular file");
		if (uid !== undefined && stat.uid !== uid)
			throw new ExchangeFsError("unsafe", "exchange file is owned by another user");
		return { fd, size: stat.size };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** Read a whole regular file of at most `maxBytes`, never following a link. */
export function readExchangeFile(path: string, maxBytes: number, uid = exchangeOwnerUid()): Buffer {
	const { fd, size } = openRegular(path, uid);
	try {
		if (size > maxBytes) throw new ExchangeFsError("too_large", "exchange file exceeds its limit");
		const bytes = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			const read = readSync(fd, bytes, offset, size - offset, offset);
			if (read === 0) throw new ExchangeFsError("changed", "exchange file changed while reading");
			offset += read;
		}
		return bytes;
	} finally {
		closeSync(fd);
	}
}

/** Regular-file check without reading it (for stale sweeps and presence checks). */
export function exchangeFileExists(path: string): boolean {
	try {
		return lstatSync(path).isFile() || lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Remove a file or link (never what a link points at). Missing is fine. */
export function removeExchangeEntry(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (isMissing(error)) return;
		// A directory (a hostile stand-in for a file) is removed as a tree, links not followed.
		rmSync(path, { recursive: true, force: true });
	}
}

/**
 * Write `data` to `path` atomically: exclusive-create a private temp file beside it (a planted
 * file or link at the temp name is removed and replaced, never followed), then rename over `path`.
 */
export function writeExchangeFileAtomic(path: string, data: Buffer | string): void {
	const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
	let fd: number;
	try {
		fd = openSync(temp, CREATE_FLAGS, 0o600);
	} catch {
		removeExchangeEntry(temp);
		fd = openSync(temp, CREATE_FLAGS, 0o600);
	}
	try {
		const bytes = typeof data === "string" ? Buffer.from(data) : data;
		let offset = 0;
		while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, path);
}

/** Streams bytes to a private temp file, counting and hashing them, then renames it into place. */
export class ExchangeFileSink {
	private fd: number | null;
	private readonly digest = createHash("sha256");
	private count = 0;
	readonly tempPath: string;

	constructor(
		private readonly finalPath: string,
		private readonly maxBytes: number,
	) {
		this.tempPath = `${finalPath}.${randomBytes(4).toString("hex")}.tmp`;
		try {
			this.fd = openSync(this.tempPath, CREATE_FLAGS, 0o600);
		} catch {
			removeExchangeEntry(this.tempPath);
			this.fd = openSync(this.tempPath, CREATE_FLAGS, 0o600);
		}
	}

	get bytes(): number {
		return this.count;
	}

	/** Returns false (and writes nothing) once the cap would be crossed. */
	write(chunk: Buffer): boolean {
		if (this.fd === null) return false;
		if (this.count + chunk.length > this.maxBytes) return false;
		let offset = 0;
		while (offset < chunk.length) offset += writeSync(this.fd, chunk, offset);
		this.digest.update(chunk);
		this.count += chunk.length;
		return true;
	}

	/** Close and move into place. Returns the size and sha256 of what was written. */
	commit(): { bytes: number; sha256: string } {
		this.close();
		renameSync(this.tempPath, this.finalPath);
		return { bytes: this.count, sha256: this.digest.digest("hex") };
	}

	/** Close and delete the temp file. Safe to call after commit. */
	discard(): void {
		this.close();
		removeExchangeEntry(this.tempPath);
	}

	private close(): void {
		if (this.fd === null) return;
		closeSync(this.fd);
		this.fd = null;
	}
}

export interface DirectoryEntry {
	name: string;
	path: string;
	mtimeMs: number;
}

/**
 * At most `limit` entries of `dir`, read one at a time so a hostile flood of names cannot make the
 * listing (or its memory) unbounded.
 */
export function listExchangeDirectory(dir: string, limit: number): DirectoryEntry[] {
	const entries: DirectoryEntry[] = [];
	let handle: ReturnType<typeof opendirSync>;
	try {
		handle = opendirSync(dir);
	} catch {
		return entries;
	}
	try {
		for (let index = 0; index < limit; index++) {
			const entry = handle.readSync();
			if (!entry) break;
			const path = join(dir, entry.name);
			try {
				entries.push({ name: entry.name, path, mtimeMs: lstatSync(path).mtimeMs });
			} catch {
				// Gone already.
			}
		}
	} catch {
		// An unreadable directory yields what was read so far.
	} finally {
		handle.closeSync();
	}
	return entries;
}

export interface StageTreeLimits {
	entries: number;
	files: number;
	fileBytes: number;
	totalBytes: number;
	depth: number;
	nameBytes: number;
}

/**
 * Validate a staged skill directory WITHOUT reading file contents: the root and every entry must
 * be a real directory or a regular file (no links, FIFOs, sockets or devices), names must be plain
 * (no NUL, no `.`/`..`, bounded), and counts and sizes stay within `limits`. Returns the number of
 * files. The tree must contain `SKILL.md` at its root.
 */
export function validateStageTree(
	root: string,
	limits: StageTreeLimits,
	uid = exchangeOwnerUid(),
): number {
	try {
		return inspectStageTree(root, limits, uid);
	} catch (error) {
		if (error instanceof ExchangeFsError) throw error;
		// The tree is changing or unreadable under us: not a tree this reader will install.
		throw new ExchangeFsError("changed", "staged skill could not be inspected");
	}
}

function inspectStageTree(root: string, limits: StageTreeLimits, uid: number | undefined): number {
	const rootStat = lstatSync(root);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
		throw new ExchangeFsError("unsafe", "staged skill root is not a real directory");
	if (uid !== undefined && rootStat.uid !== uid)
		throw new ExchangeFsError("unsafe", "staged skill root is owned by another user");
	let entries = 0;
	let files = 0;
	let totalBytes = 0;
	let hasSkillFile = false;
	const visit = (directory: string, depth: number, prefix: string): void => {
		if (depth > limits.depth) throw new ExchangeFsError("too_large", "staged skill is too deep");
		for (const name of readdirSync(directory)) {
			if (
				name === "." ||
				name === ".." ||
				name.includes("\u0000") ||
				Buffer.byteLength(name) > limits.nameBytes
			)
				throw new ExchangeFsError("unsafe", "staged skill has an invalid entry name");
			entries += 1;
			if (entries > limits.entries)
				throw new ExchangeFsError("too_large", "staged skill has too many entries");
			const path = join(directory, name);
			const stat = lstatSync(path);
			if (uid !== undefined && stat.uid !== uid)
				throw new ExchangeFsError("unsafe", "staged skill entry is owned by another user");
			if (stat.isDirectory() && !stat.isSymbolicLink()) {
				visit(path, depth + 1, `${prefix}${name}/`);
				continue;
			}
			if (!stat.isFile() || stat.isSymbolicLink())
				throw new ExchangeFsError("unsafe", "staged skill has a non-regular entry");
			files += 1;
			if (files > limits.files)
				throw new ExchangeFsError("too_large", "staged skill has too many files");
			if (stat.size > limits.fileBytes)
				throw new ExchangeFsError("too_large", "staged skill file is too large");
			totalBytes += stat.size;
			if (totalBytes > limits.totalBytes)
				throw new ExchangeFsError("too_large", "staged skill is too large");
			if (prefix === "" && name === "SKILL.md") hasSkillFile = true;
		}
	};
	visit(root, 0, "");
	if (!hasSkillFile) throw new ExchangeFsError("unsafe", "staged skill has no SKILL.md");
	return files;
}
