import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sleep } from "../lib/utils.js";

const createdDirs: string[] = [];
const testFileDir = dirname(fileURLToPath(import.meta.url));
const repoRootDir = join(testFileDir, "..");
const passthroughEnvKeys = ["HOME", "PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE"] as const;

function isRetriableFsError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const { code } = error as { code?: unknown };
	return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
}

async function removeDirectoryWithRetry(dir: string): Promise<void> {
	const backoffMs = [20, 60, 120];
	let lastError: unknown;
	for (let attempt = 0; attempt <= backoffMs.length; attempt += 1) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch (error) {
			lastError = error;
			if (!isRetriableFsError(error) || attempt === backoffMs.length) {
				break;
			}
			await sleep(backoffMs[attempt]);
		}
	}
	throw lastError;
}

function createWrapperFixture(): string {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "codex-multi-auth-wrapper-fixture-"));
	createdDirs.push(fixtureRoot);
	const scriptDir = join(fixtureRoot, "scripts");
	mkdirSync(scriptDir, { recursive: true });
	writeFileSync(
		join(fixtureRoot, "package.json"),
		JSON.stringify({ type: "module", version: "9.8.7" }, null, "\t"),
		"utf8",
	);
	copyFileSync(
		join(repoRootDir, "scripts", "codex-multi-auth.js"),
		join(scriptDir, "codex-multi-auth.js"),
	);
	copyFileSync(
		join(repoRootDir, "scripts", "codex-routing.js"),
		join(scriptDir, "codex-routing.js"),
	);
	return fixtureRoot;
}

function createChildEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of passthroughEnvKeys) {
		const value = process.env[key];
		if (typeof value === "string" && value.length > 0) {
			env[key] = value;
		}
	}
	return env;
}

function writeRuntimeArgAssertion(fixtureRoot: string, expectedArgs: string[], exitCode = 0): void {
	const distLibDir = join(fixtureRoot, "dist", "lib");
	mkdirSync(distLibDir, { recursive: true });
	writeFileSync(
		join(distLibDir, "codex-manager.js"),
		[
			"export async function runCodexMultiAuthCli(args) {",
			`\tconst expected = ${JSON.stringify(expectedArgs)};`,
			'\tif (JSON.stringify(args) !== JSON.stringify(expected)) throw new Error(`bad args: ${JSON.stringify(args)}`);',
			`\treturn ${exitCode};`,
			"}",
		].join("\n"),
		"utf8",
	);
}

function readPackageBinMap(): Record<string, string> {
	const pkg = JSON.parse(readFileSync(join(repoRootDir, "package.json"), "utf8")) as {
		bin?: Record<string, string>;
	};
	return pkg.bin ?? {};
}

function emitWindowsNpmShim(prefixDir: string, binName: string, target: string): void {
	writeFileSync(join(prefixDir, `${binName}.cmd`), `@echo ${binName} -> ${target}\r\n`, "utf8");
}

function simulateWindowsNpmShimInstall(prefixDir: string, binMap: Record<string, string>): void {
	for (const [binName, target] of Object.entries(binMap)) {
		emitWindowsNpmShim(prefixDir, binName, target);
	}
}

function runWrapper(fixtureRoot: string, args: string[] = []) {
	return spawnSync(
		process.execPath,
		[join(fixtureRoot, "scripts", "codex-multi-auth.js"), ...args],
		{
			encoding: "utf8",
			env: createChildEnv(),
		},
	);
}

afterEach(async () => {
	for (const dir of createdDirs.splice(0, createdDirs.length)) {
		await removeDirectoryWithRetry(dir);
	}
});

describe("codex-multi-auth bin wrapper", () => {
	it("prints package version for --version without loading the runtime", () => {
		const fixtureRoot = createWrapperFixture();
		const result = runWrapper(fixtureRoot, ["--version"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toBe("9.8.7\n");
		expect(result.stderr).toBe("");
	});

	it("prints package version for -v without loading the runtime", () => {
		const fixtureRoot = createWrapperFixture();
		const result = runWrapper(fixtureRoot, ["-v"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toBe("9.8.7\n");
		expect(result.stderr).toBe("");
	});

	it("prints a clear error when the wrapper version cannot be resolved", () => {
		const fixtureRoot = createWrapperFixture();
		writeFileSync(
			join(fixtureRoot, "package.json"),
			JSON.stringify({ type: "module" }, null, "\t"),
			"utf8",
		);

		const result = runWrapper(fixtureRoot, ["--version"]);

		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("codex-multi-auth version is unavailable.");
	});

	it.each([
		["--version", "extra"],
		["-v", "extra"],
	])("passes multi-argument version flags through to the runtime: %s", (flag, extraArg) => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(distLibDir, { recursive: true });
		writeFileSync(
			join(distLibDir, "codex-manager.js"),
			[
				"export async function runCodexMultiAuthCli(args) {",
				`\tif (!Array.isArray(args) || args[0] !== ${JSON.stringify(flag)} || args[1] !== ${JSON.stringify(extraArg)}) throw new Error("bad args");`,
				"\treturn 6;",
				"}",
			].join("\n"),
			"utf8",
		);

		const result = runWrapper(fixtureRoot, [flag, extraArg]);

		expect(result.status).toBe(6);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	it.each([
		["empty argv", []],
		["--help", ["--help"]],
		["-h", ["-h"]],
		["auth --help", ["auth", "--help"]],
	])("uses the direct help fast path for %s", (_label, args) => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(join(distLibDir, "runtime"), { recursive: true });
		mkdirSync(join(distLibDir, "codex-manager"), { recursive: true });
		writeFileSync(
			join(distLibDir, "runtime", "first-run-state.js"),
			"export function isFirstRunSetupSettled() { return true; }\n",
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager", "help.js"),
			"export function printUsage() { console.log('FAST_DIRECT_HELP'); }\n",
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager.js"),
			"throw new Error('full manager should not load');\n",
			"utf8",
		);

		const result = runWrapper(fixtureRoot, args);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("FAST_DIRECT_HELP");
		expect(result.stderr).not.toContain("full manager should not load");
	});

	it("lets the standalone bin omit the auth root for auth subcommands", () => {
		const fixtureRoot = createWrapperFixture();
		writeRuntimeArgAssertion(fixtureRoot, ["auth", "status"]);

		const result = runWrapper(fixtureRoot, ["status"]);

		expect(result.status).toBe(0);
	});

	it("uses lightweight feature command without loading the full manager", () => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(join(distLibDir, "runtime"), { recursive: true });
		mkdirSync(join(distLibDir, "codex-manager", "commands"), { recursive: true });
		writeFileSync(
			join(distLibDir, "runtime", "first-run-state.js"),
			"export function isFirstRunSetupSettled() { return true; }\n",
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager", "commands", "features.js"),
			[
				"export const IMPLEMENTED_FEATURES = [{ id: 1, name: 'Fast feature' }];",
				"export function runFeaturesCommand({ implementedFeatures }) {",
				"	console.log(`FAST_FEATURES:${implementedFeatures.length}:${implementedFeatures[0].name}`);",
				"	return 0;",
				"}",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager.js"),
			"throw new Error('full manager should not load');\n",
			"utf8",
		);

		const result = runWrapper(fixtureRoot, ["auth", "features"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("FAST_FEATURES:1:Fast feature");
	});

	it.each([
		["usage", "runUsageCommand", ["--json"]],
		["budget", "runBudgetCommand", ["list", "--json"]],
	])("uses lightweight %s command without loading the full manager", (command, exportName, rest) => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(join(distLibDir, "runtime"), { recursive: true });
		mkdirSync(join(distLibDir, "codex-manager", "commands"), { recursive: true });
		writeFileSync(
			join(distLibDir, "runtime", "first-run-state.js"),
			"export function isFirstRunSetupSettled() { return true; }\n",
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager", "commands", `${command}.js`),
			`export function ${exportName}(args) { console.log('LIGHT_${command.toUpperCase()}:' + args.join(',')); return 0; }\n`,
			"utf8",
		);
		writeFileSync(join(distLibDir, "codex-manager.js"), "throw new Error('full manager should not load');\n", "utf8");

		const result = runWrapper(fixtureRoot, ["auth", command, ...rest]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain(`LIGHT_${command.toUpperCase()}:`);
	});

	it.each([
		["equals form", ["--locale=en"]],
		["separate value form", ["--locale", "en"]],
	])("falls back to the full manager for locale overrides in %s", (_label, localeArgs) => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(join(distLibDir, "runtime"), { recursive: true });
		mkdirSync(join(distLibDir, "codex-manager", "commands"), { recursive: true });
		writeFileSync(
			join(distLibDir, "runtime", "first-run-state.js"),
			"export function isFirstRunSetupSettled() { return true; }\n",
			"utf8",
		);
		writeFileSync(
			join(distLibDir, "codex-manager", "commands", "features.js"),
			[
				"export const IMPLEMENTED_FEATURES = [];",
				"export function runFeaturesCommand() {",
				"	console.log('LIGHTWEIGHT_SHOULD_NOT_RUN');",
				"	return 99;",
				"}",
			].join("\n"),
			"utf8",
		);
		writeRuntimeArgAssertion(fixtureRoot, ["auth", "features", ...localeArgs]);

		const result = runWrapper(fixtureRoot, ["auth", "features", ...localeArgs]);

		expect(result.status).toBe(0);
		expect(result.stdout).not.toContain("LIGHTWEIGHT_SHOULD_NOT_RUN");
	});

	it("lets login use the standalone auth shortcut", () => {
		const fixtureRoot = createWrapperFixture();
		writeRuntimeArgAssertion(fixtureRoot, ["auth", "login", "--manual"]);

		const result = runWrapper(fixtureRoot, ["login", "--manual"]);

		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
	});

	it.each([
		["unrecognized command", ["foobar"]],
		["empty argv", []],
	])("passes %s through without adding auth", (_label, args) => {
		const fixtureRoot = createWrapperFixture();
		writeRuntimeArgAssertion(fixtureRoot, args, 7);

		const result = runWrapper(fixtureRoot, args);

		expect(result.status).toBe(7);
		expect(result.stderr).toBe("");
	});

	it("does not overwrite an existing codex Windows shim when emitting package bins", () => {
		const fixtureRoot = createWrapperFixture();
		const prefixDir = join(fixtureRoot, "prefix");
		mkdirSync(prefixDir, { recursive: true });
		const existingCodexShim = "@echo official codex\r\n";
		writeFileSync(join(prefixDir, "codex.cmd"), existingCodexShim, "utf8");

		simulateWindowsNpmShimInstall(prefixDir, readPackageBinMap());

		expect(readFileSync(join(prefixDir, "codex.cmd"), "utf8")).toBe(existingCodexShim);
		expect(readFileSync(join(prefixDir, "codex-multi-auth-codex.cmd"), "utf8")).toContain(
			"codex-multi-auth-codex -> scripts/codex.js",
		);
	});

	it("propagates integer exit codes", () => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(distLibDir, { recursive: true });
		writeFileSync(
			join(distLibDir, "codex-manager.js"),
			[
				"export async function runCodexMultiAuthCli(args) {",
				'\tif (!Array.isArray(args) || args[0] !== "auth") throw new Error("bad args");',
				"\treturn 5;",
				"}",
			].join("\n"),
			"utf8",
		);

		const result = runWrapper(fixtureRoot, ["auth", "status"]);
		expect(result.status).toBe(5);
	});

	it("normalizes non-integer exit codes to 1", () => {
		const fixtureRoot = createWrapperFixture();
		const distLibDir = join(fixtureRoot, "dist", "lib");
		mkdirSync(distLibDir, { recursive: true });
		writeFileSync(
			join(distLibDir, "codex-manager.js"),
			[
				"export async function runCodexMultiAuthCli() {",
				'\treturn "ok";',
				"}",
			].join("\n"),
			"utf8",
		);

		const result = runWrapper(fixtureRoot, ["auth", "status"]);
		expect(result.status).toBe(1);
	});
});
