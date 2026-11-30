import { createLogger } from "./logger.js";

const log = createLogger("session-affinity");

export interface SessionAffinityOptions {
	ttlMs?: number;
	maxEntries?: number;
}

interface SessionAffinityEntry {
	accountIndex: number;
	expiresAt: number;
	lastResponseId?: string;
	updatedAt: number;
	writeVersion: number;
}

const DEFAULT_TTL_MS = 20 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 512;
const MAX_SESSION_KEY_LENGTH = 256;

/**
 * Normalize a session key by trimming surrounding whitespace and enforcing the maximum allowed length.
 *
 * This function is pure and has no side effects; it makes no filesystem-specific assumptions (including Windows) and does not perform token redaction. Callers are responsible for any concurrency control.
 *
 * @param value - The raw session key (may be `null` or `undefined`)
 * @returns The trimmed session key truncated to at most `MAX_SESSION_KEY_LENGTH` characters, or `null` if the input is missing or contains only whitespace
 */
function normalizeSessionKey(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length <= MAX_SESSION_KEY_LENGTH) return trimmed;
	return trimmed.slice(0, MAX_SESSION_KEY_LENGTH);
}

/**
 * Tracks preferred account index per session so follow-up turns stay on the
 * same account until it becomes unhealthy or stale.
 */
export class SessionAffinityStore {
	private readonly ttlMs: number;
	private readonly maxEntries: number;
	private readonly entries = new Map<string, SessionAffinityEntry>();
	private writeVersionCounter = 0;

	constructor(options: SessionAffinityOptions = {}) {
		this.ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS));
		this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
	}

	getPreferredAccountIndex(sessionKey: string | null | undefined, now = Date.now()): number | null {
		const key = normalizeSessionKey(sessionKey);
		if (!key) return null;

		const entry = this.entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= now) {
			this.entries.delete(key);
			return null;
		}
		return entry.accountIndex;
	}

	remember(sessionKey: string | null | undefined, accountIndex: number, now = Date.now()): void {
		this.rememberWithVersion(sessionKey, accountIndex, now);
	}

	rememberWithVersion(
		sessionKey: string | null | undefined,
		accountIndex: number,
		now = Date.now(),
		writeVersion?: number,
	): void {
		const key = normalizeSessionKey(sessionKey);
		if (!key) return;
		if (!Number.isFinite(accountIndex) || accountIndex < 0) return;
		const normalizedWriteVersion = this.normalizeWriteVersion(writeVersion);

		const existingEntry = this.entries.get(key);
		if (
			existingEntry &&
			existingEntry.expiresAt > now &&
			existingEntry.writeVersion > normalizedWriteVersion
		) {
			return;
		}

		this.setEntry(key, {
			accountIndex,
			expiresAt: now + this.ttlMs,
			lastResponseId: existingEntry?.lastResponseId,
			updatedAt: now,
			writeVersion: normalizedWriteVersion,
		});
	}

	getLastResponseId(sessionKey: string | null | undefined, now = Date.now()): string | null {
		const key = normalizeSessionKey(sessionKey);
		if (!key) return null;

		const entry = this.entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= now) {
			this.entries.delete(key);
			return null;
		}

		const lastResponseId =
			typeof entry.lastResponseId === "string" ? entry.lastResponseId.trim() : "";
		return lastResponseId || null;
	}

	/**
	 * Update the last response id for an existing live session.
	 *
	 * This method does not create a new affinity entry; callers that need to
	 * upsert continuation state should use `rememberWithResponseId`.
	 */
	rememberLastResponseId(
		sessionKey: string | null | undefined,
		responseId: string | null | undefined,
		now = Date.now(),
	): void {
		this.updateLastResponseId(sessionKey, responseId, now);
	}

	updateLastResponseId(
		sessionKey: string | null | undefined,
		responseId: string | null | undefined,
		now = Date.now(),
		writeVersion?: number,
	): void {
		const key = normalizeSessionKey(sessionKey);
		const normalizedResponseId = typeof responseId === "string" ? responseId.trim() : "";
		if (!key || !normalizedResponseId) return;
		const normalizedWriteVersion = this.normalizeWriteVersion(writeVersion);

		const entry = this.entries.get(key);
		if (!entry) return;
		if (entry.expiresAt <= now) {
			this.entries.delete(key);
			return;
		}
		if (entry.writeVersion > normalizedWriteVersion) {
			return;
		}

		this.setEntry(key, {
			...entry,
			expiresAt: now + this.ttlMs,
			lastResponseId: normalizedResponseId,
			updatedAt: now,
			writeVersion: normalizedWriteVersion,
		});
	}

	forgetSession(sessionKey: string | null | undefined): void {
		const key = normalizeSessionKey(sessionKey);
		if (!key) return;
		this.entries.delete(key);
	}

	forgetAccount(accountIndex: number): number {
		if (!Number.isFinite(accountIndex) || accountIndex < 0) return 0;
		let removed = 0;
		for (const [key, entry] of this.entries.entries()) {
			if (entry.accountIndex === accountIndex) {
				this.entries.delete(key);
				removed += 1;
			}
		}
		if (removed > 0) {
			log.debug("Cleared session affinity entries for account", {
				accountIndex,
				removed,
			});
		}
		return removed;
	}

	reindexAfterRemoval(removedIndex: number): number {
		if (!Number.isFinite(removedIndex) || removedIndex < 0) return 0;
		let shifted = 0;
		for (const [key, entry] of this.entries.entries()) {
			if (entry.accountIndex > removedIndex) {
				this.entries.set(key, { ...entry, accountIndex: entry.accountIndex - 1 });
				shifted += 1;
			}
		}
		return shifted;
	}

	prune(now = Date.now()): number {
		let removed = 0;
		for (const [key, entry] of this.entries.entries()) {
			if (entry.expiresAt <= now) {
				this.entries.delete(key);
				removed += 1;
			}
		}
		return removed;
	}

	/**
	 * Drop every entry in the store. Used when the CLI bumps `affinityGeneration`
	 * (via `switch`, `unpin`, or `best`) to invalidate sticky chat affinity so a
	 * manual change takes effect on the next desktop-app request even mid-thread.
	 * See issue #474.
	 */
	clearAll(): void {
		if (this.entries.size === 0) return;
		this.entries.clear();
	}

	size(): number {
		return this.entries.size;
	}

	private setEntry(key: string, entry: SessionAffinityEntry): void {
		// Reinserting moves an updated key to the Map's most-recent position, so
		// the first key is always the eviction candidate. This avoids scanning
		// every entry once the bounded store is full.
		const hadKey = this.entries.delete(key);
		if (!hadKey && this.entries.size >= this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.entries.delete(oldest);
		}

		this.entries.set(key, entry);
	}

	private normalizeWriteVersion(writeVersion?: number): number {
		if (typeof writeVersion === "number" && Number.isFinite(writeVersion)) {
			const normalized = Math.max(0, Math.floor(writeVersion));
			this.writeVersionCounter = Math.max(this.writeVersionCounter, normalized);
			return normalized;
		}
		this.writeVersionCounter += 1;
		return this.writeVersionCounter;
	}
}
