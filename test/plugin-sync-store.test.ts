import { promises as fs, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	addPluginsToSyncStore,
	loadPluginSyncStore,
	normalizePluginId,
	removePluginsFromSyncStore,
	replacePluginsInSyncStore,
} from "../lib/plugin-sync-store.js";
import { removeWithRetry } from "./helpers/remove-with-retry.js";

const tempDirs: string[] = [];

function makeTempStorePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "codex-plugin-sync-store-"));
	tempDirs.push(dir);
	return join(dir, "plugin-sync.json");
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await removeWithRetry(dir, { recursive: true, force: true });
		}
	}
});

describe("normalizePluginId", () => {
	it("normalizes valid plugin@marketplace selectors", () => {
		expect(normalizePluginId("  linear@openai-curated  ")).toBe(
			"linear@openai-curated",
		);
		expect(normalizePluginId("game_studio.v2@my-mkt_1")).toBe(
			"game_studio.v2@my-mkt_1",
		);
	});

	it("rejects malformed or flag-like selectors", () => {
		expect(normalizePluginId("")).toBeNull();
		expect(normalizePluginId("no-marketplace")).toBeNull();
		expect(normalizePluginId("@openai-curated")).toBeNull();
		expect(normalizePluginId("linear@")).toBeNull();
		expect(normalizePluginId("a@b@c")).toBeNull();
		expect(normalizePluginId("--flag@openai-curated")).toBeNull();
		expect(normalizePluginId("linear@-marketplace")).toBeNull();
		expect(normalizePluginId("linear @openai-curated")).toBeNull();
	});
});

describe("plugin sync store persistence", () => {
	it("returns an empty store when file does not exist or is invalid JSON", async () => {
		const storePath = makeTempStorePath();
		expect(await loadPluginSyncStore(storePath)).toEqual({
			version: 1,
			plugins: [],
			updatedAt: 0,
		});

		writeFileSync(storePath, "{bad json", "utf8");
		expect(await loadPluginSyncStore(storePath)).toEqual({
			version: 1,
			plugins: [],
			updatedAt: 0,
		});
	});

	it("adds, deduplicates, sorts, removes, and replaces plugin ids idempotently", async () => {
		const storePath = makeTempStorePath();

		const firstAdd = await addPluginsToSyncStore(
			["slack@openai-curated", "figma@openai-curated", "slack@openai-curated"],
			storePath,
		);
		expect(firstAdd.added).toEqual([
			"figma@openai-curated",
			"slack@openai-curated",
		]);
		expect(firstAdd.store.plugins).toEqual([
			"figma@openai-curated",
			"slack@openai-curated",
		]);

		const repeatAdd = await addPluginsToSyncStore(
			["figma@openai-curated", "github@openai-curated"],
			storePath,
		);
		expect(repeatAdd.added).toEqual(["github@openai-curated"]);
		expect(repeatAdd.store.plugins).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
			"slack@openai-curated",
		]);

		const removed = await removePluginsFromSyncStore(
			["slack@openai-curated", "missing@openai-curated"],
			storePath,
		);
		expect(removed.removed).toEqual(["slack@openai-curated"]);
		expect(removed.store.plugins).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
		]);

		const replaced = await replacePluginsInSyncStore(
			["linear@openai-curated"],
			storePath,
		);
		expect(replaced.plugins).toEqual(["linear@openai-curated"]);
		expect((await loadPluginSyncStore(storePath)).plugins).toEqual([
			"linear@openai-curated",
		]);
	});

	it("preserves existing saved choices when read retries are exhausted during updates", async () => {
		const storePath = makeTempStorePath();
		await addPluginsToSyncStore(
			["figma@openai-curated", "github@openai-curated"],
			storePath,
		);
		const originalContents = readFileSync(storePath, "utf8");

		const busyError = Object.assign(new Error("file locked"), {
			code: "EBUSY",
		});
		vi.spyOn(fs, "readFile").mockRejectedValue(busyError);

		await expect(
			addPluginsToSyncStore(["slack@openai-curated"], storePath),
		).rejects.toThrow("file locked");
		await expect(
			removePluginsFromSyncStore(["figma@openai-curated"], storePath),
		).rejects.toThrow("file locked");

		expect(readFileSync(storePath, "utf8")).toBe(originalContents);
	});

	it("preserves both selectors across concurrent addPluginsToSyncStore calls", async () => {
		const storePath = makeTempStorePath();
		await Promise.all([
			addPluginsToSyncStore(["figma@openai-curated"], storePath),
			addPluginsToSyncStore(["github@openai-curated"], storePath),
		]);
		expect((await loadPluginSyncStore(storePath, { strict: true })).plugins).toEqual([
			"figma@openai-curated",
			"github@openai-curated",
		]);
	});

	it("retries transient EBUSY errors on atomic write rename and persists selectors", async () => {
		const storePath = makeTempStorePath();
		const realRename = fs.rename.bind(fs);
		let injected = false;
		vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
			if (!injected && String(newPath) === storePath) {
				injected = true;
				throw Object.assign(new Error("transient busy lock"), {
					code: "EBUSY",
				});
			}
			return realRename(oldPath, newPath);
		});

		const result = await addPluginsToSyncStore(
			["linear@openai-curated"],
			storePath,
		);
		expect(injected).toBe(true);
		expect(result.store.plugins).toEqual(["linear@openai-curated"]);
		expect((await loadPluginSyncStore(storePath, { strict: true })).plugins).toEqual([
			"linear@openai-curated",
		]);
	});
});
