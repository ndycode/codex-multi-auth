import { parseWorkspaceQuotaKey, selectedQuotaLimits } from "../../accounts/rate-limits.js";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import {
	AccountManager,
	formatAccountLabel,
	formatCooldown,
	formatWaitTime,
} from "../../accounts.js";
import { parseBooleanEnv } from "../../env-parsing.js";
import { getCodexMultiAuthDir } from "../../runtime-paths.js";
import { saveAccountsWithRetry } from "../forecast-report-shared.js";

/**
 * Build a privacy-safe label for {@link runResetRateLimits} change reports.
 *
 * `formatAccountLabel` includes the raw email, which leaks PII into JSON output
 * that can be ingested by automation. This helper keeps just the 1-based index
 * and a tail-only fragment of the accountId so a human can still tell which
 * pool entry was affected.
 */
function redactedResetRateLimitsLabel(
	account: AccountMetadataV3,
	index: number,
): string {
	const id = typeof account.accountId === "string" ? account.accountId : "";
	return `account ${index + 1} (id:${redactedId(id)})`;
}

function redactedId(id: string): string {
	return id.length > 4 ? `***${id.slice(-4)}` : "***";
}

/** Workspace-attributed keys embed the full workspace id that the label redacts. */
function redactedRateLimitKey(key: string): string {
	const attributed = parseWorkspaceQuotaKey(key);
	return attributed ? `${attributed.quotaKey} (workspace ${redactedId(attributed.workspaceId)})` : key;
}
import {
	formatAppBindStatus,
	normalizeAppBindUpstreamBaseUrl,
	type AppBindOptions,
	type AppBindResult,
	type AppBindStatus,
} from "../../runtime/app-bind.js";
import { listRuntimeHelperStatusPaths } from "../../runtime-constants.js";
import {
	findQuotaCacheEntryForAccount,
	isQuotaCacheEntryExhausted,
} from "../../quota-readiness.js";
import type { QuotaCacheData } from "../../quota-cache.js";
import {
	recordRuntimeReset,
	type RuntimeObservabilitySnapshot,
} from "../../runtime/runtime-observability.js";
import {
	appRuntimeHelperStatusToSignal as appRuntimeHelperStatusToRuntimeSignal,
	resolveAccountCurrentMarkers,
	resolveRuntimeCurrentAccount,
} from "../../runtime/runtime-current-account.js";
import {
	isLiveRuntimeHelper,
	liveRuntimeHelpers,
	readRuntimeHelperPid,
	selectRuntimeHelperStatus,
} from "../../runtime/app-helper-selection.js";
import { isRateLimitedMarker } from "../rate-limit-markers.js";
import type { PluginConfig } from "../../types.js";
import type { AccountMetadataV3, AccountStorageV3 } from "../../storage.js";
import { isRecord } from "../../utils.js";

type LoadedStorage = AccountStorageV3 | null;

interface AppRuntimeHelperStatus {
	kind: string | null;
	state: string | null;
	pid: number | null;
	// Parsed so liveness can be identity-checked rather than trusting
	// `kill(pid, 0)` alone; see app-helper-selection.ts.
	startedAt: number | null;
	idleExpiresAt: number | null;
	totalRequests: number | null;
	rotations: number | null;
	lastAccountIndex: number | null;
	lastAccountLabel: string | null;
	lastAccountEmail: string | null;
	lastAccountId: string | null;
	lastAccountUpdatedAt: number | null;
	updatedAt: number | null;
}

export interface RotationCommandDeps {
	loadPluginConfig: () => PluginConfig;
	savePluginConfig: (config: Partial<PluginConfig>) => Promise<void>;
	getCodexRuntimeRotationProxy: (config: PluginConfig) => boolean;
	loadAccounts: () => Promise<LoadedStorage>;
	saveAccounts?: (storage: AccountStorageV3) => Promise<void>;
	resolveActiveIndex: (storage: AccountStorageV3) => number;
	getStoragePath: () => string | null;
	setStoragePath: (path: string | null) => void;
	bindCodexApp?: (options?: AppBindOptions) => Promise<AppBindResult>;
	unbindCodexApp?: () => Promise<AppBindResult>;
	getCodexAppBindStatus?: () => Promise<AppBindStatus>;
	loadRuntimeObservabilitySnapshot?: () => Promise<RuntimeObservabilitySnapshot | null>;
	loadQuotaCache?: () => Promise<QuotaCacheData | null>;
	getNow?: () => number;
	logInfo?: (message: string) => void;
	logError?: (message: string) => void;
}

function printRotationUsage(logInfo: (message: string) => void): void {
	logInfo(
		[
			"Usage:",
			"  codex-multi-auth rotation enable",
			"  codex-multi-auth rotation disable",
			"  codex-multi-auth rotation status",
			"  codex-multi-auth rotation bind-app [--native [--catalog-account <idx>] | --custom-provider] [--upstream <url> | --no-upstream]",
			"  codex-multi-auth rotation unbind-app",
			"  codex-multi-auth rotation reset-rate-limits [--all | --account <idx>] [--dry-run] [--json]",
			"  codex-multi-auth rotation reset-runtime [--json]",
			"",
			"Behavior:",
			"  - Runtime rotation is enabled by default for request-bearing Codex sessions",
			"  - Binds the packaged Codex desktop app to the same localhost router when enabled or repaired",
			"  - Use CODEX_MULTI_AUTH_RUNTIME_ROTATION_PROXY=0 to disable the proxy for the current process without changing persistent settings",
			"  - reset-rate-limits clears stored rateLimitResetTimes and active coolingDownUntil entries; use when `fix --live` confirms quota is available but the proxy still returns 503 pool-exhausted",
			"  - reset-runtime clears process-local runtime trackers and re-applies the Codex app bind when available",
			"  - bind-app --upstream http://127.0.0.1:<port> sends the app router's upstream traffic through one more local proxy; --no-upstream removes it",
		].join("\n"),
	);
}

const ROUTER_STILL_RUNNING_HINT =
	process.platform === "darwin"
		? "If an old router is still listening, run `launchctl bootout gui/$UID/com.ndycode.codex-multi-auth.runtime-router`, stop the leftover codex-app-router process, then run `codex-multi-auth rotation bind-app`."
		: "If an old router is still listening, stop the leftover codex-app-router process, then run `codex-multi-auth rotation bind-app`.";

function reportAppBindWarnings(
	warnings: readonly string[],
	logError: (message: string) => void,
): void {
	for (const warning of warnings) logError(`  - ${warning}`);
	if (warnings.some((warning) => /did not stop|launchctl/.test(warning))) {
		logError(ROUTER_STILL_RUNNING_HINT);
	}
}

function reportCustomProviderThreadHint(
	result: AppBindResult,
	logInfo: (message: string) => void,
): void {
	if (!result.status.state || result.status.state.nativeOpenai) return;
	logInfo(
		"Existing Codex Desktop threads recorded under `openai` stay tied to that provider and may not answer while this bind is active. `codex-multi-auth history` lists them; run `codex-multi-auth rotation bind-app --native`, then restart Codex Desktop, to keep them working through the account pool.",
	);
}

async function runResetRuntime(
	args: string[],
	deps: RotationCommandDeps,
): Promise<number> {
	const logInfo = deps.logInfo ?? console.log;
	const logError = deps.logError ?? console.error;
	let json = false;
	for (const arg of args) {
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--help" || arg === "-h" || arg === "help") {
			logInfo("Usage: codex-multi-auth rotation reset-runtime [--json]");
			return 0;
		}
		logError(`Unknown reset-runtime option: ${arg}`);
		return 1;
	}

	let unbind: AppBindResult | null = null;
	let bind: AppBindResult | null = null;
	let appBindRestarted = false;
	if (deps.unbindCodexApp && deps.bindCodexApp) {
		try {
			const previous = await deps.getCodexAppBindStatus?.();
			const upstream = previous?.state?.upstreamBaseUrl
				? { upstreamBaseUrl: previous.state.upstreamBaseUrl }
				: {};
			unbind = await deps.unbindCodexApp();
			bind = previous?.state?.nativeOpenai
				? await deps.bindCodexApp({
					nativeOpenai: true,
					catalogAccount: previous.state.catalogAccount,
					...upstream,
				})
				: await deps.bindCodexApp(...(previous?.state ? [{ nativeOpenai: false, ...upstream }] : []));
			appBindRestarted = true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (json) {
				logInfo(
					JSON.stringify({
						ok: false,
						command: "rotation reset-runtime",
						resetVolatileRuntimeState: false,
						appBindRestarted,
						error: message,
					}),
				);
			} else {
				logError(`Runtime reset completed, but app bind restart failed: ${message}`);
			}
			return 1;
		}
	}
	AccountManager.resetVolatileRuntimeState();
	recordRuntimeReset("rotation-reset-runtime");
	const warnings = [...(unbind?.warnings ?? []), ...(bind?.warnings ?? [])];
	const payload = {
		ok: true,
		command: "rotation reset-runtime",
		resetVolatileRuntimeState: true,
		appBindRestarted,
		unbindStatus: unbind?.status.state ?? null,
		bindStatus: bind?.status.state ?? null,
		...(warnings.length ? { warnings } : {}),
	};
	if (json) {
		logInfo(JSON.stringify(payload));
	} else {
		logInfo("Runtime rotation volatile state reset.");
		if (appBindRestarted && warnings.length) {
			// Do not claim a clean restart while an old router may still serve (#748).
			logError("Codex app bind restarted with warnings:");
			reportAppBindWarnings(warnings, logError);
		} else if (appBindRestarted) logInfo("Codex app bind restarted.");
		else logInfo("Codex app bind helpers unavailable; new wrapper sessions will use the reset state.");
	}
	return 0;
}

interface ResetRateLimitsOptions {
	scope: "all" | "account";
	accountIndex: number | null;
	dryRun: boolean;
	json: boolean;
}

interface ResetRateLimitsAccountChange {
	index: number;
	label: string;
	clearedRateLimitKeys: string[];
	clearedCoolingDown: boolean;
}

type ParseResetRateLimitsResult =
	| { ok: true; help: false; options: ResetRateLimitsOptions }
	| { ok: true; help: true }
	| { ok: false; error: string };

/**
 * Parse argv tokens into a {@link ResetRateLimitsOptions} bag (or an error / help signal).
 *
 * Accepts `--all`, `--account <1-based-int>`, `--dry-run`, `--json` / `-j`, and `--help` /
 * `-h` / `help`. Rejects fractional or non-numeric account indexes and combinations of
 * `--all` with `--account`. Returns a discriminated union so callers can route help and
 * error paths without parsing twice.
 */
function parseResetRateLimitsArgs(args: string[]): ParseResetRateLimitsResult {
	let scope: ResetRateLimitsOptions["scope"] = "all";
	let scopeExplicit = false;
	let accountIndex: number | null = null;
	let dryRun = false;
	let json = false;

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h" || arg === "help") {
			return { ok: true, help: true };
		}
		if (arg === "--all") {
			if (scopeExplicit && scope !== "all") {
				return { ok: false, error: "--all and --account are mutually exclusive" };
			}
			scope = "all";
			scopeExplicit = true;
			continue;
		}
		if (arg === "--account") {
			if (scopeExplicit && scope === "all") {
				return { ok: false, error: "--all and --account are mutually exclusive" };
			}
			const next = args[i + 1];
			if (!next) {
				return { ok: false, error: "--account requires a 1-based index" };
			}
			if (!/^[0-9]+$/.test(next)) {
				return {
					ok: false,
					error: `--account expects a positive 1-based integer, got: ${next}`,
				};
			}
			const parsed = Number.parseInt(next, 10);
			if (!Number.isInteger(parsed) || parsed < 1) {
				return {
					ok: false,
					error: `--account expects a positive 1-based integer, got: ${next}`,
				};
			}
			scope = "account";
			scopeExplicit = true;
			accountIndex = parsed - 1;
			i += 1;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		return { ok: false, error: `Unknown reset-rate-limits option: ${arg}` };
	}

	return { ok: true, help: false, options: { scope, accountIndex, dryRun, json } };
}

/**
 * Print the focused `codex-multi-auth rotation reset-rate-limits` help block, including the
 * proxy-restart guidance users need to run after a successful clear.
 */
function printResetRateLimitsUsage(logInfo: (message: string) => void): void {
	logInfo(
		[
			"Usage:",
			"  codex-multi-auth rotation reset-rate-limits [--all | --account <idx>] [--dry-run] [--json]",
			"",
			"Options:",
			"  --all              Clear timers for every account (default)",
			"  --account <idx>    Clear timers for a single 1-based account index",
			"  --dry-run          Report what would change without writing",
			"  --json, -j         Print machine-readable JSON output",
			"",
			"Notes:",
			"  - Clears stored rateLimitResetTimes entries with reset times still in the future",
			"    and any active coolingDownUntil entries.",
			"  - Use when `codex-multi-auth fix --live` confirms upstream quota is available but the",
			"    runtime rotation proxy still returns 503 pool-exhausted.",
			"  - If a runtime rotation proxy is currently running it may re-persist its in-memory",
			"    timers and revert these changes. After clearing, run `codex-multi-auth rotation disable`",
			"    then `codex-multi-auth rotation enable` (or restart the Codex app) to flush in-memory",
			"    state and reload from disk.",
		].join("\n"),
	);
}

const RESET_RATE_LIMITS_RESTART_HINT =
	"If a runtime rotation proxy is currently running it may re-persist its in-memory timers and revert these changes. Run `codex-multi-auth rotation disable` then `codex-multi-auth rotation enable` (or restart the Codex app) to flush in-memory state and reload from disk.";

/**
 * Implement `codex-multi-auth rotation reset-rate-limits`: load the shared (non-project-scoped)
 * account pool, scan for currently-blocking `rateLimitResetTimes` and `coolingDownUntil`
 * entries, optionally clear them, and persist via {@link saveAccountsWithRetry}.
 *
 * The shared-path scope is held across both load and save so the write lands on the
 * pool file even when the CLI was invoked from a project-scoped working directory.
 *
 * @returns 0 on success (including no-op runs and dry-runs), 1 on parse errors,
 *   missing accounts, out-of-range index, missing writable `saveAccounts` for a real
 *   write, or persistent save failures (e.g. Windows EBUSY exhaustion).
 */
async function runResetRateLimits(
	args: string[],
	deps: RotationCommandDeps,
): Promise<number> {
	const logInfo = deps.logInfo ?? console.log;
	const logError = deps.logError ?? console.error;
	const now = deps.getNow?.() ?? Date.now();

	const parsed = parseResetRateLimitsArgs(args);
	if (!parsed.ok) {
		logError(parsed.error);
		return 1;
	}
	if (parsed.help) {
		printResetRateLimitsUsage(logInfo);
		return 0;
	}
	const { scope, accountIndex, dryRun, json } = parsed.options;

	// Defer the saveAccounts check to the actual write branch so a non-dry-run scan that
	// finds nothing to clear can still succeed without writable storage.

	// Keep the shared (non-project-scoped) path scope active across both load AND save so that
	// `saveAccounts` writes to the same file we loaded from, even when the CLI was invoked from
	// a project directory with a non-null project-scoped path. Restoring the previous path
	// between load and save would silently route the write to the project storage file.
	const previousStoragePath = deps.getStoragePath();
	deps.setStoragePath(null);
	try {
		const storage = await deps.loadAccounts();
		const storagePath = deps.getStoragePath();

		if (!storage || storage.accounts.length === 0) {
			const payload = {
				ok: false,
				error: "no accounts configured",
				storagePath,
			};
			if (json) logInfo(JSON.stringify(payload));
			else logError("No accounts configured.");
			return 1;
		}

		if (scope === "account") {
			if (accountIndex === null) {
				logError("internal: account scope without index");
				return 1;
			}
			if (accountIndex < 0 || accountIndex >= storage.accounts.length) {
				const message = `Account index out of range (1..${storage.accounts.length}): ${accountIndex + 1}`;
				if (json) {
					logInfo(JSON.stringify({ ok: false, error: message, storagePath }));
				} else {
					logError(message);
				}
				return 1;
			}
		}

		const targetIndexes =
			scope === "all"
				? storage.accounts.map((_, i) => i)
				: accountIndex !== null
					? [accountIndex]
					: [];
		const changes: ResetRateLimitsAccountChange[] = [];

		for (const index of targetIndexes) {
			const account = storage.accounts[index];
			if (!account) continue;
			const clearedRateLimitKeys: string[] = [];
			if (account.rateLimitResetTimes) {
				for (const [key, value] of Object.entries(account.rateLimitResetTimes)) {
					if (typeof value === "number" && value > now) {
						clearedRateLimitKeys.push(key);
					}
				}
			}
			const clearedCoolingDown =
				typeof account.coolingDownUntil === "number" && account.coolingDownUntil > now;
			if (clearedRateLimitKeys.length === 0 && !clearedCoolingDown) continue;
			changes.push({
				index,
				label: redactedResetRateLimitsLabel(account, index),
				clearedRateLimitKeys: clearedRateLimitKeys.map(redactedRateLimitKey),
				clearedCoolingDown,
			});
			if (!dryRun) {
				// Only delete the keys we reported (future-active resets) so callers who inspect
				// the JSON output can trust the report matches the action exactly. Past entries are
				// no-ops for `getMinWaitTimeForFamily` and are pruned naturally by
				// `clearExpiredRateLimits`.
				if (account.rateLimitResetTimes) {
					for (const key of clearedRateLimitKeys) {
						delete account.rateLimitResetTimes[key];
					}
				}
				if (clearedCoolingDown) {
					delete account.coolingDownUntil;
				}
			}
		}

		if (!dryRun && changes.length > 0) {
			if (!deps.saveAccounts) {
				const message =
					"reset-rate-limits requires writable account storage but saveAccounts dep was not provided";
				if (json) {
					logInfo(JSON.stringify({ ok: false, error: message, storagePath }));
				} else {
					logError(message);
				}
				return 1;
			}
			try {
				// Use saveAccountsWithRetry to absorb transient Windows EBUSY/EPERM contention,
				// matching every other saveAccounts call site in the codebase.
				await saveAccountsWithRetry(storage, deps.saveAccounts);
			} catch (error) {
				const code =
					error && typeof error === "object" && "code" in error
						? String((error as { code?: unknown }).code ?? "")
						: "";
				const message = code
					? `Failed to persist reset-rate-limits (${code}); rate-limit timers were not cleared.`
					: `Failed to persist reset-rate-limits: ${
							error instanceof Error ? error.message : String(error)
						}`;
				if (json) {
					logInfo(JSON.stringify({ ok: false, error: message, storagePath }));
				} else {
					logError(message);
				}
				return 1;
			}
		}

		if (json) {
			logInfo(
				JSON.stringify({
					ok: true,
					dryRun,
					scope,
					storagePath,
					accountsScanned: targetIndexes.length,
					accountsChanged: changes.length,
					changes,
					...(changes.length > 0 && !dryRun
						? { restartHint: RESET_RATE_LIMITS_RESTART_HINT }
						: {}),
				}),
			);
			return 0;
		}

		if (changes.length === 0) {
			logInfo(
				scope === "all"
					? "No accounts had active rate-limit or cooldown timers to clear."
					: `Account ${(accountIndex ?? 0) + 1} had no active rate-limit or cooldown timers to clear.`,
			);
			return 0;
		}

		logInfo(
			`${dryRun ? "Would clear" : "Cleared"} ${changes.length}/${targetIndexes.length} account(s):`,
		);
		for (const change of changes) {
			const parts: string[] = [];
			if (change.clearedRateLimitKeys.length > 0) {
				parts.push(`rate-limit keys: ${change.clearedRateLimitKeys.join(", ")}`);
			}
			if (change.clearedCoolingDown) parts.push("cooldown");
			logInfo(`  ${change.index + 1}. ${change.label} | ${parts.join(" | ")}`);
		}
		if (dryRun) {
			logInfo("(dry-run; no changes written)");
		} else {
			logInfo(`Note: ${RESET_RATE_LIMITS_RESTART_HINT}`);
		}
		return 0;
	} finally {
		deps.setStoragePath(previousStoragePath);
	}
}

function formatEnvOverride(): string {
	const raw = process.env.CODEX_MULTI_AUTH_RUNTIME_ROTATION_PROXY;
	if (raw === undefined || raw.trim().length === 0) return "none";
	const parsed = parseBooleanEnv(raw);
	if (parsed === undefined) return `invalid (${raw})`;
	return parsed ? "enabled" : "disabled";
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | null {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

const MAX_STATUS_FILE_BYTES = 1024 * 1024; // 1 MB sanity cap

function readAppRuntimeHelperStatusFile(
	statusPath: string,
): AppRuntimeHelperStatus | null {
	if (!existsSync(statusPath)) return null;
	try {
		const stat = statSync(statusPath);
		if (stat.size > MAX_STATUS_FILE_BYTES) return null;
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(readFileSync(statusPath, "utf8")) as unknown;
		if (!isRecord(parsed)) return null;
		return {
			state: readOptionalString(parsed, "state"),
			kind: readOptionalString(parsed, "kind"),
			pid: readRuntimeHelperPid(parsed.pid),
			startedAt: readOptionalNumber(parsed, "startedAt"),
			idleExpiresAt: readOptionalNumber(parsed, "idleExpiresAt"),
			totalRequests: readOptionalNumber(parsed, "totalRequests"),
			rotations: readOptionalNumber(parsed, "rotations"),
			lastAccountIndex: readOptionalNumber(parsed, "lastAccountIndex"),
			lastAccountLabel: readOptionalString(parsed, "lastAccountLabel"),
			lastAccountEmail: null,
			lastAccountId: readOptionalString(parsed, "lastAccountId"),
			lastAccountUpdatedAt: readOptionalNumber(parsed, "lastAccountUpdatedAt"),
			updatedAt: readOptionalNumber(parsed, "updatedAt"),
		};
	} catch {
		return null;
	}
}

// One directory scan feeds both the status line and the live-helper count so
// the two cannot observe different moments; path discovery is shared with
// every other reader via listRuntimeHelperStatusPaths in runtime-constants.
function readAppRuntimeHelperStatuses(): AppRuntimeHelperStatus[] {
	const multiAuthDir = getCodexMultiAuthDir();
	let entries: string[] = [];
	try {
		entries = readdirSync(multiAuthDir);
	} catch {
		entries = [];
	}
	return listRuntimeHelperStatusPaths(multiAuthDir, entries)
		.map(readAppRuntimeHelperStatusFile)
		.filter(
			(status): status is AppRuntimeHelperStatus =>
				status !== null && status.kind === "codex-app-runtime-rotation-helper",
		);
}

function readAppRuntimeHelperStatus(
	now: number = Date.now(),
): AppRuntimeHelperStatus | null {
	return selectRuntimeHelperStatus(readAppRuntimeHelperStatuses(), now);
}

function formatHelperLastAccount(status: AppRuntimeHelperStatus): string | null {
	if (status.lastAccountLabel && !status.lastAccountLabel.includes("@")) {
		return status.lastAccountLabel;
	}
	if (status.lastAccountId) {
		return status.lastAccountIndex !== null
			? `Account ${status.lastAccountIndex + 1} (${status.lastAccountId})`
			: status.lastAccountId;
	}
	if (status.lastAccountIndex !== null) {
		return `Account ${status.lastAccountIndex + 1}`;
	}
	return null;
}

function formatAppRuntimeHelperStatus(
	now: number,
	status = readAppRuntimeHelperStatus(now),
	liveHelperCount = status ? 1 : 0,
): string {
	if (!status) return "Codex app helper: not running";
	if (status.kind !== "codex-app-runtime-rotation-helper") {
		return "Codex app helper: not running";
	}
	// Only "running" is running: "stopped", "idle-timeout", "max-lifetime",
	// "owner-gone", "error", and anything a future helper invents are all
	// terminal, and a live kill(pid, 0) on a terminal record proves nothing —
	// the PID may be recycled, which is the exact gate this fix stopped
	// trusting. `isLiveRuntimeHelper` folds both conditions together, and is
	// the same predicate the selection above and the account marker below use.
	if (!isLiveRuntimeHelper(status, now)) {
		return "Codex app helper: not running";
	}
	const parts = [`running${status.pid ? ` pid=${status.pid}` : ""}`];
	if (status.totalRequests !== null) parts.push(`requests=${status.totalRequests}`);
	if (status.rotations !== null) parts.push(`rotations=${status.rotations}`);
	const lastAccount = formatHelperLastAccount(status);
	if (lastAccount) parts.push(`lastAccount=${lastAccount}`);
	if (status.idleExpiresAt !== null && status.idleExpiresAt > now) {
		parts.push(`idle-expires=${formatWaitTime(status.idleExpiresAt - now)}`);
	}
	// The line shows the most recently active helper; with per-account
	// app-servers several can be live at once, so say so instead of implying
	// this one is the only one.
	if (liveHelperCount > 1) {
		parts.push(`(+${liveHelperCount - 1} more running)`);
	}
	return `Codex app helper: ${parts.join(", ")}`;
}

function shouldAutoBindCodexApp(env: NodeJS.ProcessEnv = process.env): boolean {
	const override = (env.CODEX_MULTI_AUTH_APP_BIND_INSTALL ?? "1")
		.trim()
		.toLowerCase();
	return !new Set(["0", "false", "no"]).has(override);
}

async function printCodexAppBindStatus(
	deps: RotationCommandDeps,
): Promise<AppBindStatus | null> {
	const logInfo = deps.logInfo ?? console.log;
	if (!deps.getCodexAppBindStatus) {
		logInfo("Codex app bind: unavailable");
		return null;
	}
	try {
		const status = await deps.getCodexAppBindStatus();
		logInfo(formatAppBindStatus(status));
		return status;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logInfo(`Codex app bind: unavailable (${message})`);
		return null;
	}
}

async function printRotationStatus(deps: RotationCommandDeps): Promise<number> {
	const logInfo = deps.logInfo ?? console.log;
	const previousStoragePath = deps.getStoragePath();
	let config!: PluginConfig;
	let enabled!: boolean;
	let storage!: LoadedStorage;
	let storagePath!: string | null;
	const now = deps.getNow?.() ?? Date.now();
	try {
		// Rotation status reports the shared Codex account pool, not a project-scoped override.
		deps.setStoragePath(null);
		config = deps.loadPluginConfig();
		const envOverride = parseBooleanEnv(process.env.CODEX_MULTI_AUTH_RUNTIME_ROTATION_PROXY);
		enabled = envOverride ?? deps.getCodexRuntimeRotationProxy(config);
		storage = await deps.loadAccounts();
		storagePath = deps.getStoragePath();
	} finally {
		deps.setStoragePath(previousStoragePath);
	}

	logInfo(`Runtime rotation proxy: ${enabled ? "enabled" : "disabled"}`);
	logInfo(
		`Stored setting: ${config.codexRuntimeRotationProxy === true ? "enabled" : "disabled"}`,
	);
	logInfo(`Env override: ${formatEnvOverride()}`);
	// One scan and one selection feed the status line, the live count and the
	// account marker below. Selecting twice re-ran the liveness probes at a
	// later instant, so the helper named on the line and the helper whose
	// account is marked `current` could be different processes (#667).
	const helperStatuses = readAppRuntimeHelperStatuses();
	const selectedHelperStatus = selectRuntimeHelperStatus(helperStatuses, now);
	logInfo(
		formatAppRuntimeHelperStatus(
			now,
			selectedHelperStatus,
			liveRuntimeHelpers(helperStatuses, now).length,
		),
	);
	const appBindStatus = await printCodexAppBindStatus(deps);
	logInfo(`Storage: ${storagePath}`);

	if (!storage || storage.accounts.length === 0) {
		logInfo("Accounts: none configured");
		return 0;
	}

	const activeIndex = deps.resolveActiveIndex(storage);
	const [runtimeSnapshot, quotaCache] = await Promise.all([
		deps.loadRuntimeObservabilitySnapshot
			? deps.loadRuntimeObservabilitySnapshot().catch(() => null)
			: Promise.resolve(null),
		deps.loadQuotaCache
			? deps.loadQuotaCache().catch(() => null)
			: Promise.resolve(null),
	]);
	const runtimeCurrent = resolveRuntimeCurrentAccount(
		storage,
		{
			runtimeSnapshot,
			appBindStatus: appBindStatus?.running ? appBindStatus.router : null,
			appHelperStatus: appRuntimeHelperStatusToRuntimeSignal(
				selectedHelperStatus,
				now,
			),
		},
		{ now },
	);
	logInfo(`Accounts: ${storage.accounts.length}`);
	for (let index = 0; index < storage.accounts.length; index += 1) {
		const account = storage.accounts[index];
		if (!account) continue;
		const markers: string[] = [];
		markers.push(...resolveAccountCurrentMarkers(index, activeIndex, runtimeCurrent));
		if (account.enabled === false) markers.push("disabled");
		const cooldown = formatCooldown(account, now);
		if (cooldown) markers.push(`cooldown:${cooldown}`);
		const rateLimitResetTimes = Object.values(selectedQuotaLimits(account))
			.filter((value): value is number => typeof value === "number")
			.filter((value) => value > now);
		if (rateLimitResetTimes.length > 0) {
			const waitMs = Math.min(...rateLimitResetTimes) - now;
			markers.push(`rate-limited:${formatWaitTime(waitMs)}`);
		}
		const quotaEntry = findQuotaCacheEntryForAccount(
			quotaCache,
			account,
			storage.accounts,
		);
		if (
			quotaEntry?.status === 429 &&
			!markers.some((marker) => isRateLimitedMarker(marker))
		) {
			markers.push("rate-limited");
		}
		if (isQuotaCacheEntryExhausted(quotaEntry, now)) {
			markers.push("quota-exhausted");
		}
		const markerLabel = markers.length > 0 ? ` [${markers.join(", ")}]` : "";
		logInfo(`${index + 1}. ${formatAccountLabel(account, index)}${markerLabel}`);
	}

	return 0;
}

export async function runRotationCommand(
	args: string[],
	deps: RotationCommandDeps,
): Promise<number> {
	const logInfo = deps.logInfo ?? console.log;
	const logError = deps.logError ?? console.error;
	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "status") {
		if (rest.length > 0) {
			logError(`Unknown rotation status option: ${rest[0]}`);
			return 1;
		}
		return printRotationStatus(deps);
	}
	if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		printRotationUsage(logInfo);
		return 0;
	}
	if (subcommand === "reset-rate-limits") {
		return runResetRateLimits(rest, deps);
	}
	if (subcommand === "reset-runtime") {
		return runResetRuntime(rest, deps);
	}
	if (subcommand === "bind-app") {
		if (!deps.bindCodexApp) {
			logError("Codex app bind is unavailable in this build.");
			return 1;
		}
		const options: AppBindOptions = {};
		let catalogIndex: number | undefined;
		for (let i = 0;i < rest.length;i += 1) {
			const arg = rest[i];
			if ((arg === "--upstream" || arg === "--no-upstream") && options.upstreamBaseUrl !== undefined) {
				logError("Choose one app bind upstream.");
				return 1;
			}
			if (arg === "--upstream") {
				const value = rest[++i] ?? "";
				try {
					options.upstreamBaseUrl = normalizeAppBindUpstreamBaseUrl(value);
				} catch (error) {
					logError(error instanceof Error ? error.message : String(error));
					return 1;
				}
			} else if (arg === "--no-upstream") {
				options.upstreamBaseUrl = null;
			} else if (arg === "--native" || arg === "--custom-provider") {
				if (options.nativeOpenai !== undefined) {
					logError("Choose one app bind mode.");
					return 1;
				}
				options.nativeOpenai = arg === "--native";
			} else if (arg === "--catalog-account" && catalogIndex === undefined) {
				const value = rest[++i] ?? "";
				if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
					logError("Catalog account must be a positive account index.");
					return 1;
				}
				catalogIndex = Number(value) - 1;
			} else {
				logError(`Unknown app bind option: ${arg}`);
				return 1;
			}
		}
		if (catalogIndex !== undefined) {
			if (options.nativeOpenai !== true) {
				logError("--catalog-account requires --native.");
				return 1;
			}
			const previousStoragePath = deps.getStoragePath();
            deps.setStoragePath(null);
            let catalogStorage: Awaited<ReturnType<typeof deps.loadAccounts>>;
            try { catalogStorage = await deps.loadAccounts(); }
            finally { deps.setStoragePath(previousStoragePath); }
            const account = catalogStorage?.accounts[catalogIndex];
			if (!account?.email || !account.accountId || account.enabled === false) {
				logError("Catalog account must be an enabled account with an email and account ID.");
				return 1;
			}
			options.catalogAccount = { email: account.email, accountId: account.accountId };
		}
		const result = rest.length ? await deps.bindCodexApp(options) : await deps.bindCodexApp();
		logInfo(result.message);
		logInfo(formatAppBindStatus(result.status));
		reportCustomProviderThreadHint(result, logInfo);
		if (result.warnings?.length) {
			logError("Codex app bind completed with warnings:");
			reportAppBindWarnings(result.warnings, logError);
		}
		return 0;
	}
	if (rest.length > 0) {
		logError(`Unknown rotation option: ${rest[0]}`);
		return 1;
	}
	if (subcommand === "enable") {
		await deps.savePluginConfig({ codexRuntimeRotationProxy: true });
		logInfo("Runtime rotation proxy enabled.");
		logInfo("New Codex sessions will route Responses traffic through the localhost proxy.");
		if (deps.bindCodexApp && shouldAutoBindCodexApp()) {
			try {
				const result = await deps.bindCodexApp();
				logInfo(result.message);
				logInfo(formatAppBindStatus(result.status));
				reportCustomProviderThreadHint(result, logInfo);
				if (result.warnings?.length) {
					logError("Codex app bind completed with warnings:");
					reportAppBindWarnings(result.warnings, logError);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logError(`Codex app bind failed: ${message}`);
				logInfo("Wrapper-launched CLI and app sessions still use runtime rotation.");
			}
		}
		return 0;
	}
	if (subcommand === "disable") {
		await deps.savePluginConfig({ codexRuntimeRotationProxy: false });
		logInfo("Runtime rotation proxy disabled.");
		if (deps.unbindCodexApp) {
			try {
				const result = await deps.unbindCodexApp();
				logInfo(result.message);
				logInfo(formatAppBindStatus(result.status));
				if (result.warnings?.length) {
					logError("Codex app unbind completed with warnings:");
					reportAppBindWarnings(result.warnings, logError);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logError(`Codex app unbind failed: ${message}`);
				return 1;
			}
		}
		return 0;
	}
	if (subcommand === "unbind-app") {
		if (!deps.unbindCodexApp) {
			logError("Codex app bind is unavailable in this build.");
			return 1;
		}
		const result = await deps.unbindCodexApp();
		logInfo(result.message);
		logInfo(formatAppBindStatus(result.status));
		if (result.warnings?.length) {
			logError("Codex app unbind completed with warnings:");
			reportAppBindWarnings(result.warnings, logError);
		}
		return 0;
	}

	logError(`Unknown rotation command: ${subcommand}`);
	printRotationUsage(logInfo);
	return 1;
}
