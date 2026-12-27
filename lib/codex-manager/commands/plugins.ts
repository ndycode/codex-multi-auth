import {
	getActiveCodexAccountFingerprint,
	installCodexCliPlugin,
	listCodexCliPlugins,
	planPluginSync,
	type CodexPluginAuthRequirement,
	type CodexPluginCatalog,
	type CodexPluginEntry,
	type CodexPluginInstallResult,
} from "../../codex-cli/plugins.js";
import {
	addPluginsToSyncStore,
	getPluginSyncStorePath,
	loadPluginSyncStore,
	normalizePluginId,
	removePluginsFromSyncStore,
	replacePluginsInSyncStore,
	type PluginSyncStore,
} from "../../plugin-sync-store.js";
import { confirm } from "../../ui/confirm.js";

export interface PluginsCommandDeps {
	getStorePath?: () => string;
	loadStore?: () => Promise<PluginSyncStore>;
	addToStore?: (
		pluginIds: readonly string[],
	) => Promise<{ store: PluginSyncStore; added: string[] }>;
	removeFromStore?: (
		pluginIds: readonly string[],
	) => Promise<{ store: PluginSyncStore; removed: string[] }>;
	replaceStore?: (pluginIds: readonly string[]) => Promise<PluginSyncStore>;
	listCliPlugins?: () => Promise<CodexPluginCatalog>;
	installCliPlugin?: (
		pluginId: string,
		entry?: CodexPluginEntry,
	) => Promise<CodexPluginInstallResult>;
	getAccountFingerprint?: () => Promise<string>;
	confirmInstall?: (message: string) => Promise<boolean>;
	isInteractive?: () => boolean;
	logInfo?: (message: string) => void;
	logError?: (message: string) => void;
}

function printPluginsUsage(logInfo: (message: string) => void): void {
	logInfo(
		[
			"Usage:",
			"  codex-multi-auth plugins capture [--replace] [--json]",
			"  codex-multi-auth plugins list [--json]",
			"  codex-multi-auth plugins add <plugin@marketplace...> [--json]",
			"  codex-multi-auth plugins remove <plugin@marketplace...> [--json]",
			"  codex-multi-auth plugins sync [--dry-run|-n] [--yes|-y] [--plugin <plugin@marketplace>] [--json]",
			"",
			"Behavior:",
			"  - Opt-in only: never modifies plugins automatically on account switch",
			"  - Installs missing plugins through the official Codex CLI (`codex plugin add`)",
			"  - Respects each account's marketplace access and leaves existing plugins in place",
			"  - Reports installed plugins or connections that require separate authorization",
		].join("\n"),
	);
}

function parseJsonFlag(args: string[]): {
	json: boolean;
	rest: string[];
	unknownFlag?: string;
} {
	let json = false;
	const rest: string[] = [];
	for (const arg of args) {
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg.startsWith("-")) {
			return { json, rest, unknownFlag: arg };
		}
		rest.push(arg);
	}
	return { json, rest };
}

function validateSelectors(
	rawSelectors: readonly string[],
): { valid: string[]; invalid: string[] } {
	const valid: string[] = [];
	const invalid: string[] = [];
	for (const raw of rawSelectors) {
		const normalized = normalizePluginId(raw);
		if (normalized) {
			valid.push(normalized);
		} else {
			invalid.push(raw);
		}
	}
	return { valid, invalid };
}

function formatAuthRequirementLine(req: CodexPluginAuthRequirement): string {
	const policySuffix = req.authPolicy ? ` (${req.authPolicy})` : "";
	if (req.connections.length === 0) {
		return `  - ${req.pluginId}${policySuffix}: ${req.reason}`;
	}
	const connectionLabels = req.connections.map((conn) =>
		conn.authUrl ? `${conn.name} (${conn.authUrl})` : conn.name,
	);
	return `  - ${req.pluginId}${policySuffix}: ${req.reason} [${connectionLabels.join(", ")}]`;
}

async function handleListSubcommand(
	args: string[],
	deps: Required<Pick<PluginsCommandDeps, "getStorePath" | "loadStore" | "logInfo" | "logError">>,
): Promise<number> {
	const parsed = parseJsonFlag(args);
	if (parsed.unknownFlag) {
		deps.logError(`Unknown plugins list option: ${parsed.unknownFlag}`);
		return 1;
	}
	if (parsed.rest.length > 0) {
		deps.logError(`Unexpected argument for plugins list: ${parsed.rest[0]}`);
		return 1;
	}
	let store: PluginSyncStore;
	try {
		store = await deps.loadStore();
	} catch (error) {
		deps.logError(
			`Failed to read plugin sync list: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}
	if (parsed.json) {
		deps.logInfo(
			JSON.stringify(
				{
					command: "plugins",
					subcommand: "list",
					storePath: deps.getStorePath(),
					plugins: store.plugins,
					updatedAt: store.updatedAt,
				},
				null,
				2,
			),
		);
		return 0;
	}
	if (store.plugins.length === 0) {
		deps.logInfo(
			"No plugins are in your sync list yet. Run `codex-multi-auth plugins capture` on an account with your preferred plugins, or `codex-multi-auth plugins add <plugin@marketplace>`.",
		);
		return 0;
	}
	deps.logInfo(`Selected plugins for sync (${store.plugins.length}):`);
	for (const pluginId of store.plugins) {
		deps.logInfo(`  - ${pluginId}`);
	}
	return 0;
}

async function handleCaptureSubcommand(
	args: string[],
	deps: Required<
		Pick<
			PluginsCommandDeps,
			| "getStorePath"
			| "addToStore"
			| "replaceStore"
			| "listCliPlugins"
			| "logInfo"
			| "logError"
		>
	>,
): Promise<number> {
	let json = false;
	let replace = false;
	for (const arg of args) {
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--replace") {
			replace = true;
			continue;
		}
		deps.logError(`Unknown plugins capture option: ${arg}`);
		return 1;
	}

	let catalog: CodexPluginCatalog;
	try {
		catalog = await deps.listCliPlugins();
	} catch (error) {
		deps.logError(
			`Failed to read installed plugins from official Codex CLI: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}

	const installedIds = catalog.installed.map((entry) => entry.pluginId);
	let store: PluginSyncStore;
	let added: string[];
	try {
		if (replace) {
			store = await deps.replaceStore(installedIds);
			added = store.plugins;
		} else {
			const result = await deps.addToStore(installedIds);
			store = result.store;
			added = result.added;
		}
	} catch (error) {
		deps.logError(
			`Failed to update plugin sync list: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}

	if (json) {
		deps.logInfo(
			JSON.stringify(
				{
					command: "plugins",
					subcommand: "capture",
					mode: replace ? "replace" : "merge",
					storePath: deps.getStorePath(),
					captured: installedIds,
					added,
					plugins: store.plugins,
				},
				null,
				2,
			),
		);
		return 0;
	}

	if (installedIds.length === 0) {
		deps.logInfo(
			replace
				? "Current account has no installed plugins. Cleared the saved plugin sync list."
				: `Current account has no installed plugins. Sync list unchanged (${store.plugins.length} saved).`,
		);
		return 0;
	}

	deps.logInfo(
		replace
			? `Replaced plugin sync list with ${store.plugins.length} installed plugin(s) from the current account.`
			: `Captured ${installedIds.length} installed plugin(s) (${added.length} newly added, ${store.plugins.length} total in sync list).`,
	);
	return 0;
}

async function handleAddSubcommand(
	args: string[],
	deps: Required<
		Pick<PluginsCommandDeps, "getStorePath" | "addToStore" | "logInfo" | "logError">
	>,
): Promise<number> {
	const parsed = parseJsonFlag(args);
	if (parsed.unknownFlag) {
		deps.logError(`Unknown plugins add option: ${parsed.unknownFlag}`);
		return 1;
	}
	if (parsed.rest.length === 0) {
		deps.logError(
			"Missing plugin selector. Usage: codex-multi-auth plugins add <plugin@marketplace...>",
		);
		return 1;
	}
	const { valid, invalid } = validateSelectors(parsed.rest);
	if (invalid.length > 0) {
		deps.logError(
			`Invalid plugin selector(s): ${invalid.join(", ")}. Expected format: <plugin>@<marketplace>.`,
		);
		return 1;
	}
	let store: PluginSyncStore;
	let added: string[];
	try {
		({ store, added } = await deps.addToStore(valid));
	} catch (error) {
		deps.logError(
			`Failed to update plugin sync list: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}
	if (parsed.json) {
		deps.logInfo(
			JSON.stringify(
				{
					command: "plugins",
					subcommand: "add",
					storePath: deps.getStorePath(),
					added,
					plugins: store.plugins,
				},
				null,
				2,
			),
		);
		return 0;
	}
	deps.logInfo(
		`Saved ${added.length} new plugin(s) to sync list (${store.plugins.length} total).`,
	);
	return 0;
}

async function handleRemoveSubcommand(
	args: string[],
	deps: Required<
		Pick<
			PluginsCommandDeps,
			"getStorePath" | "removeFromStore" | "logInfo" | "logError"
		>
	>,
): Promise<number> {
	const parsed = parseJsonFlag(args);
	if (parsed.unknownFlag) {
		deps.logError(`Unknown plugins remove option: ${parsed.unknownFlag}`);
		return 1;
	}
	if (parsed.rest.length === 0) {
		deps.logError(
			"Missing plugin selector. Usage: codex-multi-auth plugins remove <plugin@marketplace...>",
		);
		return 1;
	}
	const { valid, invalid } = validateSelectors(parsed.rest);
	if (invalid.length > 0) {
		deps.logError(
			`Invalid plugin selector(s): ${invalid.join(", ")}. Expected format: <plugin>@<marketplace>.`,
		);
		return 1;
	}
	let store: PluginSyncStore;
	let removed: string[];
	try {
		({ store, removed } = await deps.removeFromStore(valid));
	} catch (error) {
		deps.logError(
			`Failed to update plugin sync list: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}
	if (parsed.json) {
		deps.logInfo(
			JSON.stringify(
				{
					command: "plugins",
					subcommand: "remove",
					storePath: deps.getStorePath(),
					removed,
					plugins: store.plugins,
				},
				null,
				2,
			),
		);
		return 0;
	}
	deps.logInfo(
		`Removed ${removed.length} plugin(s) from sync list (${store.plugins.length} remaining). Installed Codex plugins were not changed.`,
	);
	return 0;
}

interface ParsedSyncOptions {
	dryRun: boolean;
	yes: boolean;
	json: boolean;
	explicitPlugins: string[];
}

function parseSyncArgs(
	args: string[],
): { ok: true; options: ParsedSyncOptions } | { ok: false; message: string } {
	const options: ParsedSyncOptions = {
		dryRun: false,
		yes: false,
		json: false,
		explicitPlugins: [],
	};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!arg) continue;
		if (arg === "--dry-run" || arg === "-n") {
			options.dryRun = true;
			continue;
		}
		if (arg === "--yes" || arg === "-y") {
			options.yes = true;
			continue;
		}
		if (arg === "--json" || arg === "-j") {
			options.json = true;
			continue;
		}
		if (arg === "--plugin" || arg.startsWith("--plugin=")) {
			const value =
				arg === "--plugin" ? args[++i] : arg.slice("--plugin=".length);
			const normalized = value ? normalizePluginId(value) : null;
			if (!normalized) {
				return {
					ok: false,
					message: `Invalid value for --plugin: ${value ?? "(missing)"}. Expected format: <plugin>@<marketplace>.`,
				};
			}
			options.explicitPlugins.push(normalized);
			continue;
		}
		return {
			ok: false,
			message: `Unknown plugins sync option: ${arg}`,
		};
	}
	return { ok: true, options };
}

async function handleSyncSubcommand(
	args: string[],
	deps: Required<
		Pick<
			PluginsCommandDeps,
			| "getStorePath"
			| "loadStore"
			| "listCliPlugins"
			| "installCliPlugin"
			| "getAccountFingerprint"
			| "confirmInstall"
			| "isInteractive"
			| "logInfo"
			| "logError"
		>
	>,
): Promise<number> {
	const parsed = parseSyncArgs(args);
	if (!parsed.ok) {
		deps.logError(parsed.message);
		return 1;
	}
	const { dryRun, yes, json, explicitPlugins } = parsed.options;
	const desiredSource =
		explicitPlugins.length > 0 ? "cli" : "store";
	let desired: string[];
	if (explicitPlugins.length > 0) {
		desired = explicitPlugins;
	} else {
		try {
			desired = (await deps.loadStore()).plugins;
		} catch (error) {
			deps.logError(
				`Failed to read plugin sync list: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return 1;
		}
	}

	if (desired.length === 0) {
		if (json) {
			deps.logInfo(
				JSON.stringify(
					{
						command: "plugins",
						subcommand: "sync",
						source: desiredSource,
						dryRun,
						applied: false,
						desired: [],
						alreadyInstalled: [],
						installable: [],
						unavailable: [],
						preservedExisting: [],
						installed: [],
						failed: [],
						authRequired: [],
					},
					null,
					2,
				),
			);
			return 0;
		}
		deps.logInfo(
			"No plugins are selected for sync. Run `codex-multi-auth plugins capture` on a configured account, `codex-multi-auth plugins add <plugin@marketplace>`, or pass `--plugin <plugin@marketplace>`.",
		);
		return 0;
	}

	let initialAccountFingerprint: string;
	try {
		initialAccountFingerprint = await deps.getAccountFingerprint();
	} catch (error) {
		deps.logError(
			`Failed to read active Codex account state: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}

	let catalog: CodexPluginCatalog;
	try {
		catalog = await deps.listCliPlugins();
	} catch (error) {
		deps.logError(
			`Failed to query official Codex CLI plugins: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}

	const plan = planPluginSync(desired, catalog);
	const emitJson = (extra: {
		applied: boolean;
		cancelled?: boolean;
		accountChanged?: boolean;
		accountCheckError?: string;
		actionRequired?: string;
		installed: CodexPluginInstallResult[];
		failed: CodexPluginInstallResult[];
		authRequired: CodexPluginAuthRequirement[];
	}) => {
		deps.logInfo(
			JSON.stringify(
				{
					command: "plugins",
					subcommand: "sync",
					source: desiredSource,
					storePath: deps.getStorePath(),
					dryRun,
					applied: extra.applied,
					...(extra.cancelled ? { cancelled: true } : {}),
					...(extra.accountChanged ? { accountChanged: true } : {}),
					...(extra.accountCheckError
						? { accountCheckError: extra.accountCheckError }
						: {}),
					...(extra.actionRequired
						? { actionRequired: extra.actionRequired }
						: {}),
					desired: plan.desired,
					alreadyInstalled: plan.alreadyInstalled.map((item) => item.pluginId),
					installable: plan.installable.map((item) => ({
						pluginId: item.pluginId,
						authPolicy: item.entry.authPolicy ?? null,
					})),
					unavailable: plan.unavailable.map((item) => ({
						pluginId: item.pluginId,
						reason: item.reason,
					})),
					preservedExisting: plan.preservedExisting.map(
						(entry) => entry.pluginId,
					),
					installed: extra.installed.map((item) => ({
						pluginId: item.pluginId,
						version: item.version ?? null,
						installedPath: item.installedPath ?? null,
					})),
					failed: extra.failed.map((item) => ({
						pluginId: item.pluginId,
						error: item.error ?? "Install failed",
					})),
					authRequired: extra.authRequired,
				},
				null,
				2,
			),
		);
	};

	if (plan.installable.length === 0) {
		if (json) {
			emitJson({
				applied: false,
				installed: [],
				failed: [],
				authRequired: [],
			});
			return 0;
		}
		deps.logInfo(
			`No missing installable plugins found (${plan.alreadyInstalled.length} already installed, ${plan.unavailable.length} unavailable for this account, ${plan.preservedExisting.length} existing plugin(s) left in place).`,
		);
		if (plan.unavailable.length > 0) {
			deps.logInfo("Unavailable on this account:");
			for (const item of plan.unavailable) {
				const reasonText =
					item.reason === "install_policy_not_available"
						? "install policy is NOT_AVAILABLE"
						: "not available in this account's marketplaces";
				deps.logInfo(`  - ${item.pluginId} (${reasonText})`);
			}
		}
		return 0;
	}

	if (dryRun) {
		if (json) {
			emitJson({
				applied: false,
				installed: [],
				failed: [],
				authRequired: [],
			});
			return 0;
		}
		deps.logInfo(
			`Dry run: ${plan.installable.length} plugin(s) would be installed through the official Codex CLI (${plan.alreadyInstalled.length} already installed, ${plan.unavailable.length} unavailable, ${plan.preservedExisting.length} existing left in place):`,
		);
		for (const item of plan.installable) {
			const authHint =
				item.entry.authPolicy && item.entry.authPolicy !== "NONE"
					? ` [auth: ${item.entry.authPolicy}]`
					: "";
			deps.logInfo(`  + ${item.pluginId}${authHint}`);
		}
		if (plan.unavailable.length > 0) {
			deps.logInfo("Skipped (unavailable on this account):");
			for (const item of plan.unavailable) {
				deps.logInfo(`  - ${item.pluginId}`);
			}
		}
		return 0;
	}

	if (!yes) {
		if (json) {
			emitJson({
				applied: false,
				actionRequired: "pass_yes_to_install",
				installed: [],
				failed: [],
				authRequired: [],
			});
			return 0;
		}
		if (!deps.isInteractive()) {
			deps.logInfo(
				`Found ${plan.installable.length} missing installable plugin(s). Re-run with --yes to install non-interactively, or --dry-run to preview:`,
			);
			for (const item of plan.installable) {
				deps.logInfo(`  + ${item.pluginId}`);
			}
			if (plan.unavailable.length > 0) {
				deps.logInfo("Skipped (unavailable on this account):");
				for (const item of plan.unavailable) {
					deps.logInfo(`  - ${item.pluginId}`);
				}
			}
			return 0;
		}
		deps.logInfo(
			`Missing plugins available for this account (${plan.installable.length}):`,
		);
		for (const item of plan.installable) {
			deps.logInfo(`  + ${item.pluginId}`);
		}
		if (plan.unavailable.length > 0) {
			deps.logInfo(
				`Skipped (unavailable for this account): ${plan.unavailable.length}`,
			);
		}
		const confirmed = await deps.confirmInstall(
			`Install ${plan.installable.length} missing plugin(s) through the official Codex CLI?`,
		);
		if (!confirmed) {
			deps.logInfo("Plugin sync cancelled. No plugins were installed.");
			return 0;
		}
	}

	const installed: CodexPluginInstallResult[] = [];
	const failed: CodexPluginInstallResult[] = [];
	const authRequired: CodexPluginAuthRequirement[] = [];
	let accountChanged = false;
	let accountCheckError: string | undefined;

	const checkAccountUnchanged = async (): Promise<boolean> => {
		try {
			const currentFingerprint = await deps.getAccountFingerprint();
			if (currentFingerprint !== initialAccountFingerprint) {
				accountChanged = true;
				return false;
			}
			return true;
		} catch (error) {
			accountCheckError =
				error instanceof Error ? error.message : String(error);
			return false;
		}
	};

	if (await checkAccountUnchanged()) {
		for (const item of plan.installable) {
			if (!(await checkAccountUnchanged())) {
				break;
			}
			const result = await deps.installCliPlugin(item.pluginId, item.entry);
			if (result.ok) {
				installed.push(result);
				if (result.authRequirement) {
					authRequired.push(result.authRequirement);
				}
			} else {
				failed.push(result);
			}
		}
	}

	if (json) {
		emitJson({
			applied: installed.length > 0 || failed.length > 0,
			accountChanged,
			accountCheckError,
			installed,
			failed,
			authRequired,
		});
		return accountChanged || accountCheckError || failed.length > 0 ? 1 : 0;
	}

	if (accountChanged || accountCheckError) {
		if (accountChanged) {
			deps.logError(
				`Active Codex account changed during plugin sync (${installed.length} installed before aborting). Re-run \`codex-multi-auth plugins sync\` to plan against the new account.`,
			);
		} else {
			deps.logError(
				`Failed to verify active Codex account during plugin sync (${installed.length} installed before aborting): ${accountCheckError}`,
			);
		}
		if (installed.length > 0) {
			deps.logInfo("Installed before aborting:");
			for (const item of installed) {
				deps.logInfo(`  + ${item.pluginId}`);
			}
		}
		if (authRequired.length > 0) {
			deps.logInfo("Connections requiring separate authorization:");
			for (const req of authRequired) {
				deps.logInfo(formatAuthRequirementLine(req));
			}
		}
		if (failed.length > 0) {
			deps.logError("Failed to install:");
			for (const item of failed) {
				deps.logError(
					`  x ${item.pluginId}: ${item.error ?? "Install failed"}`,
				);
			}
		}
		return 1;
	}

	deps.logInfo(
		`Plugin sync complete: ${installed.length} installed, ${plan.alreadyInstalled.length} already installed, ${plan.unavailable.length} unavailable, ${failed.length} failed (${plan.preservedExisting.length} existing plugin(s) left in place).`,
	);
	if (installed.length > 0) {
		deps.logInfo("Installed:");
		for (const item of installed) {
			deps.logInfo(`  + ${item.pluginId}`);
		}
	}
	if (plan.unavailable.length > 0) {
		deps.logInfo("Skipped (unavailable on this account):");
		for (const item of plan.unavailable) {
			const reasonText =
				item.reason === "install_policy_not_available"
					? "install policy is NOT_AVAILABLE"
					: "not available in this account's marketplaces";
			deps.logInfo(`  - ${item.pluginId} (${reasonText})`);
		}
	}
	if (authRequired.length > 0) {
		deps.logInfo("Connections requiring separate authorization:");
		for (const req of authRequired) {
			deps.logInfo(formatAuthRequirementLine(req));
		}
	}
	if (failed.length > 0) {
		deps.logError("Failed to install:");
		for (const item of failed) {
			deps.logError(`  x ${item.pluginId}: ${item.error ?? "Install failed"}`);
		}
	}
	return failed.length > 0 ? 1 : 0;
}

export async function runPluginsCommand(
	args: string[],
	deps: PluginsCommandDeps = {},
): Promise<number> {
	const resolvedDeps = {
		getStorePath: deps.getStorePath ?? getPluginSyncStorePath,
		loadStore:
			deps.loadStore ??
			(() => loadPluginSyncStore(undefined, { strict: true })),
		addToStore: deps.addToStore ?? ((ids: readonly string[]) => addPluginsToSyncStore(ids)),
		removeFromStore:
			deps.removeFromStore ?? ((ids: readonly string[]) => removePluginsFromSyncStore(ids)),
		replaceStore:
			deps.replaceStore ?? ((ids: readonly string[]) => replacePluginsInSyncStore(ids)),
		listCliPlugins: deps.listCliPlugins ?? (() => listCodexCliPlugins()),
		installCliPlugin:
			deps.installCliPlugin ??
			((pluginId: string, entry?: CodexPluginEntry) =>
				installCodexCliPlugin(pluginId, entry)),
		getAccountFingerprint:
			deps.getAccountFingerprint ?? (() => getActiveCodexAccountFingerprint()),
		confirmInstall:
			deps.confirmInstall ?? ((message: string) => confirm(message, true)),
		isInteractive:
			deps.isInteractive ??
			(() => Boolean(process.stdin.isTTY && process.stdout.isTTY)),
		logInfo: deps.logInfo ?? console.log,
		logError: deps.logError ?? console.error,
	};

	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		printPluginsUsage(resolvedDeps.logInfo);
		return 0;
	}
	if (rest.includes("--help") || rest.includes("-h")) {
		printPluginsUsage(resolvedDeps.logInfo);
		return 0;
	}

	switch (subcommand) {
		case "list":
			return handleListSubcommand(rest, resolvedDeps);
		case "capture":
			return handleCaptureSubcommand(rest, resolvedDeps);
		case "add":
			return handleAddSubcommand(rest, resolvedDeps);
		case "remove":
			return handleRemoveSubcommand(rest, resolvedDeps);
		case "sync":
			return handleSyncSubcommand(rest, resolvedDeps);
		default:
			resolvedDeps.logError(`Unknown plugins subcommand: ${subcommand}`);
			printPluginsUsage(resolvedDeps.logInfo);
			return 1;
	}
}
