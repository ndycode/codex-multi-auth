import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCodexMultiAuthDir } from "../runtime-paths.js";

export const FIRST_RUN_MARKER_FILE = "first-run-setup.json";
export const FIRST_RUN_MARKER_VERSION = 2;

/**
 * Cheap steady-state check used by the lightweight bin fast path. A missing,
 * unreadable, or pre-current marker falls back to the full CLI dispatcher,
 * which owns the actual setup/migration work.
 */
export function hasCurrentFirstRunMarker(): boolean {
	try {
		const markerPath = join(getCodexMultiAuthDir(), FIRST_RUN_MARKER_FILE);
		const parsed: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return false;
		const version = (parsed as { version?: unknown }).version;
		return typeof version === "number" && version >= FIRST_RUN_MARKER_VERSION;
	} catch {
		return false;
	}
}

/**
 * Mirrors the durable-install gate used by first-run setup. Kept in this
 * dependency-light module so the bin can decide whether setup is relevant
 * without importing the command graph.
 */
export function isInstalledPackageContext(
	modulePath: string = fileURLToPath(import.meta.url),
	cwd: string = process.cwd(),
): boolean {
	const segments = modulePath.split(sep);
	if (!segments.includes("node_modules")) return false;
	if (segments.includes("_npx")) return false;
	const fromCwd = relative(cwd, modulePath);
	if (fromCwd && !fromCwd.startsWith("..") && !isAbsolute(fromCwd)) {
		return false;
	}
	return true;
}

export function isFirstRunSetupSettled(): boolean {
	return hasCurrentFirstRunMarker() || !isInstalledPackageContext();
}
