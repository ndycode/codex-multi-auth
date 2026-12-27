import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ResolvedCodexBin {
	path: string;
	launchWithNode: boolean;
}

interface BinResolverModule {
	resolveRealCodexBin?: () => ResolvedCodexBin | null;
	isWindowsShimPath?: (candidatePath: string) => boolean;
	resolveWindowsShimPackageEntry?: (shimPath: string) => string | null;
}

// scripts/codex-bin-resolver.js is plain shipped JS, so it loads by URL:
// dist/lib/codex-cli/ resolves ../../../scripts, the source tree ../../scripts.
const RESOLVER_CANDIDATES = [
	fileURLToPath(new URL("../../../scripts/codex-bin-resolver.js", import.meta.url)),
	fileURLToPath(new URL("../../scripts/codex-bin-resolver.js", import.meta.url)),
];

async function loadBinResolver(): Promise<BinResolverModule | null> {
	for (const candidate of RESOLVER_CANDIDATES) {
		if (!existsSync(candidate)) continue;
		const resolverModule = (await import(pathToFileURL(candidate).href).catch(
			() => null,
		)) as BinResolverModule | null;
		if (typeof resolverModule?.resolveRealCodexBin === "function") {
			return resolverModule;
		}
	}
	return null;
}

export async function resolveInstalledCodexBin(): Promise<ResolvedCodexBin | null> {
	const resolverModule = await loadBinResolver();
	const resolve = resolverModule?.resolveRealCodexBin;
	if (!resolve) return null;
	const bin = resolve();
	// PATH discovery can hand back npm's extensionless `codex` shim on Windows,
	// which no spawn API can exec. The resolver knows the sibling package entry
	// the shim points at; launch that through node instead.
	if (
		bin &&
		process.platform === "win32" &&
		!bin.launchWithNode &&
		resolverModule.isWindowsShimPath?.(bin.path)
	) {
		const entry = resolverModule.resolveWindowsShimPackageEntry?.(bin.path);
		if (entry) return { path: entry, launchWithNode: true };
	}
	return bin;
}
