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
	const firstRunStateSpecifier = "../dist/lib/runtime/first-run-state.js";
	const helpModuleSpecifier = "../dist/lib/codex-manager/help.js";
	try {
		const { isFirstRunSetupSettled } = await import(firstRunStateSpecifier);
		if (typeof isFirstRunSetupSettled === "function" && isFirstRunSetupSettled()) {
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
