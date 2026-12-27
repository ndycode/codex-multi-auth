/**
 * Detects the installed Codex CLI version for the `client_version` parameter
 * the upstream models catalog requires (issue #733). The catalog filters by
 * `minimal_client_version`, so the honest value is whatever `codex --version`
 * reports on this host — never a hardcoded string.
 */
import { execFile } from "node:child_process";
import { resolveInstalledCodexBin, type ResolvedCodexBin } from "./bin.js";

export interface CodexCliVersionDeps {
	resolveBin?: () => Promise<ResolvedCodexBin | null>;
	execFile?: (
		file: string,
		args: readonly string[],
		options: { timeout: number },
	) => Promise<{ stdout: string }>;
}

const defaultExecFile: NonNullable<CodexCliVersionDeps["execFile"]> = (
	file,
	args,
	options,
) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			[...args],
			{ ...options, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 },
			(error, stdout) => {
				if (error) reject(error);
				else resolve({ stdout: String(stdout) });
			},
		);
	});

export const CLIENT_VERSION_PATTERN = /^[0-9A-Za-z.+_-]{1,80}$/;

/** Extracts `0.160.1` from `codex --version` output such as `codex-cli 0.160.1`. */
export function parseCodexCliVersion(output: string): string | null {
	const match = /(?:^|\s)v?(\d+\.\d+\.\d+[-0-9A-Za-z.+_]*)/.exec(output);
	const version = match?.[1];
	return version && CLIENT_VERSION_PATTERN.test(version) ? version : null;
}

/**
 * Returns the installed Codex CLI version, or null when no binary resolves or
 * the probe fails. Detection failure must never break a check: the caller just
 * sends no `client_version`, exactly as before.
 */
export async function detectInstalledCodexCliVersion(
	deps: CodexCliVersionDeps = {},
): Promise<string | null> {
	try {
		const bin = await (deps.resolveBin ?? resolveInstalledCodexBin)();
		if (!bin || typeof bin.path !== "string" || bin.path.length === 0) return null;
		const exec = deps.execFile ?? defaultExecFile;
		const { stdout } = await exec(
			bin.launchWithNode ? process.execPath : bin.path,
			bin.launchWithNode ? [bin.path, "--version"] : ["--version"],
			{ timeout: 10_000 },
		);
		return parseCodexCliVersion(stdout);
	} catch {
		return null;
	}
}
