import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { logWarn } from "./logger.js";
import { getCodexMultiAuthDir } from "./runtime-paths.js";
import {
	getJsonStoreFileMtimeMs,
	stampUpdatedAt,
	withJsonStoreCasRetry,
	withJsonStoreFileLock,
	withJsonStoreWriteQueue,
	writeJsonStoreFileAtomicWithRetry,
} from "./storage/json-store-lock.js";
import { isRecord, sleep } from "./utils.js";

export interface PluginSyncStore {
	version: 1;
	plugins: string[];
	updatedAt: number;
}

const PLUGIN_SYNC_FILE_NAME = "plugin-sync.json";
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM"]);
const PLUGIN_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isRetryableFsError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && RETRYABLE_FS_CODES.has(code);
}

/**
 * Validates and normalizes a Codex plugin selector (`<plugin>@<marketplace>`).
 * Rejects leading dashes, whitespace, control characters, and missing segments
 * so values are safe to persist and pass as CLI arguments.
 */
export function normalizePluginId(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.startsWith("-")) return null;
	const atIndex = trimmed.indexOf("@");
	if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) return null;
	const name = trimmed.slice(0, atIndex);
	const marketplace = trimmed.slice(atIndex + 1);
	if (!PLUGIN_ID_SEGMENT.test(name) || !PLUGIN_ID_SEGMENT.test(marketplace)) {
		return null;
	}
	return `${name}@${marketplace}`;
}

function dedupeAndSortPluginIds(values: readonly unknown[]): string[] {
	const seen = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string") continue;
		const normalized = normalizePluginId(value);
		if (normalized) seen.add(normalized);
	}
	return [...seen].sort((a, b) => a.localeCompare(b));
}

function emptyStore(): PluginSyncStore {
	return { version: 1, plugins: [], updatedAt: 0 };
}

function normalizeStore(value: unknown): PluginSyncStore {
	if (!isRecord(value) || value.version !== 1) return emptyStore();
	const plugins = Array.isArray(value.plugins)
		? dedupeAndSortPluginIds(value.plugins)
		: [];
	const updatedAt =
		typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
			? value.updatedAt
			: 0;
	return { version: 1, plugins, updatedAt };
}

async function readFileWithRetry(path: string): Promise<string> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			return await fs.readFile(path, "utf8");
		} catch (error) {
			lastError = error;
			if (!isRetryableFsError(error) || attempt >= 4) throw error;
			await sleep(10 * 2 ** attempt);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("plugin sync store read retry exhausted");
}

export function getPluginSyncStorePath(): string {
	return join(getCodexMultiAuthDir(), PLUGIN_SYNC_FILE_NAME);
}

export async function loadPluginSyncStore(
	path: string = getPluginSyncStorePath(),
): Promise<PluginSyncStore> {
	try {
		const parsed: unknown = JSON.parse(await readFileWithRetry(path));
		return normalizeStore(parsed);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return emptyStore();
		}
		logWarn(
			`Failed to load plugin sync list from ${basename(path)}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return emptyStore();
	}
}

async function updatePluginSyncStore(
	mutate: (current: PluginSyncStore) => string[],
	path: string = getPluginSyncStorePath(),
): Promise<PluginSyncStore> {
	return withJsonStoreWriteQueue(path, () =>
		withJsonStoreFileLock(path, () =>
			withJsonStoreCasRetry(async () => {
				const expectedMtimeMs = await getJsonStoreFileMtimeMs(path);
				const current = await loadPluginSyncStore(path);
				const nextPlugins = dedupeAndSortPluginIds(mutate(current));
				const nextStore: PluginSyncStore = {
					version: 1,
					plugins: nextPlugins,
					updatedAt: stampUpdatedAt(Date.now(), current.updatedAt),
				};
				await writeJsonStoreFileAtomicWithRetry(
					path,
					nextStore,
					{ expectedMtimeMs, mode: 0o600, fsync: true },
				);
				return nextStore;
			}),
		),
	);
}

export async function addPluginsToSyncStore(
	pluginIds: readonly string[],
	path: string = getPluginSyncStorePath(),
): Promise<{ store: PluginSyncStore; added: string[] }> {
	const normalized = dedupeAndSortPluginIds(pluginIds);
	let added: string[] = [];
	const store = await updatePluginSyncStore((current) => {
		const existing = new Set(current.plugins);
		added = normalized.filter((id) => !existing.has(id));
		return [...current.plugins, ...normalized];
	}, path);
	return { store, added };
}

export async function removePluginsFromSyncStore(
	pluginIds: readonly string[],
	path: string = getPluginSyncStorePath(),
): Promise<{ store: PluginSyncStore; removed: string[] }> {
	const targets = new Set(dedupeAndSortPluginIds(pluginIds));
	let removed: string[] = [];
	const store = await updatePluginSyncStore((current) => {
		removed = current.plugins.filter((id) => targets.has(id));
		return current.plugins.filter((id) => !targets.has(id));
	}, path);
	return { store, removed };
}

export async function replacePluginsInSyncStore(
	pluginIds: readonly string[],
	path: string = getPluginSyncStorePath(),
): Promise<PluginSyncStore> {
	const normalized = dedupeAndSortPluginIds(pluginIds);
	return updatePluginSyncStore(() => normalized, path);
}
