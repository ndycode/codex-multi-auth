import { existsSync, promises as fs, type Stats } from "node:fs";
import { basename, join } from "node:path";
import { getCodexMultiAuthDir } from "../runtime-paths.js";
import { logWarn } from "../logger.js";
import { isRecord, sleep } from "../utils.js";
import {
	normalizeUsageLedgerRow,
	usageRowToJsonLine,
} from "./redaction.js";
import {
	isKnownServiceTier,
	type UsageLedgerAppendInput,
	type UsageLedgerOperation,
	type UsageLedgerPaths,
	type UsageLedgerQuery,
	type UsageLedgerOutcome,
	type UsageLedgerRow,
	type UsageLedgerSource,
	type UsageSummary,
	type UsageSummaryBucket,
	type UsageSummaryGroupBy,
	type UsageSummaryQuery,
	type UsageTokenCounts,
} from "./types.js";

const USAGE_DIR_NAME = "usage";
const USAGE_LEDGER_FILE_NAME = "usage-ledger.jsonl";
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM"]);
const LOCK_RETRYABLE_FS_CODES = new Set(["EACCES", "EBUSY", "EEXIST", "EPERM"]);
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_WAIT_MS = 10_000;
const USAGE_LEDGER_FILE_CACHE_MAX_ENTRIES = 32;
const USAGE_LEDGER_FILE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
let appendQueue: Promise<void> = Promise.resolve();
const preparedUsageDirs = new Set<string>();
const PREPARED_USAGE_DIRS_MAX_ENTRIES = 128;

interface UsageLedgerFileCacheEntry {
	signature: string;
	dev: number;
	ino: number;
	size: number;
	endsWithNewline: boolean;
	rows: UsageLedgerRow[];
}

const usageLedgerFileCache = new Map<string, UsageLedgerFileCacheEntry>();
let usageLedgerFileCacheBytes = 0;

export function resetUsageLedgerReadCacheForTests(): void {
	usageLedgerFileCache.clear();
	usageLedgerFileCacheBytes = 0;
}

const VALID_SOURCES = new Set<UsageLedgerSource>([
	"runtime-proxy",
	"plugin-host",
	"local-bridge",
	"cli",
	"unknown",
]);
const VALID_OPERATIONS = new Set<UsageLedgerOperation>([
	"decisions",
	"responses",
	"images",
	"models",
	"thread-goal",
	"transcribe",
	"search",
	"realtime",
	"auth-refresh",
	"diagnostic",
	"unknown",
]);
const VALID_OUTCOMES = new Set<UsageLedgerOutcome>([
	"success",
	"failure",
	"blocked",
	"cancelled",
]);

function isRetryableFsError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && RETRYABLE_FS_CODES.has(code);
}

function isRetryableLockError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && LOCK_RETRYABLE_FS_CODES.has(code);
}

function isMissingFileError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function normalizeTimestamp(value: number | Date | string | undefined): number | null {
	if (value === undefined) return null;
	if (value instanceof Date) {
		const time = value.getTime();
		return Number.isFinite(time) ? time : null;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

async function unlinkWithRetry(path: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			await fs.unlink(path);
			return;
		} catch (error) {
			if (isMissingFileError(error)) return;
			lastError = error;
			if (!isRetryableFsError(error) || attempt >= 4) {
				throw error;
			}
			await sleep(10 * 2 ** attempt);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("usage ledger lock cleanup retry exhausted");
}

async function removeStaleLockIfNeeded(lockPath: string): Promise<boolean> {
	try {
		const stat = await statWithRetry(lockPath);
		if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) {
			return false;
		}
		await unlinkWithRetry(lockPath);
		return true;
	} catch (error) {
		if (isMissingFileError(error)) return true;
		throw error;
	}
}

async function closeLockHandleWithRetry(
	handle: Awaited<ReturnType<typeof fs.open>>,
): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			await handle.close();
			return;
		} catch (error) {
			lastError = error;
			if (!isRetryableLockError(error)) throw error;
			await sleep(Math.min(250, 10 * 2 ** attempt));
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("usage ledger lock handle close retry exhausted");
}

async function acquireAppendLock(lockPath: string): Promise<() => Promise<void>> {
	const started = Date.now();
	let attempt = 0;
	while (true) {
		let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
		try {
			handle = await fs.open(lockPath, "wx", 0o600);
			await handle.writeFile(
				JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n",
				"utf8",
			);
			const lockHandle = handle;
			let released = false;
			return async () => {
				if (released) return;
				released = true;
				let closeError: unknown;
				try {
					await closeLockHandleWithRetry(lockHandle);
				} catch (error) {
					closeError = error;
				}
				await unlinkWithRetry(lockPath);
				if (closeError) throw closeError;
			};
		} catch (error) {
			if (handle) {
				try {
					await closeLockHandleWithRetry(handle);
				} catch {
					// Best-effort cleanup after a failed lock metadata write.
				}
				await unlinkWithRetry(lockPath);
			}
			if (!isRetryableLockError(error)) {
				throw error;
			}
			await removeStaleLockIfNeeded(lockPath);
			if (Date.now() - started >= LOCK_MAX_WAIT_MS) {
				throw new Error(`Timed out waiting for usage ledger lock: ${lockPath}`);
			}
			await sleep(Math.min(250, 10 * 2 ** Math.min(attempt, 5)));
			attempt += 1;
		}
	}
}


function markUsageDirPrepared(dir: string): void {
	preparedUsageDirs.delete(dir);
	preparedUsageDirs.add(dir);
	const oldest = preparedUsageDirs.size > PREPARED_USAGE_DIRS_MAX_ENTRIES
		? preparedUsageDirs.keys().next().value
		: undefined;
	if (oldest !== undefined) preparedUsageDirs.delete(oldest);
}

async function ensureUsageDir(dir: string): Promise<void> {
	if (preparedUsageDirs.has(dir)) return;
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	markUsageDirPrepared(dir);
}

interface UsageLedgerAppendFileResult {
	beforeSignature: string | null;
	afterSignature: string | null;
	afterDev: number | null;
	afterIno: number | null;
	afterSize: number | null;
}

function usageLedgerFileSignature(stats: {
	dev: number;
	ino: number;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
}): string {
	return `${stats.dev}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;
}

async function appendFileWithRetry(path: string, line: string): Promise<UsageLedgerAppendFileResult> {
	const release = await acquireAppendLock(`${path}.lock`);
	let lastError: unknown;
	try {
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				const hadCachedRows = usageLedgerFileCache.has(path);
				const beforeStats = hadCachedRows
					? await statWithRetry(path).catch(() => null)
					: null;
				await fs.appendFile(path, line, { encoding: "utf8", mode: 0o600 });
				// A post-append stat failure must not re-enter the retry loop: the
				// row is already durable, and retrying would duplicate it. Cache
				// maintenance is best-effort, so a missing signature only skips the
				// in-place cache update. No stat is needed at all when this process
				// has no parsed rows cached for the file.
				const afterStats = hadCachedRows
					? await statWithRetry(path).catch(() => null)
					: null;
				return {
					beforeSignature: beforeStats ? usageLedgerFileSignature(beforeStats) : null,
					afterSignature: afterStats ? usageLedgerFileSignature(afterStats) : null,
					afterDev: afterStats?.dev ?? null,
					afterIno: afterStats?.ino ?? null,
					afterSize: afterStats?.size ?? null,
				};
			} catch (error) {
				lastError = error;
				if (!isRetryableFsError(error) || attempt >= 4) {
					throw error;
				}
				await sleep(10 * 2 ** attempt);
			}
		}
		throw lastError instanceof Error
			? lastError
			: new Error("usage ledger append retry exhausted");
	} finally {
		await release();
	}
}

async function runWithAppendQueue<T>(task: () => Promise<T>): Promise<T> {
	const queued = appendQueue.catch(() => undefined).then(task);
	appendQueue = queued.then(
		() => undefined,
		() => undefined,
	);
	return queued;
}

async function statWithRetry(path: string) {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			return await fs.stat(path);
		} catch (error) {
			lastError = error;
			if (!isRetryableFsError(error) || attempt >= 4) {
				throw error;
			}
			await sleep(10 * 2 ** attempt);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("usage ledger stat retry exhausted");
}

async function readFileSnapshotWithRetry(path: string): Promise<{
	content: string;
	stats: Stats;
}> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
		try {
			handle = await fs.open(path, "r");
			const stats = await handle.stat();
			const content = await handle.readFile({ encoding: "utf8" });
			return { content, stats };
		} catch (error) {
			lastError = error;
			if (!isRetryableFsError(error) || attempt >= 4) {
				throw error;
			}
			await sleep(10 * 2 ** attempt);
		} finally {
			await handle?.close().catch(() => undefined);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("usage ledger read retry exhausted");
}

async function renameWithRetry(from: string, to: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			await fs.rename(from, to);
			return;
		} catch (error) {
			lastError = error;
			if (!isRetryableFsError(error) || attempt >= 4) {
				throw error;
			}
			await sleep(10 * 2 ** attempt);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("usage ledger rotate retry exhausted");
}


function updateUsageLedgerCacheAfterAppend(
	file: string,
	row: UsageLedgerRow,
	line: string,
	result: UsageLedgerAppendFileResult,
): void {
	const cached = usageLedgerFileCache.get(file);
	if (
		!cached ||
		!cached.endsWithNewline ||
		cached.signature !== result.beforeSignature ||
		!result.afterSignature ||
		result.afterDev !== cached.dev ||
		result.afterIno !== cached.ino ||
		result.afterSize !== cached.size + Buffer.byteLength(line, "utf8")
	) {
		return;
	}
	cacheUsageLedgerRows(file, {
		signature: result.afterSignature,
		dev: cached.dev,
		ino: cached.ino,
		size: result.afterSize,
		endsWithNewline: true,
		rows: [...cached.rows, cloneUsageLedgerRow(row)],
	});
}

export function getUsageLedgerPaths(): UsageLedgerPaths {
	const dir = join(getCodexMultiAuthDir(), USAGE_DIR_NAME);
	return {
		dir,
		current: join(dir, USAGE_LEDGER_FILE_NAME),
	};
}

export async function appendUsageLedgerRow(
	input: UsageLedgerAppendInput,
): Promise<UsageLedgerRow> {
	const row = normalizeUsageLedgerRow(input);
	const { dir, current } = getUsageLedgerPaths();
	const line = usageRowToJsonLine(row);
	await runWithAppendQueue(async () => {
		await ensureUsageDir(dir);
		let appendResult: UsageLedgerAppendFileResult;
		try {
			appendResult = await appendFileWithRetry(current, line);
		} catch (error) {
			if (!isMissingFileError(error)) throw error;
			// The directory may have been removed after this process prepared it.
			// Re-create once, then surface any remaining failure unchanged.
			preparedUsageDirs.delete(dir);
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			markUsageDirPrepared(dir);
			appendResult = await appendFileWithRetry(current, line);
		}
		updateUsageLedgerCacheAfterAppend(current, row, line, appendResult);
	});
	return row;
}

function normalizeParsedUsageRow(value: unknown): UsageLedgerRow | null {
	if (!isRecord(value)) return null;
	if (value.version !== 1) return null;
	if (typeof value.id !== "string" || value.id.trim().length === 0) return null;
	if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) {
		return null;
	}
	if (!isRecord(value.tokens)) return null;

	const source =
		typeof value.source === "string" &&
		VALID_SOURCES.has(value.source as UsageLedgerSource)
			? (value.source as UsageLedgerSource)
			: "unknown";
	const operation =
		typeof value.operation === "string" &&
		VALID_OPERATIONS.has(value.operation as UsageLedgerOperation)
			? (value.operation as UsageLedgerOperation)
			: "unknown";
	const outcome =
		typeof value.outcome === "string" &&
		VALID_OUTCOMES.has(value.outcome as UsageLedgerOutcome)
			? (value.outcome as UsageLedgerOutcome)
			: "failure";
	const tokens: UsageTokenCounts = {
		inputTokens:
			typeof value.tokens.inputTokens === "number" &&
			Number.isFinite(value.tokens.inputTokens)
				? Math.max(0, Math.trunc(value.tokens.inputTokens))
				: 0,
		outputTokens:
			typeof value.tokens.outputTokens === "number" &&
			Number.isFinite(value.tokens.outputTokens)
				? Math.max(0, Math.trunc(value.tokens.outputTokens))
				: 0,
		cachedInputTokens:
			typeof value.tokens.cachedInputTokens === "number" &&
			Number.isFinite(value.tokens.cachedInputTokens)
				? Math.max(0, Math.trunc(value.tokens.cachedInputTokens))
				: 0,
		reasoningTokens:
			typeof value.tokens.reasoningTokens === "number" &&
			Number.isFinite(value.tokens.reasoningTokens)
				? Math.max(0, Math.trunc(value.tokens.reasoningTokens))
				: 0,
		totalTokens:
			typeof value.tokens.totalTokens === "number" &&
			Number.isFinite(value.tokens.totalTokens)
				? Math.max(0, Math.trunc(value.tokens.totalTokens))
				: 0,
		// Validated against the union rather than passed through: the file is
		// on disk and can be edited, and an unrecognised string would reach the
		// pricer as a tier it has no rate for. Rebuilding only the numeric
		// fields dropped this entirely, so a persisted Fast row read back as
		// standard in `usage` reports.
		...(isKnownServiceTier(value.tokens.serviceTier)
			? { serviceTier: value.tokens.serviceTier }
			: {}),
	};
	const account = isRecord(value.account)
		? {
				accountHash:
					typeof value.account.accountHash === "string" &&
					value.account.accountHash.startsWith("sha256:")
						? value.account.accountHash
						: undefined,
				emailHash:
					typeof value.account.emailHash === "string" &&
					value.account.emailHash.startsWith("sha256:")
						? value.account.emailHash
						: undefined,
				index:
					typeof value.account.index === "number" &&
					Number.isInteger(value.account.index) &&
					value.account.index >= 0
						? value.account.index
						: undefined,
			}
		: null;
	const normalizedAccount =
		account?.accountHash || account?.emailHash || account?.index !== undefined
			? account
			: null;

	return {
		version: 1,
		id: value.id,
		createdAt: value.createdAt,
		source,
		operation,
		outcome,
		model: typeof value.model === "string" ? value.model : null,
		projectKey: typeof value.projectKey === "string" ? value.projectKey : null,
		account: normalizedAccount,
		requestId: typeof value.requestId === "string" ? value.requestId : null,
		statusCode:
			typeof value.statusCode === "number" &&
			Number.isInteger(value.statusCode) &&
			value.statusCode >= 100 &&
			value.statusCode <= 599
				? value.statusCode
				: null,
		errorCode: typeof value.errorCode === "string" ? value.errorCode : null,
		durationMs:
			typeof value.durationMs === "number" && Number.isFinite(value.durationMs)
				? Math.max(0, Math.trunc(value.durationMs))
				: null,
		tokens,
		costUsd:
			typeof value.costUsd === "number" && Number.isFinite(value.costUsd)
				? Math.max(0, value.costUsd)
				: null,
	};
}

function parseJsonlRows(content: string, label: string): UsageLedgerRow[] {
	const rows: UsageLedgerRow[] = [];
	for (const [index, line] of content.split(/\r?\n/).entries()) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			const row = normalizeParsedUsageRow(parsed);
			if (row) {
				rows.push(row);
			}
		} catch (error) {
			logWarn(
				`Skipped malformed usage ledger row in ${label}:${index + 1}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	return rows;
}

async function listLedgerFiles(includeArchives: boolean): Promise<string[]> {
	const { dir, current } = getUsageLedgerPaths();
	if (!includeArchives) {
		return existsSync(current) ? [current] : [];
	}
	if (!existsSync(dir)) {
		return [];
	}
	const entries = await fs.readdir(dir);
	return entries
		.filter((entry) => /^usage-ledger(?:\.\d{8}T\d{6}\d{3}Z)?\.jsonl$/.test(entry))
		.sort()
		.map((entry) => join(dir, entry));
}

function cloneUsageLedgerRow(row: UsageLedgerRow): UsageLedgerRow {
	return {
		...row,
		account: row.account ? { ...row.account } : null,
		tokens: { ...row.tokens },
	};
}

function removeCachedUsageLedgerRows(file: string): void {
	const existing = usageLedgerFileCache.get(file);
	if (!existing) return;
	usageLedgerFileCache.delete(file);
	usageLedgerFileCacheBytes -= existing.size;
}

function cacheUsageLedgerRows(
	file: string,
	entry: UsageLedgerFileCacheEntry,
): void {
	const existing = usageLedgerFileCache.get(file);
	const existingBytes = existing?.size ?? 0;
	const prospectiveBytes =
		usageLedgerFileCacheBytes - existingBytes + entry.size;
	// Bound retained history as well as file count: rows are much larger in
	// memory than their JSONL bytes, so uncached rereads are safer than keeping
	// an unbounded active ledger alive for the process lifetime. Files beyond
	// either limit are read through rather than evicting a cyclic scan's next
	// hit and turning the cache into a complete miss on every pass.
	if (
		(!existing && usageLedgerFileCache.size >= USAGE_LEDGER_FILE_CACHE_MAX_ENTRIES) ||
		prospectiveBytes > USAGE_LEDGER_FILE_CACHE_MAX_BYTES
	) {
		removeCachedUsageLedgerRows(file);
		return;
	}
	if (existing) removeCachedUsageLedgerRows(file);
	usageLedgerFileCache.set(file, entry);
	usageLedgerFileCacheBytes += entry.size;
}

interface UsageLedgerFileRowsResult {
	rows: UsageLedgerRow[];
	dev: number;
	ino: number;
}

function usageLedgerInodeKey(stats: { dev: number; ino: number }): string {
	return `${stats.dev}:${stats.ino}`;
}

async function readUsageLedgerFileRows(file: string): Promise<UsageLedgerFileRowsResult> {
	const cached = usageLedgerFileCache.get(file);
	if (cached) {
		const stats = await statWithRetry(file);
		if (cached.signature === usageLedgerFileSignature(stats)) {
			return { rows: cached.rows, dev: stats.dev, ino: stats.ino };
		}
	}
	const snapshot = await readFileSnapshotWithRetry(file);
	const rows = parseJsonlRows(snapshot.content, basename(file));
	// If an append lands during the handle read, do not cache this snapshot at
	// all: the rows may be newer than the inode metadata captured before reading.
	// Leaving the file uncached is safe because the next read reparses it. This
	// keeps cache maintenance correct without turning read-only reports into
	// lock-taking writers.
	if (Buffer.byteLength(snapshot.content, "utf8") === snapshot.stats.size) {
		const signature = usageLedgerFileSignature(snapshot.stats);
		cacheUsageLedgerRows(file, {
			signature,
			dev: snapshot.stats.dev,
			ino: snapshot.stats.ino,
			size: snapshot.stats.size,
			endsWithNewline: snapshot.content.length === 0 || snapshot.content.endsWith("\n"),
			rows,
		});
	}
	return { rows, dev: snapshot.stats.dev, ino: snapshot.stats.ino };
}

function filterRows(
	rows: UsageLedgerRow[],
	query: UsageLedgerQuery,
): UsageLedgerRow[] {
	const since = normalizeTimestamp(query.since);
	const until = normalizeTimestamp(query.until);
	return rows.filter((row) => {
		if (since !== null && row.createdAt < since) return false;
		if (until !== null && row.createdAt > until) return false;
		return true;
	});
}

export async function readUsageLedgerRows(
	query: UsageLedgerQuery = {},
): Promise<UsageLedgerRow[]> {
	const rows: UsageLedgerRow[] = [];
	const includeArchives = query.includeArchives === true;
	const { current } = getUsageLedgerPaths();
	const pendingFiles = await listLedgerFiles(includeArchives);
	const queuedFiles = new Set(pendingFiles);
	const readInodeKeys = new Set<string>();
	const queueNewlyDiscoveredLedgerFiles = async (): Promise<void> => {
		for (const candidate of await listLedgerFiles(true)) {
			if (queuedFiles.has(candidate)) continue;
			// Rotation renames rather than copies the active file. If that inode
			// was already read under the active path, queueing the archive would
			// count the same rows twice; if the active path now holds a replacement
			// inode, the archive still has to be queued so its rows are not lost.
			const stats = await statWithRetry(candidate).catch(() => null);
			if (stats && readInodeKeys.has(usageLedgerInodeKey(stats))) {
				queuedFiles.add(candidate);
				continue;
			}
			queuedFiles.add(candidate);
			pendingFiles.push(candidate);
		}
	};
	let index = 0;
	let reconciledArchiveScan = false;
	while (index < pendingFiles.length) {
		for (; index < pendingFiles.length; index += 1) {
			const file = pendingFiles[index]!;
			try {
				const result = await readUsageLedgerFileRows(file);
				readInodeKeys.add(usageLedgerInodeKey(result));
				rows.push(...result.rows.map(cloneUsageLedgerRow));
			} catch (error) {
				if (includeArchives && file === current && isMissingFileError(error)) {
					await queueNewlyDiscoveredLedgerFiles();
				}
				logWarn(
					`Failed to read usage ledger ${basename(file)}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		if (!includeArchives || reconciledArchiveScan) break;
		reconciledArchiveScan = true;
		// Rotation can complete before the active-path read, leaving a replacement
		// active file that reads successfully and never triggers the ENOENT path.
		// Reconcile the archive listing once at scan end. Inode continuity makes
		// this safe: an archive produced after the original active file was read
		// is the same inode already represented in rows, while one produced before
		// a replacement active file was read is a different inode that must be read.
		await queueNewlyDiscoveredLedgerFiles();
	}
	return filterRows(rows, query).sort((a, b) => a.createdAt - b.createdAt);
}

function createBucket(key: string): UsageSummaryBucket {
	return {
		key,
		requests: 0,
		successes: 0,
		failures: 0,
		blocked: 0,
		cancelled: 0,
		inputTokens: 0,
		outputTokens: 0,
		cachedInputTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		costUsd: 0,
		unpricedRequests: 0,
	};
}

function getBucketKey(row: UsageLedgerRow, by: UsageSummaryGroupBy): string {
	switch (by) {
		case "account":
			return row.account?.accountHash ?? row.account?.emailHash ?? "unknown";
		case "project":
			return row.projectKey ?? "global";
		case "outcome":
			return row.outcome;
		case "day":
			return new Date(row.createdAt).toISOString().slice(0, 10);
		case "model":
			return row.model ?? "unknown";
	}
}

function addRowToBucket(bucket: UsageSummaryBucket, row: UsageLedgerRow): void {
	bucket.requests += 1;
	if (row.outcome === "success") bucket.successes += 1;
	if (row.outcome === "failure") bucket.failures += 1;
	if (row.outcome === "blocked") bucket.blocked += 1;
	if (row.outcome === "cancelled") bucket.cancelled += 1;
	bucket.inputTokens += row.tokens.inputTokens;
	bucket.outputTokens += row.tokens.outputTokens;
	bucket.cachedInputTokens += row.tokens.cachedInputTokens;
	bucket.reasoningTokens += row.tokens.reasoningTokens;
	bucket.totalTokens += row.tokens.totalTokens;
	bucket.costUsd = Number((bucket.costUsd + (row.costUsd ?? 0)).toFixed(8));
	// Only rows that actually consumed tokens count as unpriced spend. A blocked
	// or cancelled request carries no tokens and no cost, and must not make a
	// cost budget unevaluable.
	if (row.costUsd === null && row.tokens.totalTokens > 0) {
		bucket.unpricedRequests += 1;
	}
}

function summarizeFilteredSortedRows(
	filteredRows: UsageLedgerRow[],
	query: UsageSummaryQuery,
): UsageSummary {
	const by = query.by ?? "model";
	const totals = createBucket("total");
	const buckets = new Map<string, UsageSummaryBucket>();
	for (const row of filteredRows) {
		addRowToBucket(totals, row);
		const key = getBucketKey(row, by);
		const bucket = buckets.get(key) ?? createBucket(key);
		addRowToBucket(bucket, row);
		buckets.set(key, bucket);
	}

	return {
		since: normalizeTimestamp(query.since),
		until: normalizeTimestamp(query.until),
		by,
		totals,
		buckets: [...buckets.values()].sort((a, b) =>
			a.key.localeCompare(b.key),
		),
	};
}

export function summarizeUsageRows(
	rows: UsageLedgerRow[],
	query: UsageSummaryQuery = {},
): UsageSummary {
	const filteredRows = filterRows(rows, query).sort(
		(a, b) => a.createdAt - b.createdAt,
	);
	return summarizeFilteredSortedRows(filteredRows, query);
}

export async function summarizeUsageLedger(
	query: UsageSummaryQuery = {},
): Promise<UsageSummary> {
	// readUsageLedgerRows already applies the same time filter and ordering;
	// aggregating those rows directly avoids a second full filter+sort.
	return summarizeFilteredSortedRows(await readUsageLedgerRows(query), query);
}

export async function rotateUsageLedger(options: {
	now?: number;
	ifLargerThanBytes?: number;
} = {}): Promise<string | null> {
	const { dir, current } = getUsageLedgerPaths();
	return runWithAppendQueue(async () => {
		// Rotation must recreate a directory removed after this process prepared it.
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		markUsageDirPrepared(dir);
		const release = await acquireAppendLock(`${current}.lock`);
		try {
			if (!existsSync(current)) {
				return null;
			}
			const stat = await statWithRetry(current);
			if (
				typeof options.ifLargerThanBytes === "number" &&
				stat.size <= options.ifLargerThanBytes
			) {
				return null;
			}
			const stamp = new Date(options.now ?? Date.now())
				.toISOString()
				.replace(/[-:]/g, "")
				.replace(".", "");
			const rotated = join(dir, `usage-ledger.${stamp}.jsonl`);
			await renameWithRetry(current, rotated);
			return rotated;
		} finally {
			await release();
		}
	});
}

export function resetUsageLedgerQueueForTests(): void {
	appendQueue = Promise.resolve();
	preparedUsageDirs.clear();
	usageLedgerFileCache.clear();
}
