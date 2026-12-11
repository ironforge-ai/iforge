import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CurrentCliInvocation } from "../lib/current-cli-invocation";

const IFORGE_MCP_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*"?iforge"?\s*\]/m;
const IFORGE_MCP_DOTTED_KEY = /^\s*mcp_servers\s*\.\s*"?iforge"?\s*[.=]/m;

function quoteTomlString(value: string): string {
	return JSON.stringify(value);
}

function mcpTable(invocation: CurrentCliInvocation): string {
	return [
		"[mcp_servers.iforge]",
		`command = ${quoteTomlString(invocation.command)}`,
		`args = [${invocation.args.map(quoteTomlString).join(", ")}]`,
		"",
	].join("\n");
}

function hasIforgeRegistration(content: string): boolean {
	return IFORGE_MCP_TABLE.test(content) || IFORGE_MCP_DOTTED_KEY.test(content);
}

function readConfig(configPath: string): string {
	try {
		return readFileSync(configPath, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
		throw error;
	}
}

function writeConfigAtomically(configPath: string, content: string, mode: number): void {
	const directory = dirname(configPath);
	const tempDirectory = mkdtempSync(join(directory, ".iforge-codex-"));
	const tempPath = join(tempDirectory, basename(configPath));
	let fd: number | undefined;
	try {
		fd = openSync(tempPath, "w", mode);
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		chmodSync(tempPath, mode);
		renameSync(tempPath, configPath);
	} finally {
		if (fd !== undefined) closeSync(fd);
		rmSync(tempDirectory, { recursive: true, force: true });
	}
}

function configMode(configPath: string): number {
	try {
		return statSync(configPath).mode & 0o7777;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0o600;
		throw error;
	}
}

/** Add iforge's stdio MCP table when Codex's CLI is unavailable. */
export function ensureCodexMcpServer(
	configPath: string,
	invocation: CurrentCliInvocation,
): boolean {
	const content = readConfig(configPath);
	if (hasIforgeRegistration(content)) return false;
	const table = mcpTable(invocation);
	const separator = content.length === 0 ? "" : "\n";
	writeConfigAtomically(configPath, `${content}${separator}${table}`, configMode(configPath));
	return true;
}

/** Remove only the exact table appended by ensureCodexMcpServer. */
export function removeCodexMcpServer(
	configPath: string,
	invocation: CurrentCliInvocation,
): boolean {
	const content = readConfig(configPath);
	if (!content) return false;
	const table = mcpTable(invocation);
	let prefix: string | null = null;
	if (content === table) {
		prefix = "";
	} else if (content.endsWith(`\n${table}`)) {
		prefix = content.slice(0, -(table.length + 1));
	}
	if (prefix === null) return false;
	writeConfigAtomically(configPath, prefix, configMode(configPath));
	return true;
}
