/**
 * Rotation Strategy Module
 *
 * Implements health-based account selection with token bucket rate limiting.
 * Ported from antigravity-auth rotation logic for optimal account rotation
 * when rate limits are encountered.
 */

import { createLogger } from "./logger.js";

const log = createLogger("rotation");

// ============================================================================
// Health Score Tracking
// ============================================================================

export interface HealthScoreConfig {
	/** Points added on successful request */
	successDelta: number;
	/** Points deducted on rate limit (negative) */
	rateLimitDelta: number;
	/** Points deducted on other failures (negative) */
	failureDelta: number;
	/** Maximum health score */
	maxScore: number;
	/** Minimum health score */
	minScore: number;
	/** Points recovered per hour of inactivity */
	passiveRecoveryPerHour: number;
}

export const DEFAULT_HEALTH_SCORE_CONFIG: HealthScoreConfig = {
	successDelta: 1,
	rateLimitDelta: -10,
	failureDelta: -20,
	maxScore: 100,
	minScore: 0,
	passiveRecoveryPerHour: 2,
};

interface HealthEntry {
	score: number;
	lastUpdated: number;
	consecutiveFailures: number;
}

type TrackerKey = number | string;

function normalizeAccountTrackerKey(accountKey: TrackerKey): string {
	return typeof accountKey === "number" ? `${accountKey}` : accountKey;
}

function normalizeQuotaTrackerKey(quotaKey?: string): string | null {
	return quotaKey ?? null;
}

function getNestedTrackerEntry<T>(
	entries: Map<string, Map<string | null, T>>,
	accountKey: TrackerKey,
	quotaKey?: string,
): T | undefined {
	return entries
		.get(normalizeAccountTrackerKey(accountKey))
		?.get(normalizeQuotaTrackerKey(quotaKey));
}

function setNestedTrackerEntry<T>(
	entries: Map<string, Map<string | null, T>>,
	accountKey: TrackerKey,
	quotaKey: string | undefined,
	value: T,
): void {
	const normalizedAccountKey = normalizeAccountTrackerKey(accountKey);
	const normalizedQuotaKey = normalizeQuotaTrackerKey(quotaKey);
	let scoped = entries.get(normalizedAccountKey);
	if (!scoped) {
		scoped = new Map();
		entries.set(normalizedAccountKey, scoped);
	}
	scoped.set(normalizedQuotaKey, value);
}

function deleteNestedTrackerEntry<T>(
	entries: Map<string, Map<string | null, T>>,
	accountKey: TrackerKey,
	quotaKey?: string,
): void {
	const normalizedAccountKey = normalizeAccountTrackerKey(accountKey);
	const scoped = entries.get(normalizedAccountKey);
	if (!scoped) return;
	scoped.delete(normalizeQuotaTrackerKey(quotaKey));
	if (scoped.size === 0) entries.delete(normalizedAccountKey);
}

/**
 * Tracks health scores for accounts to prioritize healthy accounts.
 * Accounts with higher health scores are preferred for selection.
 */
export class HealthScoreTracker {
	private entries: Map<string, Map<string | null, HealthEntry>> = new Map();
	private config: HealthScoreConfig;

	constructor(config: Partial<HealthScoreConfig> = {}) {
		this.config = { ...DEFAULT_HEALTH_SCORE_CONFIG, ...config };
	}

	private getEntry(accountKey: TrackerKey, quotaKey?: string): HealthEntry | undefined {
		return getNestedTrackerEntry(this.entries, accountKey, quotaKey);
	}

	private setEntry(accountKey: TrackerKey, quotaKey: string | undefined, entry: HealthEntry): void {
		setNestedTrackerEntry(this.entries, accountKey, quotaKey, entry);
	}

	private applyPassiveRecovery(entry: HealthEntry, now = Date.now()): number {
		const hoursSinceUpdate = (now - entry.lastUpdated) / (1000 * 60 * 60);
		const recovery = hoursSinceUpdate * this.config.passiveRecoveryPerHour;
		return Math.min(entry.score + recovery, this.config.maxScore);
	}

	getScore(accountKey: TrackerKey, quotaKey?: string, now = Date.now()): number {
		const entry = this.getEntry(accountKey, quotaKey);
		if (!entry) return this.config.maxScore;
		return this.applyPassiveRecovery(entry, now);
	}

	getConsecutiveFailures(accountKey: TrackerKey, quotaKey?: string): number {
		return this.getEntry(accountKey, quotaKey)?.consecutiveFailures ?? 0;
	}

	recordSuccess(accountKey: TrackerKey, quotaKey?: string): void {
		const entry = this.getEntry(accountKey, quotaKey);
		const baseScore = entry
			? this.applyPassiveRecovery(entry)
			: this.config.maxScore;
		const newScore = Math.min(
			baseScore + this.config.successDelta,
			this.config.maxScore,
		);
		this.setEntry(accountKey, quotaKey, {
			score: newScore,
			lastUpdated: Date.now(),
			consecutiveFailures: 0,
		});
	}

	recordRateLimit(accountKey: TrackerKey, quotaKey?: string): void {
		const entry = this.getEntry(accountKey, quotaKey);
		const baseScore = entry
			? this.applyPassiveRecovery(entry)
			: this.config.maxScore;
		const newScore = Math.max(
			baseScore + this.config.rateLimitDelta,
			this.config.minScore,
		);
		this.setEntry(accountKey, quotaKey, {
			score: newScore,
			lastUpdated: Date.now(),
			consecutiveFailures: (entry?.consecutiveFailures ?? 0) + 1,
		});
	}

	recordFailure(accountKey: TrackerKey, quotaKey?: string): void {
		const entry = this.getEntry(accountKey, quotaKey);
		const baseScore = entry
			? this.applyPassiveRecovery(entry)
			: this.config.maxScore;
		const newScore = Math.max(
			baseScore + this.config.failureDelta,
			this.config.minScore,
		);
		this.setEntry(accountKey, quotaKey, {
			score: newScore,
			lastUpdated: Date.now(),
			consecutiveFailures: (entry?.consecutiveFailures ?? 0) + 1,
		});
	}

	reset(accountKey: TrackerKey, quotaKey?: string): void {
		deleteNestedTrackerEntry(this.entries, accountKey, quotaKey);
	}

	clear(): void {
		this.entries.clear();
	}

	clearNumericKeysAtOrAbove(startIndex: number): void {
		for (const key of this.entries.keys()) {
			if (/^\d+$/.test(key) && Number(key) >= startIndex) {
				this.entries.delete(key);
			}
		}
	}

	/**
	 * Delete every entry (across all quota-key variants) for a given account key.
	 * Used when an account is removed so a later re-add of the same identity does
	 * not inherit stale health penalties (accounts-02).
	 */
	clearAccountKey(accountKey: TrackerKey): void {
		this.entries.delete(normalizeAccountTrackerKey(accountKey));
	}
}

// ============================================================================
// Token Bucket Rate Limiting
// ============================================================================

export interface TokenBucketConfig {
	/** Maximum tokens in bucket */
	maxTokens: number;
	/** Tokens regenerated per minute */
	tokensPerMinute: number;
}

export const DEFAULT_TOKEN_BUCKET_CONFIG: TokenBucketConfig = {
	maxTokens: 50,
	tokensPerMinute: 6,
};

// Must cover the full request lifetime so a token consumed at request start can
// still be refunded when the request fails at the very end. The runtime proxy
// refunds on network error / upstream timeout, and the default fetch timeout is
// 60_000ms (config.ts fetchTimeoutMs) — measured AFTER token consumption and a
// token refresh. 90_000ms = that 60s timeout plus slack for the refresh and
// processing, so a genuinely timed-out request's token is reversed instead of
// leaking (gradual token-bucket starvation -> spurious token-exhausted skips).
const TOKEN_REFUND_WINDOW_MS = 90_000;

interface TokenBucketEntry {
	tokens: number;
	lastRefill: number;
	consumptions: number[];
}

/**
 * Client-side token bucket for rate limiting requests per account.
 * Prevents sending requests to accounts that are likely to be rate-limited.
 */
export class TokenBucketTracker {
	private buckets: Map<string, Map<string | null, TokenBucketEntry>> = new Map();
	private config: TokenBucketConfig;

	constructor(config: Partial<TokenBucketConfig> = {}) {
		this.config = { ...DEFAULT_TOKEN_BUCKET_CONFIG, ...config };
	}

	private getEntry(accountKey: TrackerKey, quotaKey?: string): TokenBucketEntry | undefined {
		return getNestedTrackerEntry(this.buckets, accountKey, quotaKey);
	}

	private setEntry(accountKey: TrackerKey, quotaKey: string | undefined, entry: TokenBucketEntry): void {
		setNestedTrackerEntry(this.buckets, accountKey, quotaKey, entry);
	}

	private refillTokens(entry: TokenBucketEntry, now = Date.now()): number {
		const minutesSinceRefill = (now - entry.lastRefill) / (1000 * 60);
		const tokensToAdd = minutesSinceRefill * this.config.tokensPerMinute;
		return Math.min(entry.tokens + tokensToAdd, this.config.maxTokens);
	}

	getTokens(accountKey: TrackerKey, quotaKey?: string, now = Date.now()): number {
		const entry = this.getEntry(accountKey, quotaKey);
		if (!entry) return this.config.maxTokens;
		return this.refillTokens(entry, now);
	}

	/** Milliseconds until the bucket next reaches one token; 0 when one is available. */
	getTimeUntilNextToken(accountKey: TrackerKey, quotaKey?: string): number | null {
		if (!(this.config.tokensPerMinute > 0)) return null;
		const currentTokens = this.getTokens(accountKey, quotaKey);
		if (currentTokens >= 1) return 0;
		return Math.ceil(((1 - currentTokens) / this.config.tokensPerMinute) * 60_000);
	}

	/**
	 * Attempt to consume a token. Returns true if successful, false if bucket is empty.
	 */
	tryConsume(accountKey: TrackerKey, quotaKey?: string): boolean {
		const entry = this.getEntry(accountKey, quotaKey);
		const currentTokens = entry
			? this.refillTokens(entry)
			: this.config.maxTokens;

		if (currentTokens < 1) {
			return false;
		}

		const now = Date.now();
		const cutoff = now - TOKEN_REFUND_WINDOW_MS;
		const consumptions = (entry?.consumptions ?? []).filter(
			(timestamp) => timestamp >= cutoff,
		);
		consumptions.push(now);

		this.setEntry(accountKey, quotaKey, {
			tokens: currentTokens - 1,
			lastRefill: now,
			consumptions,
		});
		return true;
	}

	/**
	 * Attempt to refund a token consumed within the refund window.
	 * Use this when a request fails due to network errors (not rate limits).
	 * @returns true if refund was successful, false if no valid consumption found
	 */
	refundToken(accountKey: TrackerKey, quotaKey?: string): boolean {
		const entry = this.getEntry(accountKey, quotaKey);
		if (!entry || entry.consumptions.length === 0) return false;

		const now = Date.now();
		const cutoff = now - TOKEN_REFUND_WINDOW_MS;

		const validIndex = entry.consumptions.findIndex(
			(timestamp) => timestamp >= cutoff,
		);
		if (validIndex === -1) return false;

		entry.consumptions.splice(validIndex, 1);
		const currentTokens = this.refillTokens(entry);
		this.setEntry(accountKey, quotaKey, {
			tokens: Math.min(currentTokens + 1, this.config.maxTokens),
			lastRefill: now,
			consumptions: entry.consumptions,
		});

		return true;
	}

	/**
	 * Drain tokens on rate limit to prevent immediate retries.
	 */
	drain(
		accountKey: TrackerKey,
		quotaKey?: string,
		drainAmount: number = 10,
	): void {
		const entry = this.getEntry(accountKey, quotaKey);
		const currentTokens = entry
			? this.refillTokens(entry)
			: this.config.maxTokens;
		this.setEntry(accountKey, quotaKey, {
			tokens: Math.max(0, currentTokens - drainAmount),
			lastRefill: Date.now(),
			consumptions: entry?.consumptions ?? [],
		});
	}

	reset(accountKey: TrackerKey, quotaKey?: string): void {
		deleteNestedTrackerEntry(this.buckets, accountKey, quotaKey);
	}

	clear(): void {
		this.buckets.clear();
	}

	clearNumericKeysAtOrAbove(startIndex: number): void {
		for (const key of this.buckets.keys()) {
			if (/^\d+$/.test(key) && Number(key) >= startIndex) {
				this.buckets.delete(key);
			}
		}
	}

	/**
	 * Delete every bucket (across all quota-key variants) for a given account key,
	 * so a removed-then-re-added account does not inherit stale token state
	 * (accounts-02).
	 */
	clearAccountKey(accountKey: TrackerKey): void {
		this.buckets.delete(normalizeAccountTrackerKey(accountKey));
	}
}

// ============================================================================
// Hybrid Account Selection
// ============================================================================

export interface AccountWithMetrics {
	index: number;
	trackerKey?: TrackerKey;
	isAvailable: boolean;
	/** Runtime gate that made an unavailable account ineligible, for diagnostics. */
	unavailableReason?: string;
	lastUsed: number;
}

export interface HybridSelectionConfig {
	/** Weight for health score (default: 2) */
	healthWeight: number;
	/** Weight for token count (default: 5) */
	tokenWeight: number;
	/** Weight for freshness/last used (default: 2) */
	freshnessWeight: number;
}

const DEFAULT_HYBRID_SELECTION_CONFIG: HybridSelectionConfig = {
	healthWeight: 2,
	tokenWeight: 5,
	freshnessWeight: 2.0,
};

/**
 * Selects the best account using a hybrid scoring strategy.
 *
 * Score = (health * healthWeight) + (tokens * tokenWeight) + (freshness * freshnessWeight)
 *
 * Where:
 * - health: Account health score (0-100)
 * - tokens: Available tokens in bucket (0-maxTokens)
 * - freshness: Hours since last used (higher = more fresh for rotation)
 */
export interface HybridSelectionOptions {
	pidOffsetEnabled?: boolean;
	scoreBoostByAccount?: Record<number, number>;
	blockedAccountIndexes?: ReadonlySet<number>;
	blockedReasonByAccount?: Record<number, string>;
}

/**
 * Named-parameter alternative for selectHybridAccount to avoid brittle positional arguments.
 */
export interface SelectHybridAccountParams {
	accounts: AccountWithMetrics[];
	healthTracker: HealthScoreTracker;
	tokenTracker: TokenBucketTracker;
	quotaKey?: string;
	config?: Partial<HybridSelectionConfig>;
	options?: HybridSelectionOptions;
}

/**
 * Selects the best account from a set using a weighted hybrid score composed of health, token availability, and freshness.
 *
 * @param accounts - Candidate accounts with availability (`isAvailable`) and last-used timestamp (`lastUsed`); when none are available the least-recently-used account is returned.
 * @param healthTracker - Tracker used to obtain per-account health scores (scoped by `quotaKey` when provided).
 * @param tokenTracker - Tracker used to obtain per-account token counts (scoped by `quotaKey` when provided). Logged token values are rounded for telemetry and sensitive tokens are not emitted.
 * @param quotaKey - Optional quota key to scope health and token lookups.
 * @param config - Partial selection weights that override defaults (healthWeight, tokenWeight, freshnessWeight).
 * @param options - Selection options. `pidOffsetEnabled` adds a small PID-based deterministic offset to distribute selection across processes. `scoreBoostByAccount` is an optional per-account numeric boost keyed by account index.
 * @returns The chosen AccountWithMetrics for the next request, or `null` if no accounts exist.
 *
 * Concurrency & environment notes:
 * - Selection is deterministic given the same inputs except when `pidOffsetEnabled` is used to bias selection per-process.
 * - The function is purely in-memory and performs no filesystem operations (no Windows filesystem considerations).
 */
export function selectHybridAccount(
	params: SelectHybridAccountParams,
): AccountWithMetrics | null;
export function selectHybridAccount(
	accounts: AccountWithMetrics[],
	healthTracker: HealthScoreTracker,
	tokenTracker: TokenBucketTracker,
	quotaKey?: string,
	config?: Partial<HybridSelectionConfig>,
	options?: HybridSelectionOptions,
): AccountWithMetrics | null;
export function selectHybridAccount(
	accountsOrParams: AccountWithMetrics[] | SelectHybridAccountParams,
	healthTracker?: HealthScoreTracker,
	tokenTracker?: TokenBucketTracker,
	quotaKey?: string,
	config: Partial<HybridSelectionConfig> = {},
	options: HybridSelectionOptions = {},
): AccountWithMetrics | null {
	const namedParams =
		!Array.isArray(accountsOrParams) &&
		accountsOrParams !== null &&
		typeof accountsOrParams === "object"
			? accountsOrParams
			: null;
	const resolvedAccounts = namedParams
		? namedParams.accounts
		: accountsOrParams;
	const resolvedHealthTracker = namedParams
		? namedParams.healthTracker
		: healthTracker;
	const resolvedTokenTracker = namedParams
		? namedParams.tokenTracker
		: tokenTracker;
	const resolvedQuotaKey = namedParams ? namedParams.quotaKey : quotaKey;
	const resolvedConfig = namedParams ? (namedParams.config ?? {}) : config;
	const resolvedOptions = namedParams ? (namedParams.options ?? {}) : options;

	if (!Array.isArray(resolvedAccounts)) {
		throw new TypeError("selectHybridAccount requires accounts to be an array");
	}
	if (!resolvedHealthTracker || !resolvedTokenTracker) {
		throw new TypeError(
			"selectHybridAccount requires healthTracker and tokenTracker",
		);
	}

	const cfg = { ...DEFAULT_HYBRID_SELECTION_CONFIG, ...resolvedConfig };
	const blockedAccountIndexes = resolvedOptions.blockedAccountIndexes;

	const now = Date.now();
	let availableCount = 0;
	let firstAvailable: AccountWithMetrics | null = null;
	let bestAccount: AccountWithMetrics | null = null;
	let bestScore = -Infinity;

	// PID offset: distribute account selection across parallel processes
	// Each process gets a small deterministic bonus based on its PID
	const pidBonus = resolvedOptions.pidOffsetEnabled
		? (process.pid % 100) * 0.01
		: 0;
	const scoreBoostByAccount = resolvedOptions.scoreBoostByAccount;
	const pidOffsetEnabled = resolvedOptions.pidOffsetEnabled === true;

	for (const account of resolvedAccounts) {
		if (!account.isAvailable || blockedAccountIndexes?.has(account.index)) {
			continue;
		}
		availableCount += 1;
		firstAvailable ??= account;

		const trackerKey = account.trackerKey ?? account.index;
		const health = resolvedHealthTracker.getScore(trackerKey, resolvedQuotaKey, now);
		const tokens = resolvedTokenTracker.getTokens(trackerKey, resolvedQuotaKey, now);
		const hoursSinceUsed = (now - account.lastUsed) / (1000 * 60 * 60);

		const capabilityBoost =
			typeof scoreBoostByAccount?.[account.index] === "number"
				? (scoreBoostByAccount[account.index] ?? 0)
				: 0;
		const safeCapabilityBoost = Number.isFinite(capabilityBoost)
			? capabilityBoost
			: 0;

		let score =
			health * cfg.healthWeight +
			tokens * cfg.tokenWeight +
			hoursSinceUsed * cfg.freshnessWeight +
			safeCapabilityBoost;

		// PID-based offset distributes selection across parallel agents
		if (pidOffsetEnabled) {
			score +=
				((account.index * 0.131 + pidBonus) % 1) * cfg.freshnessWeight * 0.1;
		}

		if (score > bestScore) {
			bestScore = score;
			bestAccount = account;
		}
	}

	// Contract: if NO account is currently available (all cooling down, rate-limited,
	// circuit-open, or otherwise blocked) the selector returns null rather than
	// handing back a known-unavailable candidate via an LRU fallback. Returning an
	// unavailable account caused avoidable churn when the fetch loop trusted the
	// result without re-validating (AUDIT-H2 / D-01). The caller is now responsible
	// for surfacing the "no available accounts" condition (pool-wide cooldown,
	// fast-fail, etc.) instead of retrying through a blocked candidate.
	if (availableCount === 0) {
		return null;
	}
	if (availableCount === 1) return firstAvailable;

	if (bestAccount) {
		const trackerKey = bestAccount.trackerKey ?? bestAccount.index;
		const health = resolvedHealthTracker.getScore(trackerKey, resolvedQuotaKey, now);
		const tokens = resolvedTokenTracker.getTokens(trackerKey, resolvedQuotaKey, now);
		log.debug("Selected account", {
			index: bestAccount.index,
			health: Math.round(health),
			tokens: Math.round(tokens),
			score: Math.round(bestScore),
			candidateCount: availableCount,
		});
	}

	return bestAccount;
}

// ============================================================================
// Trace-mode Selection (non-mutating, diagnostic)
// ============================================================================

/**
 * Per-candidate score breakdown emitted by `selectHybridAccountTraced`.
 *
 * Values are captured live from the same inputs and weights used by
 * `selectHybridAccount`, so the trace is faithful to production selection.
 * Tokens/health are reported as raw (unrounded) numbers so callers can
 * display exact values or round for presentation.
 */
export interface HybridSelectionCandidateTrace {
	index: number;
	trackerKey: TrackerKey;
	isAvailable: boolean;
	lastUsed: number;
	health: number;
	tokens: number;
	hoursSinceUsed: number;
	capabilityBoost: number;
	pidBonus: number;
	score: number;
	reason?: string;
}

export interface HybridSelectionTraceResult {
	selected: AccountWithMetrics | null;
	selectedIndex: number | null;
	selectionReason: string;
	candidates: HybridSelectionCandidateTrace[];
	config: HybridSelectionConfig;
	quotaKey?: string;
	availableCount: number;
}

export interface SelectHybridAccountTracedParams {
	accounts: AccountWithMetrics[];
	healthTracker: HealthScoreTracker;
	tokenTracker: TokenBucketTracker;
	quotaKey?: string;
	config?: Partial<HybridSelectionConfig>;
	options?: HybridSelectionOptions;
}

/**
 * Non-mutating variant of {@link selectHybridAccount} that returns the winning
 * account alongside a per-candidate score breakdown.
 *
 * The scoring logic mirrors `selectHybridAccount` exactly (same weights, same
 * availability gating, same PID offset behaviour, same capability boost), so
 * this function can be used by diagnostic commands (e.g. `codex-multi-auth
 * why-selected --now`) without drifting from production selection. Candidates
 * are returned sorted by descending score.
 *
 * No mutation of trackers or account state occurs; this is purely a read.
 */
export function selectHybridAccountTraced(
	params: SelectHybridAccountTracedParams,
): HybridSelectionTraceResult {
	const cfg = { ...DEFAULT_HYBRID_SELECTION_CONFIG, ...(params.config ?? {}) };
	const options = params.options ?? {};
	const quotaKey = params.quotaKey;
	const now = Date.now();
	const pidBonus = options.pidOffsetEnabled ? (process.pid % 100) * 0.01 : 0;

	const accounts = Array.isArray(params.accounts) ? params.accounts : [];
	const blockedAccountIndexes = options.blockedAccountIndexes;
	const availableAccounts = accounts.filter(
		(account) =>
			account.isAvailable && !blockedAccountIndexes?.has(account.index),
	);

	const candidates: HybridSelectionCandidateTrace[] = accounts.map(
		(account) => {
			const trackerKey: TrackerKey = account.trackerKey ?? account.index;
			const health = params.healthTracker.getScore(trackerKey, quotaKey);
			const tokens = params.tokenTracker.getTokens(trackerKey, quotaKey);
			const hoursSinceUsed = (now - account.lastUsed) / (1000 * 60 * 60);

			const rawCapabilityBoost =
				typeof options.scoreBoostByAccount?.[account.index] === "number"
					? (options.scoreBoostByAccount[account.index] ?? 0)
					: 0;
			const capabilityBoost = Number.isFinite(rawCapabilityBoost)
				? rawCapabilityBoost
				: 0;

			let score =
				health * cfg.healthWeight +
				tokens * cfg.tokenWeight +
				hoursSinceUsed * cfg.freshnessWeight +
				capabilityBoost;

			if (options.pidOffsetEnabled) {
				score +=
					((account.index * 0.131 + pidBonus) % 1) * cfg.freshnessWeight * 0.1;
			}

			const blocked = blockedAccountIndexes?.has(account.index) ?? false;
			return {
				index: account.index,
				trackerKey,
				isAvailable: account.isAvailable && !blocked,
				lastUsed: account.lastUsed,
				health,
				tokens,
				hoursSinceUsed,
				capabilityBoost,
				pidBonus: options.pidOffsetEnabled ? pidBonus : 0,
				score,
				reason: blocked
					? (options.blockedReasonByAccount?.[account.index] ??
						"policy-blocked")
				: account.isAvailable
						? undefined
						: (account.unavailableReason ??
							"unavailable (rate-limited, cooling down, or circuit open)"),
			};
		},
	);

	candidates.sort((a, b) => b.score - a.score);

	let selected: AccountWithMetrics | null = null;
	let selectionReason = "no accounts provided";

	if (accounts.length === 0) {
		selectionReason = "no accounts configured";
	} else if (availableAccounts.length === 0) {
		// AUDIT-H2 / D-01 contract: when no account is available, selection
		// returns null rather than a blocked LRU candidate. The trace variant
		// mirrors the production contract so why-selected diagnostics match
		// actual selection behaviour.
		selected = null;
		selectionReason =
			"all accounts unavailable (rate-limited, cooling down, or circuit open)";
	} else if (availableAccounts.length === 1) {
		selected = availableAccounts[0] ?? null;
		selectionReason = "single available account";
	} else {
		const bestCandidate = candidates.find((candidate) => candidate.isAvailable);
		if (bestCandidate) {
			selected =
				accounts.find((account) => account.index === bestCandidate.index) ??
				null;
			selectionReason = `highest hybrid score (${bestCandidate.score.toFixed(2)}) across ${availableAccounts.length} available account(s)`;
		}
	}

	return {
		selected,
		selectedIndex: selected?.index ?? null,
		selectionReason,
		candidates,
		config: cfg,
		quotaKey,
		availableCount: availableAccounts.length,
	};
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Adds random jitter to a delay value.
 * @param baseMs - Base delay in milliseconds
 * @param jitterFactor - Jitter factor (0-1), default 0.1 (10%)
 * @returns Delay with jitter applied
 */
export function addJitter(baseMs: number, jitterFactor: number = 0.1): number {
	const jitter = baseMs * jitterFactor * (Math.random() * 2 - 1);
	return Math.max(0, Math.floor(baseMs + jitter));
}

/**
 * Returns a random delay within a range.
 * @param minMs - Minimum delay in milliseconds
 * @param maxMs - Maximum delay in milliseconds
 * @returns Random delay within range
 */
export function randomDelay(minMs: number, maxMs: number): number {
	return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

export interface ExponentialBackoffOptions {
	attempt: number;
	baseMs?: number;
	maxMs?: number;
	jitterFactor?: number;
}

/**
 * Calculates exponential backoff with jitter.
 * @param attempt - Attempt number (1-based)
 * @param baseMs - Base delay in milliseconds
 * @param maxMs - Maximum delay in milliseconds
 * @param jitterFactor - Jitter factor (0-1)
 * @returns Backoff delay with jitter
 */
export function exponentialBackoff(options: ExponentialBackoffOptions): number;
export function exponentialBackoff(
	attempt: number,
	baseMs?: number,
	maxMs?: number,
	jitterFactor?: number,
): number;
export function exponentialBackoff(
	attemptOrOptions: number | ExponentialBackoffOptions,
	baseMs: number = 1000,
	maxMs: number = 60000,
	jitterFactor: number = 0.1,
): number {
	const useNamedParams =
		typeof attemptOrOptions === "object" && attemptOrOptions !== null;
	const normalizedAttempt = useNamedParams
		? (attemptOrOptions as ExponentialBackoffOptions).attempt
		: attemptOrOptions;
	const normalizedBaseMs = useNamedParams
		? ((attemptOrOptions as ExponentialBackoffOptions).baseMs ?? 1000)
		: baseMs;
	const normalizedMaxMs = useNamedParams
		? ((attemptOrOptions as ExponentialBackoffOptions).maxMs ?? 60000)
		: maxMs;
	const normalizedJitterFactor = useNamedParams
		? ((attemptOrOptions as ExponentialBackoffOptions).jitterFactor ?? 0.1)
		: jitterFactor;
	if (!Number.isInteger(normalizedAttempt) || normalizedAttempt < 1) {
		throw new TypeError(
			"exponentialBackoff requires attempt to be a positive integer",
		);
	}
	if (!Number.isFinite(normalizedBaseMs) || normalizedBaseMs < 0) {
		throw new TypeError(
			"exponentialBackoff requires baseMs to be a finite non-negative number",
		);
	}
	if (!Number.isFinite(normalizedMaxMs) || normalizedMaxMs < 0) {
		throw new TypeError(
			"exponentialBackoff requires maxMs to be a finite non-negative number",
		);
	}
	if (
		!Number.isFinite(normalizedJitterFactor) ||
		normalizedJitterFactor < 0 ||
		normalizedJitterFactor > 1
	) {
		throw new TypeError(
			"exponentialBackoff requires jitterFactor to be between 0 and 1",
		);
	}
	const delay = Math.min(
		normalizedBaseMs * Math.pow(2, normalizedAttempt - 1),
		normalizedMaxMs,
	);
	return addJitter(delay, normalizedJitterFactor);
}

// ============================================================================
// Singleton Instances
// ============================================================================

let healthTrackerInstance: HealthScoreTracker | null = null;
let tokenTrackerInstance: TokenBucketTracker | null = null;

export function getHealthTracker(
	config?: Partial<HealthScoreConfig>,
): HealthScoreTracker {
	if (!healthTrackerInstance) {
		healthTrackerInstance = new HealthScoreTracker(config);
	}
	return healthTrackerInstance;
}

export function getTokenTracker(
	config?: Partial<TokenBucketConfig>,
): TokenBucketTracker {
	if (!tokenTrackerInstance) {
		tokenTrackerInstance = new TokenBucketTracker(config);
	}
	return tokenTrackerInstance;
}

export function resetTrackers(): void {
	healthTrackerInstance?.clear();
	tokenTrackerInstance?.clear();
}
