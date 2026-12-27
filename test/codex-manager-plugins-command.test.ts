import { promises as fs, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	extractPluginAuthRequirement,
	getActiveCodexAccountFingerprint,
	installCodexCliPlugin,
	listCodexCliPlugins,
	parseCodexPluginCatalog,
	planPluginSync,
	type CodexPluginCatalog,
} from "../lib/codex-cli/plugins.js";
import {
	runPluginsCommand,
	type PluginsCommandDeps,
} from "../lib/codex-manager/commands/plugins.js";
import type { PluginSyncStore } from "../lib/plugin-sync-store.js";
import { removeWithRetry } from "./helpers/remove-with-retry.js";

const tempCodexHomes: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	delete process.env.CODEX_HOME;
	while (tempCodexHomes.length > 0) {
		const dir = tempCodexHomes.pop();
		if (dir) {
			await removeWithRetry(dir, { recursive: true, force: true });
		}
	}
});

function makeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

function makeCatalog(): CodexPluginCatalog {
	return {
		installed: [
			{
				pluginId: "sound@openai-curated",
				name: "sound",
				marketplaceName: "openai-curated",
				version: "1.0.0",
				installed: true,
				enabled: true,
				installPolicy: "INSTALLED_BY_DEFAULT",
				authPolicy: "NONE",
			},
			{
				pluginId: "custom-local@team-mkt",
				name: "custom-local",
				marketplaceName: "team-mkt",
				version: "0.2.0",
				installed: true,
				enabled: true,
				installPolicy: "AVAILABLE",
				authPolicy: "NONE",
			},
		],
		available: [
			{
				pluginId: "figma@openai-curated",
				name: "figma",
				marketplaceName: "openai-curated",
				version: "1.2.0",
				installed: false,
				enabled: false,
				installPolicy: "AVAILABLE",
				authPolicy: "ON_INSTALL",
			},
			{
				pluginId: "github@openai-curated",
				name: "github",
				marketplaceName: "openai-curated",
				version: "2.0.0",
				installed: false,
				enabled: false,
				installPolicy: "AVAILABLE",
				authPolicy: "ON_USE",
			},
			{
				pluginId: "restricted@enterprise-mkt",
				name: "restricted",
				marketplaceName: "enterprise-mkt",
				version: "1.0.0",
				installed: false,
				enabled: false,
				installPolicy: "NOT_AVAILABLE",
				authPolicy: "ON_INSTALL",
			},
		],
	};
}

describe("codex-cli plugins boundary and planner", () => {
	it("parses official CLI plugin catalog JSON and plans sync accurately", () => {
		const raw = JSON.stringify(makeCatalog());
		const parsed = parseCodexPluginCatalog(raw);
		expect(parsed.installed.map((entry) => entry.pluginId)).toEqual([
			"custom-local@team-mkt",
			"sound@openai-curated",
		]);
		expect(parsed.available.map((entry) => entry.pluginId)).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
			"restricted@enterprise-mkt",
		]);

		const plan = planPluginSync(
			[
				"sound@openai-curated",
				"figma@openai-curated",
				"restricted@enterprise-mkt",
				"private-only@other-account-mkt",
			],
			parsed,
		);

		expect(plan.alreadyInstalled.map((item) => item.pluginId)).toEqual([
			"sound@openai-curated",
		]);
		expect(plan.installable.map((item) => item.pluginId)).toEqual([
			"figma@openai-curated",
		]);
		expect(plan.unavailable).toEqual([
			{
				pluginId: "restricted@enterprise-mkt",
				status: "unavailable",
				reason: "install_policy_not_available",
				entry: parsed.available[2],
			},
			{
				pluginId: "private-only@other-account-mkt",
				status: "unavailable",
				reason: "not_in_marketplace",
			},
		]);
		// Existing plugins not in the desired list are explicitly preserved.
		expect(plan.preservedExisting.map((entry) => entry.pluginId)).toEqual([
			"custom-local@team-mkt",
		]);
	});

	it("extracts auth requirements from authPolicy and appsNeedingAuth", () => {
		const onInstall = extractPluginAuthRequirement("figma@openai-curated", {
			authPolicy: "ON_INSTALL",
			appsNeedingAuth: [
				{
					id: "figma-app",
					name: "Figma",
					installUrl: "https://chatgpt.com/apps/figma/connect",
				},
			],
		});
		expect(onInstall).toEqual({
			pluginId: "figma@openai-curated",
			authPolicy: "ON_INSTALL",
			connections: [
				{
					id: "figma-app",
					name: "Figma",
					authUrl: "https://chatgpt.com/apps/figma/connect",
				},
			],
			reason: "Requires separate authorization for connected apps",
		});

		const onUse = extractPluginAuthRequirement("github@openai-curated", {
			authPolicy: "ON_USE",
		});
		expect(onUse?.authPolicy).toBe("ON_USE");
		expect(onUse?.reason).toContain("when first used");

		expect(
			extractPluginAuthRequirement("sound@openai-curated", {
				authPolicy: "NONE",
			}),
		).toBeUndefined();
	});

	it("invokes official Codex CLI without a shell for list and add", async () => {
		const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
			if (args.includes("list")) {
				return { stdout: JSON.stringify(makeCatalog()), stderr: "" };
			}
			return {
				stdout: JSON.stringify({
					pluginId: "figma@openai-curated",
					version: "1.2.0",
					installedPath: "/tmp/plugins/figma",
					authPolicy: "ON_INSTALL",
				}),
				stderr: "",
			};
		});
		const resolveBin = async () => ({
			path: "/opt/codex/bin/codex.js",
			launchWithNode: true,
		});

		const catalog = await listCodexCliPlugins({ resolveBin, execFile });
		expect(catalog.available).toHaveLength(3);
		expect(execFile).toHaveBeenCalledWith(
			process.execPath,
			["/opt/codex/bin/codex.js", "plugin", "list", "--available", "--json"],
			expect.objectContaining({ timeout: 30_000 }),
		);

		const installResult = await installCodexCliPlugin(
			"figma@openai-curated",
			undefined,
			{ resolveBin, execFile },
		);
		expect(installResult.ok).toBe(true);
		expect(installResult.authRequirement?.authPolicy).toBe("ON_INSTALL");
		expect(execFile).toHaveBeenCalledWith(
			process.execPath,
			["/opt/codex/bin/codex.js", "plugin", "add", "figma@openai-curated", "--json"],
			expect.objectContaining({ timeout: 120_000 }),
		);
	});

	it("rejects invalid plugin selectors before spawning the CLI", async () => {
		const execFile = vi.fn();
		const result = await installCodexCliPlugin("--evil", undefined, {
			resolveBin: async () => ({ path: "/usr/bin/codex", launchWithNode: false }),
			execFile,
		});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Invalid plugin selector");
		expect(execFile).not.toHaveBeenCalled();
	});

	it("rejects plugin catalogs with missing arrays or malformed entries", () => {
		expect(() => parseCodexPluginCatalog("{}")).toThrow(
			/missing `installed` or `available` arrays/i,
		);
		expect(() =>
			parseCodexPluginCatalog(JSON.stringify({ installed: [], available: {} })),
		).toThrow(/missing `installed` or `available` arrays/i);
		expect(() =>
			parseCodexPluginCatalog(
				JSON.stringify({ installed: [{ broken: true }], available: [] }),
			),
		).toThrow(/malformed entry in `installed`/i);
		expect(() =>
			parseCodexPluginCatalog(
				JSON.stringify({ installed: [], available: ["not-an-object"] }),
			),
		).toThrow(/malformed entry in `available`/i);
	});

	it("keeps the same account fingerprint across same-account token refreshes and changes on account switch", async () => {
		const codexHome = mkdtempSync(join(tmpdir(), "codex-plugin-fp-"));
		tempCodexHomes.push(codexHome);
		process.env.CODEX_HOME = codexHome;
		const authPath = join(codexHome, "auth.json");

		writeFileSync(
			authPath,
			JSON.stringify({
				auth_mode: "chatgpt",
				last_refresh: "2026-12-27T08:00:00Z",
				codexMultiAuthSyncVersion: 1,
				tokens: {
					account_id: "acct-alpha",
					access_token: "access-token-v1",
					refresh_token: "refresh-token-v1",
					id_token: makeJwt({
						sub: "user-1",
						email: "alpha@example.com",
					}),
				},
			}),
			"utf8",
		);
		const initialFp = await getActiveCodexAccountFingerprint();

		// Same account after concurrent token refresh + syncVersion bump.
		writeFileSync(
			authPath,
			JSON.stringify({
				auth_mode: "chatgpt",
				last_refresh: "2026-12-27T08:05:00Z",
				codexMultiAuthSyncVersion: 2,
				tokens: {
					account_id: "acct-alpha",
					access_token: "access-token-v2",
					refresh_token: "refresh-token-v2",
					id_token: makeJwt({
						sub: "user-1",
						email: "alpha@example.com",
					}),
				},
			}),
			"utf8",
		);
		expect(await getActiveCodexAccountFingerprint()).toBe(initialFp);

		// Switched to a different account.
		writeFileSync(
			authPath,
			JSON.stringify({
				auth_mode: "chatgpt",
				last_refresh: "2026-12-27T08:06:00Z",
				codexMultiAuthSyncVersion: 3,
				tokens: {
					account_id: "acct-beta",
					access_token: "access-token-beta",
					refresh_token: "refresh-token-beta",
					id_token: makeJwt({
						sub: "user-2",
						email: "beta@example.com",
					}),
				},
			}),
			"utf8",
		);
		expect(await getActiveCodexAccountFingerprint()).not.toBe(initialFp);
	});

	it("keeps the same fingerprint when secondary loadCodexCliState auth.json reads hit EBUSY", async () => {
		const codexHome = mkdtempSync(join(tmpdir(), "codex-plugin-fp-ebusy-"));
		tempCodexHomes.push(codexHome);
		process.env.CODEX_HOME = codexHome;
		const authPath = join(codexHome, "auth.json");

		writeFileSync(
			authPath,
			JSON.stringify({
				auth_mode: "chatgpt",
				tokens: {
					account_id: "acct-alpha",
					access_token: "access-token-v1",
					refresh_token: "refresh-token-v1",
					id_token: makeJwt({
						sub: "user-1",
						email: "alpha@example.com",
					}),
				},
			}),
			"utf8",
		);
		const baseline = await getActiveCodexAccountFingerprint();

		const realReadFile = fs.readFile.bind(fs);
		let authReadCount = 0;
		vi.spyOn(fs, "readFile").mockImplementation(((
			targetPath: Parameters<typeof fs.readFile>[0],
			options?: Parameters<typeof fs.readFile>[1],
		) => {
			if (String(targetPath) === authPath) {
				authReadCount += 1;
				if (authReadCount > 1) {
					return Promise.reject(
						Object.assign(new Error("busy lock"), { code: "EBUSY" }),
					);
				}
			}
			return realReadFile(targetPath, options as never);
		}) as typeof fs.readFile);

		expect(await getActiveCodexAccountFingerprint()).toBe(baseline);
		expect(authReadCount).toBeGreaterThan(1);
	});
});

function createMemoryCommandDeps(
	initialPlugins: string[] = [],
	overrides: Partial<PluginsCommandDeps> = {},
) {
	let store: PluginSyncStore = {
		version: 1,
		plugins: [...initialPlugins].sort(),
		updatedAt: 100,
	};
	const infos: string[] = [];
	const errors: string[] = [];
	const deps: PluginsCommandDeps = {
		getStorePath: () => "/tmp/plugin-sync.json",
		loadStore: async () => store,
		addToStore: async (ids) => {
			const existing = new Set(store.plugins);
			const added = ids.filter((id) => !existing.has(id));
			store = {
				version: 1,
				plugins: [...new Set([...store.plugins, ...ids])].sort(),
				updatedAt: store.updatedAt + 1,
			};
			return { store, added };
		},
		removeFromStore: async (ids) => {
			const targets = new Set(ids);
			const removed = store.plugins.filter((id) => targets.has(id));
			store = {
				version: 1,
				plugins: store.plugins.filter((id) => !targets.has(id)),
				updatedAt: store.updatedAt + 1,
			};
			return { store, removed };
		},
		replaceStore: async (ids) => {
			store = {
				version: 1,
				plugins: [...new Set(ids)].sort(),
				updatedAt: store.updatedAt + 1,
			};
			return store;
		},
		listCliPlugins: async () => makeCatalog(),
		installCliPlugin: async (pluginId, entry) => ({
			ok: true,
			pluginId,
			version: entry?.version,
			installedPath: `/tmp/cache/${pluginId}`,
			authRequirement:
				entry?.authPolicy && entry.authPolicy !== "NONE"
					? {
							pluginId,
							authPolicy: entry.authPolicy,
							connections: [],
							reason:
								entry.authPolicy === "ON_INSTALL"
									? "Requires separate authorization to finish connecting"
									: "Requires separate authorization when first used",
					  }
					: undefined,
		}),
		confirmInstall: async () => true,
		getAccountFingerprint: async () => "acct-1",
		isInteractive: () => false,
		logInfo: (msg) => infos.push(msg),
		logError: (msg) => errors.push(msg),
		...overrides,
	};
	return { deps, infos, errors, getStore: () => store };
}

describe("runPluginsCommand", () => {
	it("prints usage for --help or empty args and rejects unknown subcommands", async () => {
		const { deps, infos, errors } = createMemoryCommandDeps();
		expect(await runPluginsCommand([], deps)).toBe(0);
		expect(infos.join("\n")).toContain("codex-multi-auth plugins sync");

		expect(await runPluginsCommand(["bogus"], deps)).toBe(1);
		expect(errors[0]).toContain("Unknown plugins subcommand: bogus");
	});

	it("captures installed plugins from the current account into the sync list", async () => {
		const { deps, infos, getStore } = createMemoryCommandDeps([
			"figma@openai-curated",
		]);
		expect(await runPluginsCommand(["capture", "--json"], deps)).toBe(0);
		const payload = JSON.parse(infos[0] ?? "{}") as {
			mode: string;
			captured: string[];
			plugins: string[];
		};
		expect(payload.mode).toBe("merge");
		expect(payload.captured).toEqual([
			"sound@openai-curated",
			"custom-local@team-mkt",
		]);
		expect(getStore().plugins).toEqual([
			"custom-local@team-mkt",
			"figma@openai-curated",
			"sound@openai-curated",
		]);

		infos.length = 0;
		expect(await runPluginsCommand(["capture", "--replace"], deps)).toBe(0);
		expect(getStore().plugins).toEqual([
			"custom-local@team-mkt",
			"sound@openai-curated",
		]);
	});

	it("adds, lists, and removes user-selected plugins while validating selectors", async () => {
		const { deps, infos, errors, getStore } = createMemoryCommandDeps();
		expect(await runPluginsCommand(["add", "bad-selector"], deps)).toBe(1);
		expect(errors[0]).toContain("Invalid plugin selector");

		expect(
			await runPluginsCommand(
				["add", "figma@openai-curated", "github@openai-curated"],
				deps,
			),
		).toBe(0);
		expect(getStore().plugins).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
		]);

		infos.length = 0;
		expect(await runPluginsCommand(["list", "--json"], deps)).toBe(0);
		expect(JSON.parse(infos[0] ?? "{}").plugins).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
		]);

		expect(await runPluginsCommand(["remove", "github@openai-curated"], deps)).toBe(
			0,
		);
		expect(getStore().plugins).toEqual(["figma@openai-curated"]);
	});

	it("previews missing plugins in --dry-run without calling codex plugin add", async () => {
		const installCliPlugin = vi.fn();
		const { deps, infos } = createMemoryCommandDeps(
			[
				"sound@openai-curated",
				"figma@openai-curated",
				"private@other-mkt",
			],
			{ installCliPlugin },
		);

		expect(await runPluginsCommand(["sync", "--dry-run", "--json"], deps)).toBe(0);
		expect(installCliPlugin).not.toHaveBeenCalled();
		const payload = JSON.parse(infos[0] ?? "{}") as {
			dryRun: boolean;
			applied: boolean;
			alreadyInstalled: string[];
			installable: Array<{ pluginId: string }>;
			unavailable: Array<{ pluginId: string; reason: string }>;
			preservedExisting: string[];
		};
		expect(payload.dryRun).toBe(true);
		expect(payload.applied).toBe(false);
		expect(payload.alreadyInstalled).toEqual(["sound@openai-curated"]);
		expect(payload.installable.map((i) => i.pluginId)).toEqual([
			"figma@openai-curated",
		]);
		expect(payload.unavailable).toEqual([
			{ pluginId: "private@other-mkt", reason: "not_in_marketplace" },
		]);
		expect(payload.preservedExisting).toEqual(["custom-local@team-mkt"]);
	});

	it("requires confirmation in interactive mode and does not silently install in non-TTY mode", async () => {
		const installCliPlugin = vi.fn();
		const nonTty = createMemoryCommandDeps(
			["figma@openai-curated", "private@other-mkt"],
			{
				isInteractive: () => false,
				installCliPlugin,
			},
		);
		expect(await runPluginsCommand(["sync"], nonTty.deps)).toBe(0);
		expect(installCliPlugin).not.toHaveBeenCalled();
		const nonTtyOut = nonTty.infos.join("\n");
		expect(nonTtyOut).toContain("Re-run with --yes");
		expect(nonTtyOut).toContain("Skipped (unavailable on this account):");
		expect(nonTtyOut).toContain("private@other-mkt");

		const nonTtyJson = createMemoryCommandDeps(["figma@openai-curated"], {
			isInteractive: () => false,
			installCliPlugin,
		});
		expect(await runPluginsCommand(["sync", "--json"], nonTtyJson.deps)).toBe(0);
		expect(JSON.parse(nonTtyJson.infos[0] ?? "{}").actionRequired).toBe(
			"pass_yes_to_install",
		);

		const declined = createMemoryCommandDeps(["figma@openai-curated"], {
			isInteractive: () => true,
			confirmInstall: async () => false,
			installCliPlugin,
		});
		expect(await runPluginsCommand(["sync"], declined.deps)).toBe(0);
		expect(installCliPlugin).not.toHaveBeenCalled();
		expect(declined.infos.join("\n")).toContain("cancelled");
	});

	it("installs missing available plugins with --yes, reports auth requirements, and returns 1 on partial failure", async () => {
		const installedCalls: string[] = [];
		const { deps, infos, errors } = createMemoryCommandDeps(
			[
				"sound@openai-curated",
				"figma@openai-curated",
				"github@openai-curated",
				"restricted@enterprise-mkt",
			],
			{
				installCliPlugin: async (pluginId, entry) => {
					installedCalls.push(pluginId);
					if (pluginId === "github@openai-curated") {
						return {
							ok: false,
							pluginId,
							error: "network timeout",
						};
					}
					return {
						ok: true,
						pluginId,
						version: entry?.version,
						installedPath: "/tmp/plugins/figma",
						authRequirement: {
							pluginId,
							authPolicy: "ON_INSTALL",
							connections: [
								{
									name: "Figma",
									authUrl: "https://chatgpt.com/apps/figma/connect",
								},
							],
							reason: "Requires separate authorization for connected apps",
						},
					};
				},
			},
		);

		const exitCode = await runPluginsCommand(["sync", "--yes"], deps);
		expect(exitCode).toBe(1);
		expect(installedCalls).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
		]);
		const out = infos.join("\n");
		expect(out).toContain("1 installed, 1 already installed, 1 unavailable, 1 failed");
		expect(out).toContain("Connections requiring separate authorization:");
		expect(out).toContain("figma@openai-curated (ON_INSTALL)");
		expect(out).toContain("Figma (https://chatgpt.com/apps/figma/connect)");
		expect(errors.join("\n")).toContain("github@openai-curated: network timeout");
	});

	it("supports ad-hoc --plugin overrides without modifying the saved sync list", async () => {
		const installedCalls: string[] = [];
		const { deps, infos, getStore } = createMemoryCommandDeps([], {
			installCliPlugin: async (pluginId, entry) => {
				installedCalls.push(pluginId);
				return { ok: true, pluginId, version: entry?.version };
			},
		});

		const exitCode = await runPluginsCommand(
			["sync", "--yes", "--plugin", "figma@openai-curated", "--json"],
			deps,
		);
		expect(exitCode).toBe(0);
		expect(installedCalls).toEqual(["figma@openai-curated"]);
		expect(getStore().plugins).toEqual([]);
		const payload = JSON.parse(infos[0] ?? "{}") as {
			source: string;
			installed: Array<{ pluginId: string }>;
		};
		expect(payload.source).toBe("cli");
		expect(payload.installed.map((item) => item.pluginId)).toEqual([
			"figma@openai-curated",
		]);
	});

	it("aborts sync without installing if the active account changes while awaiting confirmation", async () => {
		let currentAccount = "acct-1";
		const installCliPlugin = vi.fn();
		const { deps, errors } = createMemoryCommandDeps(["figma@openai-curated"], {
			isInteractive: () => true,
			getAccountFingerprint: async () => currentAccount,
			confirmInstall: async () => {
				currentAccount = "acct-2";
				return true;
			},
			installCliPlugin,
		});

		const exitCode = await runPluginsCommand(["sync"], deps);
		expect(exitCode).toBe(1);
		expect(installCliPlugin).not.toHaveBeenCalled();
		expect(errors.join("\n")).toContain("Active Codex account changed");
	});

	it("aborts remaining installs if the active account changes between plugin installs", async () => {
		let currentAccount = "acct-1";
		const installedCalls: string[] = [];
		const { deps, infos } = createMemoryCommandDeps(
			["figma@openai-curated", "github@openai-curated"],
			{
				getAccountFingerprint: async () => currentAccount,
				installCliPlugin: async (pluginId, entry) => {
					installedCalls.push(pluginId);
					currentAccount = "acct-2";
					return { ok: true, pluginId, version: entry?.version };
				},
			},
		);

		const exitCode = await runPluginsCommand(["sync", "--yes", "--json"], deps);
		expect(exitCode).toBe(1);
		expect(installedCalls).toEqual(["figma@openai-curated"]);
		const payload = JSON.parse(infos[0] ?? "{}") as {
			accountChanged?: boolean;
			installed: Array<{ pluginId: string }>;
		};
		expect(payload.accountChanged).toBe(true);
		expect(payload.installed.map((item) => item.pluginId)).toEqual([
			"figma@openai-curated",
		]);
	});

	it("fails visibly when the saved plugin sync store cannot be read", async () => {
		const loadError = Object.assign(new Error("corrupt plugin-sync.json"), {
			code: "EBUSY",
		});
		const listRun = createMemoryCommandDeps([], {
			loadStore: async () => {
				throw loadError;
			},
		});
		expect(await runPluginsCommand(["list"], listRun.deps)).toBe(1);
		expect(listRun.errors.join("\n")).toContain("Failed to read plugin sync list");

		const syncRun = createMemoryCommandDeps([], {
			loadStore: async () => {
				throw loadError;
			},
		});
		expect(await runPluginsCommand(["sync", "--yes"], syncRun.deps)).toBe(1);
		expect(syncRun.errors.join("\n")).toContain("Failed to read plugin sync list");
	});

	it("preserves partial install results and auth notices when a mid-sync account recheck rejects", async () => {
		let checks = 0;
		const installedCalls: string[] = [];
		const { deps, infos } = createMemoryCommandDeps(
			["figma@openai-curated", "github@openai-curated"],
			{
				getAccountFingerprint: async () => {
					checks += 1;
					if (checks >= 4) {
						throw Object.assign(new Error("auth.json locked"), {
							code: "EBUSY",
						});
					}
					return "acct-1";
				},
				installCliPlugin: async (pluginId, entry) => {
					installedCalls.push(pluginId);
					return {
						ok: true,
						pluginId,
						version: entry?.version,
						authRequirement: {
							pluginId,
							authPolicy: "ON_INSTALL",
							connections: [{ name: "Figma" }],
							reason: "Requires separate authorization for connected apps",
						},
					};
				},
			},
		);

		const exitCode = await runPluginsCommand(["sync", "--yes", "--json"], deps);
		expect(exitCode).toBe(1);
		expect(installedCalls).toEqual(["figma@openai-curated"]);
		const payload = JSON.parse(infos[0] ?? "{}") as {
			applied: boolean;
			accountCheckError?: string;
			installed: Array<{ pluginId: string }>;
			authRequired: Array<{ pluginId: string }>;
		};
		expect(payload.applied).toBe(true);
		expect(payload.accountCheckError).toContain("auth.json locked");
		expect(payload.installed.map((item) => item.pluginId)).toEqual([
			"figma@openai-curated",
		]);
		expect(payload.authRequired.map((item) => item.pluginId)).toEqual([
			"figma@openai-curated",
		]);
	});
});
