import { MAX_RATE_LIMIT_DELAY_MS, RATE_LIMIT_CACHE_TTL_MS } from "./constants.js";
import { quotaLeftPercentFromUsed } from "./quota-readiness.js";

export interface QuotaSchedulerWindow {
	usedPercent?: number;
	windowMinutes?: number;
	resetAtMs?: number;
	/** Original timestamp when a later frame did not report this window's usage. */
	usageObservedAt?: number;
}

export interface QuotaSchedulerSnapshot {
	status: number;
	primary: QuotaSchedulerWindow;
	secondary: QuotaSchedulerWindow;
	updatedAt: number;
	/** Retry-after from markRateLimited, independent of measured quota windows. */
	rateLimitedUntilMs?: number;
}

export interface QuotaDeferralDecision {
	defer: boolean;
	waitMs: number;
	reason?: "rate-limit" | "quota-near-exhaustion";
	/**
	 * Set when a near-exhaustion deferral comes only from a per-account
	 * `min-remaining` floor: the pool-wide thresholds alone would not defer.
	 * `waitMs` is then capped at {@link QUOTA_FLOOR_RECHECK_MS} so callers that
	 * persist the bench re-check it against the live policy soon, and callers
	 * should not charge the account's health for it. Implies
	 * `accountFloorCrossed`.
	 */
	accountFloor?: true;
	/**
	 * Set when a near-exhaustion deferral crosses an explicit per-account
	 * floor, whether or not a pool threshold also applies. The account still
	 * has the quota that floor reserves, so a fresh native usage permission or
	 * a recovery read must not lift this deferral the way it lifts a
	 * pool-threshold one.
	 */
	accountFloorCrossed?: true;
}

/**
 * Longest wait an account floor adds to a deferral (a floor-only deferral
 * reports at most this; a pool block keeps its own wait). A floor is policy, not upstream
 * state: capping the recorded bench lets a lowered or cleared floor take
 * effect within this interval, while the in-memory snapshot keeps holding a
 * floor that still applies. Real 429 and pool-threshold waits are not capped,
 * and persisted deadlines merge with max, so this never shortens them.
 */
export const QUOTA_FLOOR_RECHECK_MS = 60_000;

/**
 * Per-account override of the pool-wide remaining-percent thresholds, resolved
 * from the account's stored policy (`account min-remaining`). `undefined` slots
 * fall back to the scheduler's configured pool threshold.
 */
export interface QuotaThresholdOverride {
	primary?: number;
	secondary?: number;
}

export interface QuotaSchedulerOptions {
	enabled?: boolean;
	remainingPercentThresholdPrimary?: number;
	remainingPercentThresholdSecondary?: number;
	usedPercentThreshold?: number;
	maxDeferralMs?: number;
}

const DEFAULT_REMAINING_PERCENT_THRESHOLD = 5;
const DEFAULT_MAX_DEFERRAL_MS = 2 * 60 * 60_000;
const MAX_TRUSTED_RESET_AGE_MS = MAX_RATE_LIMIT_DELAY_MS;

/**
 * Return a reset wait only when the timestamp came from a recent, coherent snapshot.
 * A future timestamp from an old or clock-invalid snapshot must not extend a
 * preemptive cooldown beyond the configured fallback cap.
 */
function trustedResetWaitMs(
	window: QuotaSchedulerWindow,
	snapshot: QuotaSchedulerSnapshot,
	now: number,
): number | null {
	const resetAtMs = window.resetAtMs;
	const updatedAt = snapshot.updatedAt;
	if (
		typeof resetAtMs !== "number" ||
		!Number.isFinite(resetAtMs) ||
		typeof updatedAt !== "number" ||
		!Number.isFinite(updatedAt) ||
		updatedAt > now ||
		now - updatedAt > MAX_TRUSTED_RESET_AGE_MS
	) {
		return null;
	}
	// An explicit reset that has already passed is healthy again. Do not turn
	// an expired primary window into another fallback deferral merely because a
	// secondary window keeps the aggregate snapshot alive.
	if (resetAtMs <= now) return 0;
	return Math.min(resetAtMs - now, MAX_RATE_LIMIT_DELAY_MS);
}

/**
 * Clamp a number to the inclusive integer range [min, max] after flooring.
 *
 * @param value - The input number to be floored and clamped
 * @param min - The inclusive lower bound
 * @param max - The inclusive upper bound
 * @returns The integer result equal to `Math.floor(value)` constrained to the range between `min` and `max`
 */
function clampInt(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Effective threshold of a window an explicit per-account floor of 0 opted out
 * of preemptive benching: `usedPercent >= 100 - threshold` can never hold, so
 * only a real 429 benches that window. A pool-wide threshold of 0 still
 * benches at 100% used.
 */
const WINDOW_OPTED_OUT = Number.NEGATIVE_INFINITY;

/**
 * Resolve one slot's effective remaining-percent threshold: a valid per-account
 * override wins, anything else (absent, non-finite, out of range) falls back to
 * the pool threshold so a malformed policy row can never disable benching.
 */
function resolveThresholdOverride(override: number | undefined, fallback: number): number {
	if (typeof override !== "number" || !Number.isFinite(override)) return fallback;
	if (override < 0 || override > 100) return fallback;
	const threshold = Math.floor(override);
	return threshold === 0 ? WINDOW_OPTED_OUT : threshold;
}

/**
 * Parses a header value as a finite number and returns it when valid.
 *
 * This function is pure: it has no concurrency or filesystem side effects, does not access the Windows filesystem, and does not perform any token redaction.
 *
 * @param headers - The Headers object to read the header from
 * @param name - The name of the header to parse
 * @returns The parsed finite number from the header, or `undefined` if the header is absent or not a finite number
 */
function parseFiniteNumberHeader(headers: Headers, name: string): number | undefined {
	const raw = headers.get(name);
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse an HTTP header value as a base-10 integer.
 *
 * @param headers - The Headers object to read the value from.
 * @param name - The header name to parse.
 * @returns The parsed integer if the header exists and is a finite base-10 integer, `undefined` otherwise.
 */
function parseFiniteIntHeader(headers: Headers, name: string): number | undefined {
	const raw = headers.get(name);
	if (!raw) return undefined;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse a reset timestamp header for the given prefix and normalize it to milliseconds since the epoch.
 *
 * Interprets `<prefix>-reset-after-seconds` as a relative seconds offset from now, and `<prefix>-reset-at` as
 * either an absolute epoch seconds value or an HTTP-date; returns the corresponding millisecond timestamp or
 * `undefined` when no valid value is present.
 *
 * Concurrency: callers should treat `headers` as an immutable snapshot. Behavior is independent of Windows
 * filesystem semantics. Sensitive header values (tokens) are not logged or persisted by this function.
 *
 * @param headers - The Headers object to read values from.
 * @param prefix - Header name prefix (for example `"x-rate-limit"` to read `"x-rate-limit-reset-at"` or `"x-rate-limit-reset-after-seconds"`).
 * @returns The reset time in milliseconds since epoch, or `undefined` if no valid value is found.
 */
function parseResetAtMs(headers: Headers, prefix: string, now: number): number | undefined {
	const resetAfterSeconds = parseFiniteIntHeader(headers, `${prefix}-reset-after-seconds`);
	if (typeof resetAfterSeconds === "number" && resetAfterSeconds > 0) {
		return now + resetAfterSeconds * 1000;
	}
	const resetAtRaw = headers.get(`${prefix}-reset-at`);
	if (!resetAtRaw) return undefined;
	const trimmed = resetAtRaw.trim();
	if (/^\d+$/.test(trimmed)) {
		const parsedNumber = Number.parseInt(trimmed, 10);
		if (Number.isFinite(parsedNumber) && parsedNumber > 0) {
			return parsedNumber < 10_000_000_000 ? parsedNumber * 1000 : parsedNumber;
		}
	}
	const parsedDate = Date.parse(trimmed);
	return Number.isFinite(parsedDate) ? parsedDate : undefined;
}

/**
 * Create a quota snapshot from HTTP headers when quota signals are present.
 *
 * Parses primary and secondary used-percent and reset timestamps and produces a snapshot; returns `null` if no quota signals are present.
 *
 * Concurrency: pure and safe for concurrent calls.
 * Filesystem: does not access the filesystem (no Windows-specific behavior).
 * Token handling: does not log or persist header values; callers should redact sensitive headers before logging or storing.
 *
 * @param headers - HTTP headers to read quota signals from; may contain sensitive values
 * @param status - HTTP status code associated with the snapshot
 * @param now - Millisecond epoch used as the snapshot's `updatedAt` timestamp
 * @returns A QuotaSchedulerSnapshot built from available header values, or `null` when no signals are present
 */
export function readQuotaSchedulerSnapshot(headers: Headers, status: number, now = Date.now()): QuotaSchedulerSnapshot | null {
	const primaryPrefix = "x-codex-primary";
	const secondaryPrefix = "x-codex-secondary";
	const primaryUsed = parseFiniteNumberHeader(headers, `${primaryPrefix}-used-percent`);
	const secondaryUsed = parseFiniteNumberHeader(headers, `${secondaryPrefix}-used-percent`);
	const primaryResetAt = parseResetAtMs(headers, primaryPrefix, now);
	const secondaryResetAt = parseResetAtMs(headers, secondaryPrefix, now);
	const primaryWindowMinutes = parseFiniteIntHeader(headers, `${primaryPrefix}-window-minutes`);
	const secondaryWindowMinutes = parseFiniteIntHeader(headers, `${secondaryPrefix}-window-minutes`);

	const hasSignal =
		typeof primaryUsed === "number" ||
		typeof secondaryUsed === "number" ||
		typeof primaryResetAt === "number" ||
		typeof secondaryResetAt === "number" ||
		typeof primaryWindowMinutes === "number" ||
		typeof secondaryWindowMinutes === "number";
	if (!hasSignal) return null;

	return {
		status,
		primary: { usedPercent: primaryUsed, windowMinutes: primaryWindowMinutes, resetAtMs: primaryResetAt },
		secondary: { usedPercent: secondaryUsed, windowMinutes: secondaryWindowMinutes, resetAtMs: secondaryResetAt },
		updatedAt: now,
	};
}

/**
 * Merge partial frames by each window's usage timestamp. Retain measured
 * usage through its original cache lifetime and retain the latest frame's
 * status and retry metadata.
 */
/** Whether a frame's usage percentages count as evidence: a success, a 429, or an exhausted window. */
export function quotaSnapshotCarriesUsage(snapshot: QuotaSchedulerSnapshot, window?: QuotaSchedulerWindow): boolean {
	if ((snapshot.status >= 200 && snapshot.status < 300) || snapshot.status === 429) return true;
	return window
		? window.usedPercent === 100
		: [snapshot.primary, snapshot.secondary].some((candidate) => candidate.usedPercent === 100);
}

export function mergeQuotaSchedulerSnapshotWindows<T extends QuotaSchedulerSnapshot>(
	previous: QuotaSchedulerSnapshot | undefined,
	current: T,
): Omit<T, "primary" | "secondary"> & Pick<QuotaSchedulerSnapshot, "primary" | "secondary"> {
	const previousFrameIsNewer = previous !== undefined && previous.updatedAt > current.updatedAt;
	const latest = previousFrameIsNewer ? { ...current, ...previous } : current;
	const mergeWindow = (
		previousWindow: QuotaSchedulerWindow | undefined,
		currentWindow: QuotaSchedulerWindow,
	): QuotaSchedulerWindow => {
		// A carried reading keeps its own observation time, so it stays evidence under a later failed frame.
		const previousUsageAt = previousWindow?.usedPercent === undefined ||
			(previous !== undefined && previousWindow.usageObservedAt === undefined &&
				!quotaSnapshotCarriesUsage(previous, previousWindow))
			? undefined : previousWindow.usageObservedAt ?? previous?.updatedAt;
		const currentCarriesUsage = quotaSnapshotCarriesUsage(current, currentWindow);
		const currentUsageAt = !currentCarriesUsage || currentWindow.usedPercent === undefined
			? undefined : currentWindow.usageObservedAt ?? current.updatedAt;
		const usePrevious = previousUsageAt !== undefined &&
			(currentUsageAt === undefined || previousUsageAt > currentUsageAt);
		const usageWindow = usePrevious ? previousWindow : currentWindow;
		const usageAt = usePrevious ? previousUsageAt : currentUsageAt;
		const newerWindow = previousFrameIsNewer ? previousWindow : currentWindow;
		const olderWindow = previousFrameIsNewer ? currentWindow : previousWindow;
		const carryReset = olderWindow?.resetAtMs !== undefined &&
			(usageAt === undefined || olderWindow.resetAtMs > usageAt);
		const newerResetFollowsUsage = newerWindow?.resetAtMs !== undefined &&
			(usageAt === undefined || newerWindow.resetAtMs > usageAt);
		const usable = usageAt !== undefined &&
			latest.updatedAt - usageAt < RATE_LIMIT_CACHE_TTL_MS &&
			(usageWindow?.resetAtMs === undefined || latest.updatedAt < usageWindow.resetAtMs);
		return {
			usedPercent: usable ? usageWindow?.usedPercent : undefined,
			windowMinutes: newerWindow?.windowMinutes ?? olderWindow?.windowMinutes,
			resetAtMs: newerResetFollowsUsage ? newerWindow?.resetAtMs : (carryReset ? olderWindow?.resetAtMs : undefined),
			// A reading taken from the other frame keeps its time, even on a tie, so a later failure cannot erase it.
			...(usable && (usageAt !== latest.updatedAt || usePrevious !== previousFrameIsNewer) ? { usageObservedAt: usageAt } : {}),
		};
	};
	return {
		...latest,
		primary: mergeWindow(previous?.primary, current.primary),
		secondary: mergeWindow(previous?.secondary, current.secondary),
	};
}

export class PreemptiveQuotaScheduler {
	private readonly snapshots = new Map<string, QuotaSchedulerSnapshot>();
	private enabled: boolean;
	private primaryRemainingPercentThreshold: number;
	private secondaryRemainingPercentThreshold: number;
	private maxDeferralMs: number;
	private lastPruneAt = 0;

	constructor(options: QuotaSchedulerOptions = {}) {
		this.enabled = true;
		this.primaryRemainingPercentThreshold = DEFAULT_REMAINING_PERCENT_THRESHOLD;
		this.secondaryRemainingPercentThreshold = DEFAULT_REMAINING_PERCENT_THRESHOLD;
		this.maxDeferralMs = DEFAULT_MAX_DEFERRAL_MS;
		this.configure(options);
	}

	configure(options: QuotaSchedulerOptions = {}): void {
		if (typeof options.enabled === "boolean") {
			this.enabled = options.enabled;
		}

		const legacyUsedPercentThreshold = options.usedPercentThreshold;
		if (
			typeof legacyUsedPercentThreshold === "number" &&
			Number.isFinite(legacyUsedPercentThreshold)
		) {
			const clampedUsed = clampInt(legacyUsedPercentThreshold, 0, 100);
			const derivedRemaining = clampInt(100 - clampedUsed, 0, 100);
			this.primaryRemainingPercentThreshold = derivedRemaining;
			this.secondaryRemainingPercentThreshold = derivedRemaining;
		}

		if (
			typeof options.remainingPercentThresholdPrimary === "number" &&
			Number.isFinite(options.remainingPercentThresholdPrimary)
		) {
			this.primaryRemainingPercentThreshold = clampInt(
				options.remainingPercentThresholdPrimary,
				0,
				100,
			);
		}

		if (
			typeof options.remainingPercentThresholdSecondary === "number" &&
			Number.isFinite(options.remainingPercentThresholdSecondary)
		) {
			this.secondaryRemainingPercentThreshold = clampInt(
				options.remainingPercentThresholdSecondary,
				0,
				100,
			);
		}

		if (typeof options.maxDeferralMs === "number" && Number.isFinite(options.maxDeferralMs)) {
			this.maxDeferralMs = Math.max(1_000, Math.floor(options.maxDeferralMs));
		}
	}

	private maybePrune(now = Date.now()): void {
		if (now - this.lastPruneAt < 60_000) return;
		this.prune(now);
		this.lastPruneAt = now;
	}

	update(key: string, snapshot: QuotaSchedulerSnapshot): void {
		if (!key) return;
		this.maybePrune(snapshot.updatedAt || Date.now());
		const carriesUsage = quotaSnapshotCarriesUsage(snapshot);
		this.snapshots.set(
			key,
			carriesUsage
				? snapshot
				: mergeQuotaSchedulerSnapshotWindows(this.snapshots.get(key), {
						...snapshot,
						primary: { ...snapshot.primary, usedPercent: undefined, usageObservedAt: undefined },
						secondary: { ...snapshot.secondary, usedPercent: undefined, usageObservedAt: undefined },
					}),
		);
	}

	updateFromObservation(key: string, fresh: QuotaSchedulerSnapshot): void {
		this.update(key, mergeQuotaSchedulerSnapshotWindows(this.snapshots.get(key), fresh));
	}

	updateOrdinaryQuota(key: string, snapshot: QuotaSchedulerSnapshot): void {
		const { primary, secondary, status, updatedAt } = snapshot;
		const successful = status >= 200 && status < 300;
		const measuredRejection = status === 429 &&
			[primary, secondary].some((window) => Number.isFinite(window.usedPercent));
		if (successful || measuredRejection) {
			this.updateFromObservation(key, { status: 200, primary, secondary, updatedAt });
		}
	}

	getSnapshot(key: string): QuotaSchedulerSnapshot | undefined {
		return this.snapshots.get(key);
	}

	/**
	 * Whether the account's explicit `min-remaining` floor is crossed for
	 * `key`. A read supersedes cached usage for each window it reports
	 * when its observation of that window is at least as recent.
	 */
	isHeldByAccountFloor(
		key: string,
		override: QuotaThresholdOverride,
		now = Date.now(),
		fresh?: QuotaSchedulerSnapshot,
	): boolean {
		if (fresh) this.updateFromObservation(key, fresh);
		return this.getDeferral(key, now, override).accountFloorCrossed === true;
	}

	markRateLimited(key: string, retryAfterMs: number, now = Date.now()): void {
		if (!key) return;
		const waitMs = Number.isFinite(retryAfterMs) ? Math.max(0, Math.floor(retryAfterMs)) : 0;
		const existing = this.snapshots.get(key);
		// A 429 retry-after defines the PRIMARY rate-limit window only. Do NOT
		// fold in a benign quota reset — neither the weekly secondary (~7d out)
		// nor a healthy primary quota window from a prior 200 snapshot — because
		// that would bench the account for the full deferral cap on a transient
		// 30-60s 429 (stress audit H4). Only preserve a prior primary window that
		// was itself a rate-limit / exhausted window (usedPercent absent or 100).
		const existingPrimary = existing?.primary;
		const existingPrimaryIsRateLimit =
			existingPrimary !== undefined &&
			(typeof existingPrimary.usedPercent !== "number" ||
				!Number.isFinite(existingPrimary.usedPercent) ||
				quotaLeftPercentFromUsed(existingPrimary.usedPercent) === 0);
		const existingPrimaryResetAtMs =
			existingPrimaryIsRateLimit ? (existingPrimary?.resetAtMs ?? 0) : 0;
		const rateLimitedUntilMs = Math.max(
			existingPrimaryResetAtMs,
			existing?.rateLimitedUntilMs ?? 0,
			now + waitMs,
		);
		const preserveUsageTime = (window: QuotaSchedulerWindow | undefined): QuotaSchedulerWindow => {
			if (window?.usedPercent === undefined) return window ?? {};
			return { ...window, usageObservedAt: window.usageObservedAt ?? existing?.updatedAt };
		};
		this.snapshots.set(key, {
			status: 429,
			rateLimitedUntilMs,
			primary: preserveUsageTime(existing?.primary),
			secondary: preserveUsageTime(existing?.secondary),
			updatedAt: Math.max(existing?.updatedAt ?? 0, now),
		});
	}

	getDeferral(
		key: string,
		now = Date.now(),
		thresholdOverride?: QuotaThresholdOverride,
		ordinaryQuotaKey?: string,
	): QuotaDeferralDecision {
		this.maybePrune(now);
		if (!this.enabled) {
			return { defer: false, waitMs: 0 };
		}

		const primaryThreshold = resolveThresholdOverride(
			thresholdOverride?.primary,
			this.primaryRemainingPercentThreshold,
		);
		const secondaryThreshold = resolveThresholdOverride(
			thresholdOverride?.secondary,
			this.secondaryRemainingPercentThreshold,
		);

		const recentSnapshot = (snapshotKey: string): QuotaSchedulerSnapshot | undefined => {
			const snapshot = this.snapshots.get(snapshotKey);
			if (snapshot && snapshot.updatedAt + RATE_LIMIT_CACHE_TTL_MS <= now) {
				this.snapshots.delete(snapshotKey);
				return undefined;
			}
			return snapshot;
		};
		const modelSnapshot = recentSnapshot(key);
		let rateLimit: QuotaDeferralDecision | undefined;
		if (modelSnapshot?.status === 429) {
			// Only the rejected model owns its retry deadline. Ignore healthy
			// windows when inferring a deadline from a 429 observation.
			const waitCandidates = [modelSnapshot.primary, modelSnapshot.secondary]
				.filter((window) =>
					now < (window.usageObservedAt ?? modelSnapshot.updatedAt) + RATE_LIMIT_CACHE_TTL_MS &&
					(quotaLeftPercentFromUsed(window.usedPercent) ?? 0) === 0,
				)
				.map((window) => window.resetAtMs)
				.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > now)
				.map((value) => value - now);
			const longestWait = Math.max(0, ...waitCandidates, (modelSnapshot.rateLimitedUntilMs ?? now) - now);
			const bounded = Math.min(longestWait, this.maxDeferralMs, modelSnapshot.updatedAt + RATE_LIMIT_CACHE_TTL_MS - now);
			if (bounded > 0) rateLimit = { defer: true, waitMs: bounded, reason: "rate-limit" };
		}

		// Account floors use measured ordinary quota shared by models in one workspace.
		const ordinarySnapshot = thresholdOverride && ordinaryQuotaKey ? recentSnapshot(ordinaryQuotaKey) : undefined;
		const snapshot = ordinarySnapshot && modelSnapshot
			? { ...mergeQuotaSchedulerSnapshotWindows(modelSnapshot, ordinarySnapshot), status: 200 }
			: ordinarySnapshot ?? modelSnapshot;
		if (!snapshot) return rateLimit ?? { defer: false, waitMs: 0 };
		const cacheRemainingMs = snapshot.updatedAt + RATE_LIMIT_CACHE_TTL_MS - now;

		// The primary/secondary slots describe ordering, not duration. Some
		// weekly-only subscriptions report their 7d window in the primary slot,
		// so applying the 5h threshold by slot benches them at 5% weekly
		// remaining even when the 7d threshold is 0. Choose by the window's
		// measured duration when upstream provides it, preserving slot behavior
		// for older responses without duration metadata.
		const thresholdForWindow = (
			window: QuotaSchedulerWindow,
			slotThreshold: number,
			thresholds: { primary: number; secondary: number },
		): number => {
			if (
				typeof window.windowMinutes === "number" &&
				Number.isFinite(window.windowMinutes) &&
				window.windowMinutes >= 24 * 60
			) {
				return thresholds.secondary;
			}
			if (
				typeof window.windowMinutes === "number" &&
				Number.isFinite(window.windowMinutes) &&
				window.windowMinutes > 0
			) {
				return thresholds.primary;
			}
			return slotThreshold;
		};
		const getNearExhaustedWait = (window: QuotaSchedulerWindow): number => {
			const trustedWait = trustedResetWaitMs(window, snapshot, now);
			const observedAt = window.usageObservedAt ?? snapshot.updatedAt;
			const usageRemainingMs = observedAt + RATE_LIMIT_CACHE_TTL_MS - now;
			return Math.max(0, Math.min(trustedWait ?? this.maxDeferralMs, usageRemainingMs));
		};
		const nearExhaustedWaitFor = (primary: number, secondary: number): number => {
			if (snapshot.status === 429 && !thresholdOverride) return 0;
			const thresholds = { primary, secondary };
			const primaryNearExhausted =
				typeof snapshot.primary.usedPercent === "number" &&
				Number.isFinite(snapshot.primary.usedPercent) &&
				snapshot.primary.usedPercent >= 100 - thresholdForWindow(snapshot.primary, primary, thresholds);
			const secondaryNearExhausted =
				typeof snapshot.secondary.usedPercent === "number" &&
				Number.isFinite(snapshot.secondary.usedPercent) &&
				snapshot.secondary.usedPercent >= 100 - thresholdForWindow(snapshot.secondary, secondary, thresholds);
			return Math.max(
				primaryNearExhausted ? getNearExhaustedWait(snapshot.primary) : 0,
				secondaryNearExhausted ? getNearExhaustedWait(snapshot.secondary) : 0,
			);
		};
		const nearExhaustedWait = nearExhaustedWaitFor(primaryThreshold, secondaryThreshold);
		if (nearExhaustedWait > 0) {
			// Floor-only means the deferral disappears once the overrides stop
			// raising thresholds above the pool's. Cap each pool threshold at the
			// effective one, so a window an override lowered or opted out (0) does
			// not count as an independent pool block.
			const poolWait =
				thresholdOverride === undefined
					? nearExhaustedWait
					: nearExhaustedWaitFor(
						Math.min(this.primaryRemainingPercentThreshold, primaryThreshold),
						Math.min(this.secondaryRemainingPercentThreshold, secondaryThreshold),
					);
			const accountFloor = thresholdOverride !== undefined && poolWait === 0;
			// Crossed means a window passes its own explicit floor; windows
			// without one (or opted out with 0) are ignored here.
			const accountFloorCrossed =
				accountFloor ||
				(thresholdOverride !== undefined &&
					nearExhaustedWaitFor(
						resolveThresholdOverride(thresholdOverride.primary, WINDOW_OPTED_OUT),
						resolveThresholdOverride(thresholdOverride.secondary, WINDOW_OPTED_OUT),
					) > 0);
			if (rateLimit) return accountFloorCrossed ? { ...rateLimit, accountFloorCrossed: true } : rateLimit;
			// The pool's own block keeps its full wait; whatever the floors add on
			// top is capped so a lowered or cleared floor is re-checked soon (e.g.
			// a weekly pool block ending in seconds next to a 5h floor ending in
			// an hour must not persist the hour).
			const waitMs = Math.min(
				Math.max(poolWait, Math.min(nearExhaustedWait, QUOTA_FLOOR_RECHECK_MS)),
				cacheRemainingMs,
			);
			return {
				defer: true,
				waitMs,
				reason: "quota-near-exhaustion",
				...(accountFloor ? { accountFloor: true as const } : {}),
				...(accountFloorCrossed ? { accountFloorCrossed: true as const } : {}),
			};
		}

		return rateLimit ?? { defer: false, waitMs: 0 };
	}

	/**
	 * Forget cached quota observations for one account across its model keys.
	 *
	 * @param prefix Account key INCLUDING its trailing separator, as produced by
	 * `buildQuotaScheduleAccountPrefix`. Without that separator the prefix also
	 * matches neighbouring identities (`account:email:foo` matches
	 * `account:email:foobar:codex`). An empty prefix is a no-op rather than a
	 * silent clear-all; use `clearAll()` when that is the intent.
	 */
	clearByPrefix(prefix: string): void {
		if (!prefix) return;
		for (const key of this.snapshots.keys()) {
			if (key.startsWith(prefix)) this.snapshots.delete(key);
		}
	}

	/** Forget one verified recovered model; preserve sibling quota buckets. */
	clear(key: string): void {
		this.snapshots.delete(key);
	}

	/** Forget every cached quota observation. */
	clearAll(): void {
		this.snapshots.clear();
	}

	prune(now = Date.now()): number {
		let removed = 0;
		for (const [key, snapshot] of this.snapshots.entries()) {
			const latestReset = Math.max(
				snapshot.primary.resetAtMs ?? 0,
				snapshot.secondary.resetAtMs ?? 0,
				snapshot.rateLimitedUntilMs ?? 0,
			);
			const hasUsageWithoutReset = [snapshot.primary, snapshot.secondary].some((window) =>
				window.usedPercent !== undefined && window.resetAtMs === undefined &&
				(window.usageObservedAt ?? snapshot.updatedAt) + RATE_LIMIT_CACHE_TTL_MS > now,
			);
			if (snapshot.updatedAt + RATE_LIMIT_CACHE_TTL_MS <= now ||
				(latestReset > 0 && latestReset <= now && !hasUsageWithoutReset)) {
				this.snapshots.delete(key);
				removed += 1;
			}
		}
		return removed;
	}
}
