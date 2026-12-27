import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { withRetry } from "../fs-retry.js";
import { normalizePluginId } from "../plugin-sync-store.js";
import { getCodexHomeDir } from "../runtime-paths.js";
import { isRecord } from "../utils.js";
import { resolveInstalledCodexBin, type ResolvedCodexBin } from "./bin.js";
import { loadCodexCliState } from "./state.js";

export type CodexPluginAuthPolicy =
	| "ON_INSTALL"
	| "ON_USE"
	| "NONE"
	| (string & {});

export type CodexPluginInstallPolicy =
	| "AVAILABLE"
	| "INSTALLED_BY_DEFAULT"
	| "NOT_AVAILABLE"
	| (string & {});

export interface CodexPluginEntry {
	pluginId: string;
	name: string;
	marketplaceName: string;
	version?: string;
	installed: boolean;
	enabled?: boolean;
	installPolicy?: CodexPluginInstallPolicy;
	authPolicy?: CodexPluginAuthPolicy;
}

export interface CodexPluginCatalog {
	installed: CodexPluginEntry[];
	available: CodexPluginEntry[];
}

export interface CodexPluginConnectionAuth {
	id?: string;
	name: string;
	authUrl?: string;
}

export interface CodexPluginAuthRequirement {
	pluginId: string;
	authPolicy?: CodexPluginAuthPolicy;
	connections: CodexPluginConnectionAuth[];
	reason: string;
}

export interface CodexPluginInstallResult {
	ok: boolean;
	pluginId: string;
	version?: string;
	installedPath?: string;
	authRequirement?: CodexPluginAuthRequirement;
	error?: string;
}

export type PluginSyncPlanItem =
	| {
			pluginId: string;
			status: "already_installed";
			entry: CodexPluginEntry;
	  }
	| {
			pluginId: string;
			status: "installable";
			entry: CodexPluginEntry;
	  }
	| {
			pluginId: string;
			status: "unavailable";
			reason: "not_in_marketplace" | "install_policy_not_available";
			entry?: CodexPluginEntry;
	  };

export interface PluginSyncPlan {
	desired: string[];
	alreadyInstalled: Extract<PluginSyncPlanItem, { status: "already_installed" }>[];
	installable: Extract<PluginSyncPlanItem, { status: "installable" }>[];
	unavailable: Extract<PluginSyncPlanItem, { status: "unavailable" }>[];
	preservedExisting: CodexPluginEntry[];
}

export interface CodexCliPluginsDeps {
	resolveBin?: () => Promise<ResolvedCodexBin | null>;
	execFile?: (
		file: string,
		args: readonly string[],
		options: { timeout: number },
	) => Promise<{ stdout: string; stderr: string }>;
}

const LIST_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 120_000;

const defaultExecFile: NonNullable<CodexCliPluginsDeps["execFile"]> = (
	file,
	args,
	options,
) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			[...args],
			{
				...options,
				encoding: "utf8",
				windowsHide: true,
				maxBuffer: 8 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) {
					const err = error as Error & { stdout?: string; stderr?: string };
					err.stdout = String(stdout ?? "");
					err.stderr = String(stderr ?? "");
					reject(err);
				} else {
					resolve({
						stdout: String(stdout ?? ""),
						stderr: String(stderr ?? ""),
					});
				}
			},
		);
	});

function asNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parsePluginEntry(
	raw: unknown,
	defaultInstalled: boolean,
): CodexPluginEntry | null {
	if (!isRecord(raw)) return null;
	const rawId = asNonEmptyString(raw.pluginId);
	const rawName = asNonEmptyString(raw.name);
	const rawMarketplace = asNonEmptyString(raw.marketplaceName);
	const candidateId =
		rawId ?? (rawName && rawMarketplace ? `${rawName}@${rawMarketplace}` : null);
	if (!candidateId) return null;
	const pluginId = normalizePluginId(candidateId);
	if (!pluginId) return null;
	const atIndex = pluginId.indexOf("@");
	const name = rawName ?? pluginId.slice(0, atIndex);
	const marketplaceName = rawMarketplace ?? pluginId.slice(atIndex + 1);
	return {
		pluginId,
		name,
		marketplaceName,
		version: asNonEmptyString(raw.version),
		installed:
			typeof raw.installed === "boolean" ? raw.installed : defaultInstalled,
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
		installPolicy: asNonEmptyString(raw.installPolicy),
		authPolicy: asNonEmptyString(raw.authPolicy),
	};
}

function dedupePluginEntries(
	entries: readonly CodexPluginEntry[],
): CodexPluginEntry[] {
	const byId = new Map<string, CodexPluginEntry>();
	for (const entry of entries) {
		if (!byId.has(entry.pluginId)) {
			byId.set(entry.pluginId, entry);
		}
	}
	return [...byId.values()].sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

export function parseCodexPluginCatalog(stdout: string): CodexPluginCatalog {
	const parsed: unknown = JSON.parse(stdout);
	if (!isRecord(parsed)) {
		throw new Error("Official Codex CLI returned an invalid plugin catalog.");
	}
	if (!Array.isArray(parsed.installed) || !Array.isArray(parsed.available)) {
		throw new Error(
			"Official Codex CLI returned a plugin catalog missing `installed` or `available` arrays.",
		);
	}
	const parsedInstalled: CodexPluginEntry[] = [];
	for (const item of parsed.installed) {
		const entry = parsePluginEntry(item, true);
		if (!entry) {
			throw new Error(
				"Official Codex CLI returned a malformed entry in `installed` plugins.",
			);
		}
		parsedInstalled.push(entry);
	}
	const parsedAvailable: CodexPluginEntry[] = [];
	for (const item of parsed.available) {
		const entry = parsePluginEntry(item, false);
		if (!entry) {
			throw new Error(
				"Official Codex CLI returned a malformed entry in `available` plugins.",
			);
		}
		parsedAvailable.push(entry);
	}
	return {
		installed: dedupePluginEntries(parsedInstalled),
		available: dedupePluginEntries(parsedAvailable),
	};
}

/**
 * Extracts unsigned JWT payload claims for local identity comparison only.
 */
function decodeJwtPayloadClaims(token: unknown): Record<string, unknown> | null {
	if (typeof token !== "string") return null;
	const parts = token.split(".");
	if (parts.length < 2 || !parts[1]) return null;
	try {
		const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
		const parsed: unknown = JSON.parse(decoded);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function extractAuthFileIdentity(rawBytes: Buffer): {
	authMode: string | null;
	accountId: string | null;
	authFileAccountId: string | null;
	email: string | null;
	subject: string | null;
	apiKeyHash: string | null;
	unknownDigest: string | null;
} {
	try {
		const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
		if (isRecord(parsed)) {
			const authMode = asNonEmptyString(parsed.auth_mode) ?? null;
			const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
			const idClaims = decodeJwtPayloadClaims(tokens?.id_token);
			const accessClaims = decodeJwtPayloadClaims(tokens?.access_token);
			const idAuthClaim = isRecord(idClaims?.["https://api.openai.com/auth"])
				? idClaims["https://api.openai.com/auth"]
				: null;
			const accessAuthClaim = isRecord(
				accessClaims?.["https://api.openai.com/auth"],
			)
				? accessClaims["https://api.openai.com/auth"]
				: null;
			const idProfileClaim = isRecord(
				idClaims?.["https://api.openai.com/profile"],
			)
				? idClaims["https://api.openai.com/profile"]
				: null;

			const authFileAccountId = asNonEmptyString(tokens?.account_id) ?? null;
			const accountId =
				authFileAccountId ??
				asNonEmptyString(idAuthClaim?.chatgpt_account_id) ??
				asNonEmptyString(accessAuthClaim?.chatgpt_account_id) ??
				asNonEmptyString(idClaims?.account_id) ??
				asNonEmptyString(accessClaims?.account_id) ??
				null;
			const emailRaw =
				asNonEmptyString(idClaims?.email) ??
				asNonEmptyString(idProfileClaim?.email) ??
				asNonEmptyString(accessClaims?.email) ??
				null;
			const email = emailRaw ? emailRaw.toLowerCase() : null;
			const subject =
				asNonEmptyString(idClaims?.sub) ??
				asNonEmptyString(accessClaims?.sub) ??
				null;
			const apiKey = asNonEmptyString(parsed.OPENAI_API_KEY);
			const apiKeyHash = apiKey
				? createHash("sha256").update(apiKey).digest("hex")
				: null;

			const hasStableIdentity = Boolean(
				accountId || email || subject || apiKeyHash,
			);
			return {
				authMode,
				accountId,
				authFileAccountId,
				email,
				subject,
				apiKeyHash,
				unknownDigest: hasStableIdentity
					? null
					: createHash("sha256").update(rawBytes).digest("hex"),
			};
		}
	} catch {
		// Fall back to raw digest when auth.json is not valid JSON.
	}
	return {
		authMode: null,
		accountId: null,
		authFileAccountId: null,
		email: null,
		subject: null,
		apiKeyHash: null,
		unknownDigest: createHash("sha256").update(rawBytes).digest("hex"),
	};
}

/**
 * Computes an opaque fingerprint of the active official Codex CLI account so
 * multi-step operations like `plugins sync` can detect a concurrent `switch`
 * without false positives from same-account token refreshes.
 */
export async function getActiveCodexAccountFingerprint(): Promise<string> {
	const authPath = join(getCodexHomeDir(), "auth.json");
	let authIdentity: ReturnType<typeof extractAuthFileIdentity> | "missing" =
		"missing";
	try {
		const raw = await withRetry(() => fs.readFile(authPath), {
			maxAttempts: 5,
			backoffMs: (attempt) => 10 * 2 ** (attempt - 1),
			retryableCodes: ["EBUSY", "EPERM"],
		});
		authIdentity = extractAuthFileIdentity(raw);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	const state = await loadCodexCliState({ forceRefresh: true }).catch(
		() => null,
	);
	const stateAccountId = state?.activeAccountId ?? null;
	const stateEmail = state?.activeEmail?.toLowerCase() ?? null;
	const stateAuthFileAccountId = state?.authFileAccountId ?? null;
	const unknownDigest =
		authIdentity !== "missing" &&
		!stateAccountId &&
		!stateEmail &&
		!stateAuthFileAccountId
			? authIdentity.unknownDigest
			: null;
	return JSON.stringify({
		present: authIdentity !== "missing",
		authMode: authIdentity === "missing" ? null : authIdentity.authMode,
		accountId:
			(authIdentity === "missing" ? null : authIdentity.accountId) ??
			stateAccountId,
		email:
			(authIdentity === "missing" ? null : authIdentity.email) ?? stateEmail,
		subject: authIdentity === "missing" ? null : authIdentity.subject,
		apiKeyHash: authIdentity === "missing" ? null : authIdentity.apiKeyHash,
		authFileAccountId:
			(authIdentity === "missing" ? null : authIdentity.authFileAccountId) ??
			stateAuthFileAccountId,
		unknownDigest,
	});
}

function parseConnections(raw: unknown): CodexPluginConnectionAuth[] {
	if (!Array.isArray(raw)) return [];
	const connections: CodexPluginConnectionAuth[] = [];
	for (const item of raw) {
		if (typeof item === "string") {
			const name = item.trim();
			if (name.length > 0) connections.push({ name });
			continue;
		}
		if (!isRecord(item)) continue;
		const name =
			asNonEmptyString(item.name) ??
			asNonEmptyString(item.title) ??
			asNonEmptyString(item.id);
		if (!name) continue;
		connections.push({
			id: asNonEmptyString(item.id),
			name,
			authUrl:
				asNonEmptyString(item.installUrl) ??
				asNonEmptyString(item.authUrl) ??
				asNonEmptyString(item.url),
		});
	}
	return connections;
}

export function extractPluginAuthRequirement(
	pluginId: string,
	rawPayload: unknown,
	fallbackEntry?: CodexPluginEntry,
): CodexPluginAuthRequirement | undefined {
	const record = isRecord(rawPayload) ? rawPayload : {};
	const authPolicy =
		asNonEmptyString(record.authPolicy) ?? fallbackEntry?.authPolicy;
	const connections = [
		...parseConnections(record.appsNeedingAuth),
		...parseConnections(record.connectionsRequiringAuth),
		...parseConnections(record.authRequiredConnections),
	];
	const normalizedPolicy = authPolicy?.toUpperCase();
	if (normalizedPolicy === "ON_INSTALL") {
		return {
			pluginId,
			authPolicy,
			connections,
			reason:
				connections.length > 0
					? "Requires separate authorization for connected apps"
					: "Requires separate authorization to finish connecting",
		};
	}
	if (normalizedPolicy === "ON_USE") {
		return {
			pluginId,
			authPolicy,
			connections,
			reason:
				connections.length > 0
					? "Requires separate authorization for connected apps when used"
					: "Requires separate authorization when first used",
		};
	}
	if (connections.length > 0) {
		return {
			pluginId,
			authPolicy,
			connections,
			reason: "Requires separate authorization for connected apps",
		};
	}
	return undefined;
}

/**
 * Pure domain planner that compares a user-selected plugin list against the
 * current account's official Codex CLI catalog.
 *
 * - Existing plugins on the account are never scheduled for removal.
 * - Marketplace access and `installPolicy: NOT_AVAILABLE` are respected.
 */
export function planPluginSync(
	desiredPluginIds: readonly string[],
	catalog: CodexPluginCatalog,
): PluginSyncPlan {
	const desired: string[] = [];
	const desiredSet = new Set<string>();
	for (const rawId of desiredPluginIds) {
		const normalized = normalizePluginId(rawId);
		if (!normalized || desiredSet.has(normalized)) continue;
		desiredSet.add(normalized);
		desired.push(normalized);
	}

	const installedById = new Map(
		catalog.installed.map((entry) => [entry.pluginId, entry]),
	);
	const availableById = new Map(
		catalog.available.map((entry) => [entry.pluginId, entry]),
	);

	const alreadyInstalled: PluginSyncPlan["alreadyInstalled"] = [];
	const installable: PluginSyncPlan["installable"] = [];
	const unavailable: PluginSyncPlan["unavailable"] = [];

	for (const pluginId of desired) {
		const installedEntry = installedById.get(pluginId);
		if (installedEntry) {
			alreadyInstalled.push({
				pluginId,
				status: "already_installed",
				entry: installedEntry,
			});
			continue;
		}
		const availableEntry = availableById.get(pluginId);
		if (!availableEntry) {
			unavailable.push({
				pluginId,
				status: "unavailable",
				reason: "not_in_marketplace",
			});
			continue;
		}
		if (availableEntry.installPolicy?.toUpperCase() === "NOT_AVAILABLE") {
			unavailable.push({
				pluginId,
				status: "unavailable",
				reason: "install_policy_not_available",
				entry: availableEntry,
			});
			continue;
		}
		installable.push({
			pluginId,
			status: "installable",
			entry: availableEntry,
		});
	}

	const preservedExisting = catalog.installed.filter(
		(entry) => !desiredSet.has(entry.pluginId),
	);

	return {
		desired,
		alreadyInstalled,
		installable,
		unavailable,
		preservedExisting,
	};
}

function formatExecError(error: unknown): string {
	if (error && typeof error === "object") {
		const stderr =
			"stderr" in error && typeof error.stderr === "string"
				? error.stderr.trim()
				: "";
		if (stderr.length > 0) return stderr;
		const stdout =
			"stdout" in error && typeof error.stdout === "string"
				? error.stdout.trim()
				: "";
		if (stdout.length > 0) return stdout;
	}
	return error instanceof Error ? error.message : String(error);
}

async function runOfficialCodexPluginCli(
	codexArgs: readonly string[],
	timeout: number,
	deps: CodexCliPluginsDeps,
): Promise<{ stdout: string; stderr: string }> {
	const bin = await (deps.resolveBin ?? resolveInstalledCodexBin)();
	if (!bin || typeof bin.path !== "string" || bin.path.length === 0) {
		throw new Error(
			"Official Codex CLI binary was not found. Install @openai/codex or set CODEX_MULTI_AUTH_REAL_CODEX_BIN.",
		);
	}
	const exec = deps.execFile ?? defaultExecFile;
	const file = bin.launchWithNode ? process.execPath : bin.path;
	const args = bin.launchWithNode ? [bin.path, ...codexArgs] : [...codexArgs];
	return exec(file, args, { timeout });
}

export async function listCodexCliPlugins(
	deps: CodexCliPluginsDeps = {},
): Promise<CodexPluginCatalog> {
	const { stdout } = await runOfficialCodexPluginCli(
		["plugin", "list", "--available", "--json"],
		LIST_TIMEOUT_MS,
		deps,
	);
	return parseCodexPluginCatalog(stdout);
}

export async function installCodexCliPlugin(
	pluginId: string,
	fallbackEntry?: CodexPluginEntry,
	deps: CodexCliPluginsDeps = {},
): Promise<CodexPluginInstallResult> {
	const normalizedId = normalizePluginId(pluginId);
	if (!normalizedId) {
		return {
			ok: false,
			pluginId,
			error: `Invalid plugin selector: ${pluginId}`,
		};
	}
	try {
		const { stdout } = await runOfficialCodexPluginCli(
			["plugin", "add", normalizedId, "--json"],
			INSTALL_TIMEOUT_MS,
			deps,
		);
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(stdout);
		} catch {
			parsed = null;
		}
		const record = isRecord(parsed) ? parsed : {};
		const authRequirement = extractPluginAuthRequirement(
			normalizedId,
			record,
			fallbackEntry,
		);
		return {
			ok: true,
			pluginId: asNonEmptyString(record.pluginId) ?? normalizedId,
			version: asNonEmptyString(record.version) ?? fallbackEntry?.version,
			installedPath: asNonEmptyString(record.installedPath),
			authRequirement,
		};
	} catch (error) {
		return {
			ok: false,
			pluginId: normalizedId,
			error: formatExecError(error),
		};
	}
}
