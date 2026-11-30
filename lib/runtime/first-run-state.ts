import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCodexMultiAuthDir } from "../runtime-paths.js";

export const FIRST_RUN_MARKER_FILE = "first-run-setup.json";
export const FIRST_RUN_MARKER_VERSION = 2;

const TRUE_VALUES = new Set(["1", "true", "yes"]);
const FALSE_VALUES = new Set(["0", "false", "no"]);
const CI_ENV_KEYS = [
	"CI",
	"GITHUB_ACTIONS",
	"GITLAB_CI",
	"CIRCLECI",
	"BUILDKITE",
	"TF_BUILD",
	"TEAMCITY_VERSION",
	"JENKINS_URL",
	"TRAVIS",
	"APPVEYOR",
	"BITBUCKET_BUILD_NUMBER",
];

export function readOptionalBoolean(value: string | undefined): boolean | null {
	if (value === undefined || value.trim().length === 0) return null;
	const normalized = value.trim().toLowerCase();
	if (TRUE_VALUES.has(normalized)) return true;
	if (FALSE_VALUES.has(normalized)) return false;
	return null;
}

function isEnabledEnvFlag(env: NodeJS.ProcessEnv, key: string): boolean {
	const value = env[key];
	if (value === undefined || value.trim().length === 0) return false;
	return readOptionalBoolean(value) !== false;
}

export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	if (readOptionalBoolean(env.npm_config_ignore_scripts) === true) return true;
	return CI_ENV_KEYS.some((key) => isEnabledEnvFlag(env, key));
}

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
	return (
		hasCurrentFirstRunMarker() ||
		!isInstalledPackageContext() ||
		isCiEnvironment()
	);
}
