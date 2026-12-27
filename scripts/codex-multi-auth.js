#!/usr/bin/env node

// @ts-check

import { createRequire } from "node:module";
import { AUTH_SUBCOMMANDS } from "./codex-routing.js";

const versionFlags = new Set(["--version", "-v"]);
const helpFlags = new Set(["--help", "-h"]);

function resolveCliVersion() {
	const require = createRequire(import.meta.url);
	try {
		const pkg = require("../package.json");
		const version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
		if (version.length > 0) {
			return version;
		}
	} catch {
		// Best effort only.
	}
	return "";
}

/**
 * @param {string[]} args
 * @returns {string[]}
 */
function normalizeStandaloneArgs(args) {
	if (args[0] === "auth") return args;
	const firstArg = args[0] ?? "";
	if (AUTH_SUBCOMMANDS.has(firstArg)) {
		// Keep this exhaustive: generic names here are reserved for auth routing.
		return ["auth", ...args];
	}
	return args;
}


const lightweightCommandSpecifiers = new Map([
	["features", "../dist/lib/codex-manager/commands/features.js"],
	["history", "../dist/lib/codex-manager/commands/history.js"],
	["integrations", "../dist/lib/codex-manager/commands/integrations.js"],
	["plugins", "../dist/lib/codex-manager/commands/plugins.js"],
	["init-config", "../dist/lib/codex-manager/commands/init-config.js"],
	["usage", "../dist/lib/codex-manager/commands/usage.js"],
	["budget", "../dist/lib/codex-manager/commands/budget.js"],
]);

async function isFirstRunSetupSettledBestEffort() {
	const firstRunStateSpecifier = "../dist/lib/runtime/first-run-state.js";
	try {
		const { isFirstRunSetupSettled } = await import(firstRunStateSpecifier);
		return typeof isFirstRunSetupSettled === "function" && isFirstRunSetupSettled();
	} catch {
		return false;
	}
}

/**
 * Runs commands whose implementations do not need accounts, OAuth machinery,
 * or the runtime proxy without importing the full command graph.
 *
 * @param {string[]} args normalized standalone CLI arguments
 * @returns {Promise<number | null>} an exit code, or null to use the full dispatcher
 */
async function tryRunLightweightCommand(args) {
	if (args[0] !== "auth") return null;
	// Locale override handling lives in the full dispatcher. These lightweight
	// commands are not localized today, but falling through preserves the exact
	// environment restoration behavior whenever the flag is present.
	if (args.some((arg) => arg === "--locale" || arg.startsWith("--locale="))) return null;
	const command = args[1] ?? "";
	const isConfigTemplate = command === "config" && args[2] === "template";
	const specifier = isConfigTemplate
		? lightweightCommandSpecifiers.get("init-config")
		: lightweightCommandSpecifiers.get(command);
	if (!specifier) return null;
	if (!(await isFirstRunSetupSettledBestEffort())) return null;
	let commandModule;
	try {
		commandModule = await import(specifier);
	} catch {
		return null;
	}
	const rest = isConfigTemplate ? args.slice(3) : args.slice(2);
	let exitCode;
	if (command === "features" && typeof commandModule.runFeaturesCommand === "function" && Array.isArray(commandModule.IMPLEMENTED_FEATURES)) {
		exitCode = commandModule.runFeaturesCommand({
			implementedFeatures: commandModule.IMPLEMENTED_FEATURES,
		});
	} else if (command === "history" && typeof commandModule.runHistoryCommand === "function") {
		exitCode = await commandModule.runHistoryCommand(rest);
	} else if (command === "integrations" && typeof commandModule.runIntegrationsCommand === "function") {
		exitCode = commandModule.runIntegrationsCommand(rest);
	} else if (command === "plugins" && typeof commandModule.runPluginsCommand === "function") {
		exitCode = await commandModule.runPluginsCommand(rest);
	} else if ((command === "init-config" || isConfigTemplate) && typeof commandModule.runInitConfigCommand === "function") {
		exitCode = await commandModule.runInitConfigCommand(rest);
	} else if (command === "usage" && typeof commandModule.runUsageCommand === "function") {
		exitCode = await commandModule.runUsageCommand(rest);
	} else if (command === "budget" && typeof commandModule.runBudgetCommand === "function") {
		exitCode = await commandModule.runBudgetCommand(rest);
	}
	return Number.isInteger(exitCode) ? exitCode : null;
}

const args = normalizeStandaloneArgs(process.argv.slice(2));
const version = resolveCliVersion();

if (version.length > 0) {
	process.env.CODEX_MULTI_AUTH_CLI_VERSION = version;
}

const firstArg = args[0] ?? "";
const isUsageRequest =
	args.length === 0 ||
	helpFlags.has(firstArg) ||
	(firstArg === "auth" && helpFlags.has(args[1] ?? ""));
let usagePrinted = false;

if (isUsageRequest) {
	// Help output is static, but the full dispatcher eagerly imports every command
	// module. Use the lightweight path only when first-run setup is complete or
	// irrelevant; a missing/stale durable-install marker falls through for setup.
	const helpModuleSpecifier = "../dist/lib/codex-manager/help.js";
	try {
		if (await isFirstRunSetupSettledBestEffort()) {
			const { printUsage } = await import(helpModuleSpecifier);
			if (typeof printUsage === "function") {
				printUsage();
				process.exitCode = 0;
				usagePrinted = true;
			}
		}
	} catch {
		// Fall through to the full dispatcher in partial install/test trees.
	}
}

if (usagePrinted) {
	// Already handled above without loading the command graph.
} else if (args.length === 1 && versionFlags.has(firstArg)) {
	if (version.length > 0) {
		process.stdout.write(`${version}\n`);
		process.exitCode = 0;
	} else {
		process.stderr.write("codex-multi-auth version is unavailable.\n");
		process.exitCode = 1;
	}
} else {
	const lightweightExitCode = await tryRunLightweightCommand(args);
	if (lightweightExitCode !== null) {
		process.exitCode = lightweightExitCode;
	} else {
		// The specifier lives in a variable so `tsc -p tsconfig.scripts.json` can
		// check this file without a prior `npm run build`: a literal
		// "../dist/lib/codex-manager.js" specifier forces module resolution against
		// dist/. The imported surface is guarded by Number.isInteger below, so the
		// erased type information costs nothing here.
		const managerModuleSpecifier = "../dist/lib/codex-manager.js";
		const { runCodexMultiAuthCli } = await import(managerModuleSpecifier);
		const exitCode = await runCodexMultiAuthCli(args);
		process.exitCode = Number.isInteger(exitCode) ? exitCode : 1;
	}
}
