import { RATE_LIMIT_CACHE_TTL_MS } from "../lib/constants.js";
import { describe, expect, it } from "vitest";
import {
	mergeQuotaSchedulerSnapshotWindows,
	PreemptiveQuotaScheduler,
	QUOTA_FLOOR_RECHECK_MS,
	readQuotaSchedulerSnapshot,
} from "../lib/preemptive-quota-scheduler.js";

describe("preemptive quota scheduler", () => {
	it("reads quota snapshot from codex headers", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "99",
			"x-codex-primary-reset-after-seconds": "120",
			"x-codex-secondary-used-percent": "10",
		});

		const snapshot = readQuotaSchedulerSnapshot(headers, 200, 1_000);
		expect(snapshot).not.toBeNull();
		expect(snapshot?.status).toBe(200);
		expect(snapshot?.primary.usedPercent).toBe(99);
		expect(snapshot?.primary.resetAtMs).toBeGreaterThan(1_000);
	});

	it("uses provided now when parsing reset-after seconds", () => {
		const headers = new Headers({
			"x-codex-primary-reset-after-seconds": "120",
		});
		const snapshot = readQuotaSchedulerSnapshot(headers, 200, 5_000);
		expect(snapshot?.primary.resetAtMs).toBe(125_000);
	});

	it("returns null when quota headers are present but invalid", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "not-a-number",
			"x-codex-primary-reset-after-seconds": "oops",
			"x-codex-primary-reset-at": "not-a-date",
			"x-codex-secondary-reset-at": "still-not-a-date",
		});
		expect(readQuotaSchedulerSnapshot(headers, 200, 5_000)).toBeNull();
	});

	it("parses reset-at as epoch seconds, milliseconds, and HTTP date", () => {
		const secondsSnapshot = readQuotaSchedulerSnapshot(
			new Headers({
				"x-codex-primary-reset-at": "1700000000",
				"x-codex-secondary-reset-at": "1700000000000",
			}),
			200,
			0,
		);
		expect(secondsSnapshot?.primary.resetAtMs).toBe(1_700_000_000_000);
		expect(secondsSnapshot?.secondary.resetAtMs).toBe(1_700_000_000_000);

		const dateText = "Tue, 14 Nov 2023 22:13:20 GMT";
		const dateSnapshot = readQuotaSchedulerSnapshot(
			new Headers({
				"x-codex-primary-reset-at": dateText,
			}),
			200,
			0,
		);
		expect(dateSnapshot?.primary.resetAtMs).toBe(Date.parse(dateText));
	});

	it("defers requests for known 429 window", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.markRateLimited("acc:model", 30_000, 1_000);

		const decision = scheduler.getDeferral("acc:model", 2_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("rate-limit");
		expect(decision.waitMs).toBeGreaterThan(0);
	});

	it("preserves the longest known rate-limit reset across overlapping updates", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.markRateLimited("acc:model", 30_000, 1_000);
		scheduler.update("acc:model", {
			status: 429,
			primary: {},
			secondary: { resetAtMs: 31_000 },
			updatedAt: 1_000,
		});
		scheduler.markRateLimited("acc:model", 10_000, 5_000);

		const decision = scheduler.getDeferral("acc:model", 6_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("rate-limit");
		expect(decision.waitMs).toBe(25_000);
	});

	it("uses the longest active reset window for 429 deferrals", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.update("acc:model", {
			status: 429,
			primary: { resetAtMs: 31_000 },
			secondary: { resetAtMs: 61_000 },
			updatedAt: 1_000,
		});

		const decision = scheduler.getDeferral("acc:model", 6_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("rate-limit");
		expect(decision.waitMs).toBe(55_000);
	});

	it("preserves secondary near-exhaustion state when marking a quota key rate-limited", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 10, resetAtMs: 0 },
			secondary: { usedPercent: 97, resetAtMs: 61_000 },
			updatedAt: 1_000,
		});
		scheduler.markRateLimited("acc:model", 30_000, 1_000);
		const internalSnapshots = (
			scheduler as unknown as {
				snapshots: Map<string, { secondary: { usedPercent?: number; resetAtMs?: number } }>;
			}
		).snapshots;
		expect(internalSnapshots.get("acc:model")?.secondary.usedPercent).toBe(97);
		expect(internalSnapshots.get("acc:model")?.secondary.resetAtMs).toBe(61_000);
	});

	it("sanitizes non-finite retry-after values", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.markRateLimited("acc:model", Number.NaN, 1_000);
		const nanDecision = scheduler.getDeferral("acc:model", 1_000);
		expect(nanDecision.defer).toBe(false);

		scheduler.markRateLimited("acc:model", Number.POSITIVE_INFINITY, 2_000);
		const infDecision = scheduler.getDeferral("acc:model", 2_000);
		expect(infDecision.defer).toBe(false);

		scheduler.markRateLimited("acc:model", -1234, 3_000);
		const negativeDecision = scheduler.getDeferral("acc:model", 3_000);
		expect(negativeDecision.defer).toBe(false);
	});

	it("defers when usage is near exhaustion and reset is pending", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			usedPercentThreshold: 95,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: {
				usedPercent: 97,
				resetAtMs: 70_000,
			},
			secondary: {},
			updatedAt: 10_000,
		});

		const decision = scheduler.getDeferral("acc:model", 20_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("quota-near-exhaustion");
	});

	it("uses the longest near-exhausted reset window for quota deferrals", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 96, resetAtMs: 70_000 },
			secondary: { usedPercent: 97, resetAtMs: 120_000 },
			updatedAt: 10_000,
		});

		const decision = scheduler.getDeferral("acc:model", 20_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("quota-near-exhaustion");
		expect(decision.waitMs).toBe(100_000);
	});

	it("uses a trusted future reset for an exhausted long quota window", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const now = 1_000_000;
		const resetWaitMs = 72 * 60 * 60_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 20, resetAtMs: now + 5 * 60 * 60_000 },
			secondary: { usedPercent: 100, resetAtMs: now + resetWaitMs },
			updatedAt: now,
		});

		const decision = scheduler.getDeferral("acc:model", now + 1_000);

		expect(decision).toEqual({
			defer: true,
			waitMs: RATE_LIMIT_CACHE_TTL_MS - 1_000,
			reason: "quota-near-exhaustion",
		});
	});

	it("revalidates monthly-scale reset data after an hour", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const now = 1_000_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: {},
			secondary: {
				usedPercent: 100,
				resetAtMs: now + 30 * 24 * 60 * 60_000,
			},
			updatedAt: now,
		});

		const decision = scheduler.getDeferral("acc:model", now + 1_000);

		expect(decision.waitMs).toBe(RATE_LIMIT_CACHE_TTL_MS - 1_000);
	});

	it.each([
		["missing", undefined],
		["invalid", Number.NaN],
	] as const)("falls back to the configured cap for %s reset data", (_label, resetAtMs) => {
		const maxDeferralMs = 30 * 60_000;
		const scheduler = new PreemptiveQuotaScheduler({ maxDeferralMs });
		const now = 1_000_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 100, resetAtMs },
			secondary: {},
			updatedAt: now,
		});

		const decision = scheduler.getDeferral("acc:model", now + 1_000);

		expect(decision).toEqual({
			defer: true,
			waitMs: maxDeferralMs,
			reason: "quota-near-exhaustion",
		});
	});

	it("does not defer on stale reset data", () => {
		const maxDeferralMs = 30 * 60_000;
		const scheduler = new PreemptiveQuotaScheduler({ maxDeferralMs });
		const now = 1_000_000;
		const sevenDaysMs = 7 * 24 * 60 * 60_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 100, resetAtMs: now + 72 * 60 * 60_000 },
			secondary: {},
			updatedAt: now - sevenDaysMs - 1,
		});

		const decision = scheduler.getDeferral("acc:model", now + 1_000);

		expect(decision).toEqual({
			defer: false,
			waitMs: 0,
		});
	});

	it("falls back to the configured cap for a future-dated snapshot", () => {
		const maxDeferralMs = 30 * 60_000;
		const scheduler = new PreemptiveQuotaScheduler({ maxDeferralMs });
		const now = 1_000_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 100, resetAtMs: now + 60 * 60_000 },
			secondary: {},
			updatedAt: now + 1,
		});

		expect(scheduler.getDeferral("acc:model", now)).toEqual({
			defer: true,
			waitMs: maxDeferralMs,
			reason: "quota-near-exhaustion",
		});
	});

	it("does not re-defer an exhausted window after its reset has passed", () => {
		const scheduler = new PreemptiveQuotaScheduler({ maxDeferralMs: 30 * 60_000 });
		const now = 1_000_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 100, resetAtMs: now - 1_000 },
			secondary: { usedPercent: 20, resetAtMs: now + 7 * 24 * 60 * 60_000 },
			updatedAt: now - 500,
		});

		expect(scheduler.getDeferral("acc:model", now)).toEqual({
			defer: false,
			waitMs: 0,
		});
	});

	it("prunes expired snapshots", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.update("a", {
			status: 200,
			primary: { resetAtMs: 1_500 },
			secondary: {},
			updatedAt: 1_000,
		});
		scheduler.update("b", {
			status: 200,
			primary: { resetAtMs: 20_000 },
			secondary: {},
			updatedAt: 1_000,
		});

		const removed = scheduler.prune(2_000);
		expect(removed).toBe(1);
		expect(scheduler.getDeferral("a", 2_100).defer).toBe(false);
		expect(scheduler.getDeferral("b", 2_100).defer).toBe(false);
	});

	it("uses separate 5h/7d remaining thresholds", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 10,
			remainingPercentThresholdSecondary: 2,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 91, resetAtMs: 65_000 },
			secondary: { usedPercent: 97, resetAtMs: 66_000 },
			updatedAt: 1_000,
		});

		const decision = scheduler.getDeferral("acc:model", 5_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("quota-near-exhaustion");
	});

	it("parses window durations from codex quota headers", () => {
		const snapshot = readQuotaSchedulerSnapshot(
			new Headers({
				"x-codex-primary-used-percent": "95",
				"x-codex-primary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "0",
				"x-codex-secondary-window-minutes": "300",
			}),
			200,
			1_000,
		);

		expect(snapshot?.primary.windowMinutes).toBe(10_080);
		expect(snapshot?.secondary.windowMinutes).toBe(300);
	});

	it("applies the 7d threshold to a weekly window reported in the primary slot", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 0,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 95, windowMinutes: 10_080, resetAtMs: 100_000 },
			secondary: { usedPercent: 0 },
			updatedAt: 1_000,
		});

		expect(scheduler.getDeferral("acc:model", 5_000)).toEqual({
			defer: false,
			waitMs: 0,
		});
	});

	it("per-account override benches earlier than the pool threshold", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 65_000 },
			secondary: { usedPercent: 10, resetAtMs: 660_000 },
			updatedAt: 1_000,
		});

		// Pool default 5: 92% used is not near exhaustion.
		expect(scheduler.getDeferral("acc:model", 5_000).defer).toBe(false);
		// Account floor 10: benches at >= 90% used, until the primary reset.
		const decision = scheduler.getDeferral("acc:model", 5_000, { primary: 10 });
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("quota-near-exhaustion");
		// A weekly-only override does not move the 5h window.
		expect(scheduler.getDeferral("acc:model", 5_000, { secondary: 50 }).defer).toBe(false);
	});

	it.each([
		[403, true],
		[500, true],
		[200, false],
	])("keeps the floor after a %i at 0%% used unless it carries usage (defers: %s)", (status, defers) => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 65_000 },
			secondary: { usedPercent: 10, resetAtMs: 660_000 },
			updatedAt: 1_000,
		});
		scheduler.update("acc:model", {
			status,
			primary: { usedPercent: 0, resetAtMs: 65_000 },
			secondary: { usedPercent: 0, resetAtMs: 660_000 },
			updatedAt: 2_000,
		});

		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 10 }).defer).toBe(defers);
	});

	it("keeps a carried reading through repeated non-quota failures", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 65_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		// The first failure shares the success's millisecond.
		for (const updatedAt of [1_000, 2_000, 3_000]) {
			scheduler.update("acc:model", { status: 403, primary: { usedPercent: 0, resetAtMs: 65_000 }, secondary: {}, updatedAt });
		}

		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 10 }).defer).toBe(true);
	});

	it.each([
		[403, 20],
		[200, 92],
	])("ignores usage from a failed previous frame when merging (previous %i)", (status, expected) => {
		const merged = mergeQuotaSchedulerSnapshotWindows(
			{ status, primary: { usedPercent: 92 }, secondary: {}, updatedAt: 2_000 },
			{ status: 200, primary: { usedPercent: 20 }, secondary: {}, updatedAt: 1_000 },
		);

		expect(merged.primary.usedPercent).toBe(expected);
	});

	it("flags deferrals that only the per-account floor causes", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 65_000 },
			secondary: { usedPercent: 10, resetAtMs: 660_000 },
			updatedAt: 1_000,
		});
		// Only the floor (10) defers at 92% used.
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 10 })).toMatchObject({
			defer: true,
			accountFloor: true,
		});

		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 97, resetAtMs: 65_000 },
			secondary: { usedPercent: 10, resetAtMs: 660_000 },
			updatedAt: 2_000,
		});
		// At 97% used the pool threshold defers on its own: not a floor-only bench.
		const pooled = scheduler.getDeferral("acc:model", 5_000, { primary: 10 });
		expect(pooled.defer).toBe(true);
		expect(pooled.accountFloor).toBeUndefined();
		expect(scheduler.getDeferral("acc:model", 5_000).accountFloor).toBeUndefined();
	});

	it("caps floor-only waits so a changed floor is re-checked soon", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 3_605_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		const floored = scheduler.getDeferral("acc:model", 5_000, { primary: 10 });
		expect(floored).toMatchObject({ defer: true, accountFloor: true });
		expect(floored.waitMs).toBe(QUOTA_FLOOR_RECHECK_MS);

		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 97, resetAtMs: 3_605_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		// A pool-threshold bench keeps its full wait (here: the snapshot TTL).
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 10 }).waitMs).toBeGreaterThan(
			QUOTA_FLOOR_RECHECK_MS,
		);
	});

	it.each([0, 5])("lets a floor of 0 opt a window out even when fully used (pool threshold %i)", (pool) => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: pool,
			remainingPercentThresholdSecondary: pool,
		});
		scheduler.update("acc:5h", {
			status: 200,
			primary: { usedPercent: 100, windowMinutes: 300, resetAtMs: 65_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		scheduler.update("acc:7d", {
			status: 200,
			primary: { usedPercent: 10, windowMinutes: 300, resetAtMs: 65_000 },
			secondary: { usedPercent: 100, windowMinutes: 10_080, resetAtMs: 600_000 },
			updatedAt: 1_000,
		});

		// The pool threshold alone benches both at 100% used...
		expect(scheduler.getDeferral("acc:5h", 5_000).defer).toBe(true);
		expect(scheduler.getDeferral("acc:7d", 5_000).defer).toBe(true);
		// ...an explicit 0 on that window does not.
		expect(scheduler.getDeferral("acc:5h", 5_000, { primary: 0 }).defer).toBe(false);
		expect(scheduler.getDeferral("acc:7d", 5_000, { secondary: 0 }).defer).toBe(false);
		// A 0 on the other window leaves this one on the pool threshold.
		expect(scheduler.getDeferral("acc:7d", 5_000, { primary: 0 }).defer).toBe(true);
	});

	it("classifies mixed overrides by the windows they did not opt out", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 96, windowMinutes: 300, resetAtMs: 3_605_000 },
			secondary: { usedPercent: 80, windowMinutes: 10_080, resetAtMs: 3_605_000 },
			updatedAt: 1_000,
		});

		// The 5h window is opted out, so only the 25% weekly floor defers.
		const floored = scheduler.getDeferral("acc:model", 5_000, { primary: 0, secondary: 25 });
		expect(floored).toMatchObject({ defer: true, accountFloor: true });
		expect(floored.waitMs).toBe(QUOTA_FLOOR_RECHECK_MS);
		// A floor below the pool threshold is not floor-only: the pool still defers at 96%.
		const lowered = scheduler.getDeferral("acc:model", 5_000, { primary: 4 });
		expect(lowered.defer).toBe(true);
		expect(lowered.accountFloor).toBeUndefined();
	});

	it("reports a crossed explicit floor even when a pool threshold also applies", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 98, windowMinutes: 300, resetAtMs: 3_605_000 },
			secondary: { usedPercent: 10, windowMinutes: 10_080, resetAtMs: 3_605_000 },
			updatedAt: 1_000,
		});

		// Both the 5% pool threshold and the 30% floor apply at 98% used: the
		// floor is crossed (native permission must not lift it) but not floor-only.
		const both = scheduler.getDeferral("acc:model", 5_000, { primary: 30 });
		expect(both).toMatchObject({ defer: true, accountFloorCrossed: true });
		expect(both.accountFloor).toBeUndefined();
		expect(scheduler.isHeldByAccountFloor("acc:model", { primary: 30 }, 5_000)).toBe(true);
		// A floor on the other window is not crossed by a pool-only block.
		const poolOnly = scheduler.getDeferral("acc:model", 5_000, { secondary: 30 });
		expect(poolOnly.defer).toBe(true);
		expect(poolOnly.accountFloorCrossed).toBeUndefined();
	});

	it("shares measured floors across models while keeping a 429 on its own model", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const ordinaryKey = "acc:ordinary";
		scheduler.updateFromObservation(ordinaryKey, {
			status: 200,
			primary: { usedPercent: 75 },
			secondary: {},
			updatedAt: 1_000,
		});
		scheduler.markRateLimited("acc:model-a", 60_000, 2_000);

		expect(scheduler.getDeferral("acc:model-a", 3_000, { primary: 30 }, ordinaryKey).reason).toBe("rate-limit");
		expect(scheduler.getDeferral("acc:model-b", 3_000, { primary: 30 }, ordinaryKey)).toMatchObject({
			defer: true,
			accountFloorCrossed: true,
		});
		expect(scheduler.getDeferral("acc:model-b", 3_000, { primary: 20 }, ordinaryKey).defer).toBe(false);
		expect(scheduler.getDeferral("acc:model-b", 3_000).defer).toBe(false);

		scheduler.updateFromObservation(ordinaryKey, {
			status: 200,
			primary: { usedPercent: 5 },
			secondary: {},
			updatedAt: 4_000,
		});
		expect(scheduler.getDeferral("acc:model-b", 4_000, { primary: 30 }, ordinaryKey).defer).toBe(false);
		expect(scheduler.getDeferral("acc:model-a", 4_000, { primary: 30 }, ordinaryKey).reason).toBe("rate-limit");
	});

	it("honors floor-crossing usage reported by a later 429", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const ordinaryKey = "acc:ordinary";
		const modelKey = "acc:model-a";
		const floor = { primary: 10 };
		scheduler.updateOrdinaryQuota(ordinaryKey, {
			status: 200,
			primary: { usedPercent: 70 },
			secondary: {},
			updatedAt: 1_000,
		});
		const rejection = {
			status: 429,
			primary: { usedPercent: 94, resetAtMs: 900_000 },
			secondary: {},
			updatedAt: 2_000,
		};
		scheduler.update(modelKey, rejection);
		scheduler.markRateLimited(modelKey, 30_000, 2_000);
		expect(scheduler.getDeferral(modelKey, 3_000, floor, ordinaryKey)).toMatchObject({
			reason: "rate-limit", accountFloorCrossed: true,
		});
		expect(scheduler.getDeferral(modelKey, 33_000, floor, ordinaryKey)).toMatchObject({
			reason: "quota-near-exhaustion", accountFloorCrossed: true,
		});

		scheduler.updateOrdinaryQuota(ordinaryKey, rejection);
		expect(scheduler.getDeferral("acc:model-b", 3_000, floor, ordinaryKey)).toMatchObject({
			reason: "quota-near-exhaustion", accountFloorCrossed: true,
		});
	});

	it("uses the newest reading for each window when a recovery read arrives late", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { secondary: 30 };
		const read = (updatedAt: number, weeklyUsage?: number) => ({
			status: 200,
			primary: { usedPercent: 10 },
			secondary: { usedPercent: weeklyUsage },
			updatedAt,
		});
		scheduler.updateFromObservation("acc:model", read(1_000, 75));
		scheduler.updateFromObservation("acc:model", read(4_000));

		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000, read(3_000, 0))).toBe(false);

		scheduler.updateFromObservation("acc:model", read(4_500, 75));
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000, read(3_000, 0))).toBe(true);
	});

	it("keeps a measured floor through an active retry and after it expires", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { secondary: 30 };
		scheduler.update("acc:model", {
			status: 200,
			primary: {},
			secondary: { usedPercent: 75 },
			updatedAt: 1_000,
		});
		scheduler.markRateLimited("acc:model", 120_000, 2_000);
		expect(scheduler.getDeferral("acc:model", 3_000, floor)).toMatchObject({
			reason: "rate-limit",
			accountFloorCrossed: true,
		});
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 122_001)).toBe(true);
		expect(scheduler.getDeferral("acc:model", 122_001, { secondary: 0 }).defer).toBe(false);
	});

	it("keeps a newer floor-crossing observation over an older fresh read", () => {
		const scheduler = new PreemptiveQuotaScheduler({ remainingPercentThresholdPrimary: 5 });
		const floor = { primary: 10 };
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 92, resetAtMs: 3_700_000 },
			secondary: {},
			updatedAt: 110_000,
		});

		// A reset read taken before that response must not erase it...
		const older = {
			status: 200,
			primary: { usedPercent: 50, resetAtMs: 3_700_000 },
			secondary: {},
			updatedAt: 100_000,
		};
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 120_000, older)).toBe(true);
		// ...while a read taken after it, showing recovered usage, releases the floor.
		const newer = {
			status: 200,
			primary: { usedPercent: 0, resetAtMs: 3_700_000 },
			secondary: {},
			updatedAt: 115_000,
		};
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 120_000, newer)).toBe(false);
	});

	it("caps what a floor adds when a pool block on another window ends sooner", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			// 5h: 70% used against a 40% floor, resets in an hour.
			primary: { usedPercent: 70, windowMinutes: 300, resetAtMs: 3_605_000 },
			// Weekly: 96% used against the 5% pool threshold, resets in 10 seconds.
			secondary: { usedPercent: 96, windowMinutes: 10_080, resetAtMs: 15_000 },
			updatedAt: 1_000,
		});

		const decision = scheduler.getDeferral("acc:model", 5_000, { primary: 40 });
		expect(decision).toMatchObject({ defer: true, accountFloorCrossed: true });
		expect(decision.accountFloor).toBeUndefined();
		// Not the floor window's hour: the floor's part is capped for a re-check.
		expect(decision.waitMs).toBe(QUOTA_FLOOR_RECHECK_MS);
	});

	it("still benches a floor-0 window on a real 429", () => {
		const scheduler = new PreemptiveQuotaScheduler({ remainingPercentThresholdPrimary: 5 });
		scheduler.markRateLimited("acc:model", 30_000, 1_000);

		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 0, secondary: 0 })).toMatchObject({
			defer: true,
			reason: "rate-limit",
		});
	});

	it("judges a held floor on a fresh usage read when one is given", () => {
		const scheduler = new PreemptiveQuotaScheduler({ remainingPercentThresholdPrimary: 5 });
		const floor = { primary: 30 };
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 75, resetAtMs: 3_605_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000)).toBe(true);

		// An out-of-band reset: the fresh read replaces the stale 75%.
		const fresh = {
			status: 200,
			primary: { usedPercent: 0, resetAtMs: 3_605_000 },
			secondary: {},
			updatedAt: 4_000,
		};
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000, fresh)).toBe(false);
		expect(scheduler.getDeferral("acc:model", 5_000, floor).defer).toBe(false);
	});

	it("keeps floor evidence when a recovery read omits the floored window's usage", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { secondary: 30 };
		const resetAtMs = 20_000;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 75, windowMinutes: 10_080, resetAtMs },
			secondary: {},
			updatedAt: 1_000,
		});
		const partial = {
			status: 200,
			primary: {},
			secondary: { usedPercent: 10 },
			updatedAt: 4_000,
		};

		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000, partial)).toBe(true);
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, resetAtMs, partial)).toBe(false);
	});

	it("expires carried usage on its original deadline after partial recovery reads", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { primary: 30, secondary: 30 };
		const observedAt = 1_000;
		const expiresAt = observedAt + RATE_LIMIT_CACHE_TTL_MS;
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 75 },
			secondary: {},
			updatedAt: observedAt,
		});
		const partial = {
			status: 200,
			primary: {},
			secondary: { usedPercent: 10 },
			updatedAt: expiresAt - 2_000,
		};

		expect(scheduler.isHeldByAccountFloor("acc:model", floor, expiresAt - 1_000, partial)).toBe(true);
		expect(scheduler.getDeferral("acc:model", expiresAt - 1_000, floor).waitMs).toBe(1_000);
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, expiresAt, {
			...partial,
			updatedAt: expiresAt,
		})).toBe(false);
	});

	it("keeps the reset paired with usage when a delayed frame fills a partial newer frame", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { primary: 30 };
		scheduler.updateFromObservation("acc:model", {
			status: 200,
			primary: { usedPercent: 75, resetAtMs: 2_000 },
			secondary: {},
			updatedAt: 1_000,
		});
		scheduler.updateFromObservation("acc:model", {
			status: 200,
			primary: { resetAtMs: 2_000 },
			secondary: {},
			updatedAt: 4_000,
		});
		scheduler.updateFromObservation("acc:model", {
			status: 200,
			primary: { usedPercent: 75, resetAtMs: 100_000 },
			secondary: {},
			updatedAt: 3_000,
		});
		expect(scheduler.getSnapshot("acc:model")?.primary.resetAtMs).toBe(100_000);

		expect(scheduler.getDeferral("acc:model", 5_000, floor)).toMatchObject({
			defer: true,
			reason: "quota-near-exhaustion",
		});
	});

	it.each([undefined, 0])("keeps weekly evidence through a rate-limit marker until recovery reports weekly usage (%s)", (weeklyUsage) => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { secondary: 30 };
		const observedAt = 1_000;
		const expiresAt = observedAt + RATE_LIMIT_CACHE_TTL_MS;
		scheduler.update("acc:model", {
			status: 200,
			primary: {},
			secondary: { usedPercent: 75, windowMinutes: 10_080 },
			updatedAt: observedAt,
		});
		scheduler.markRateLimited("acc:model", 60_000, expiresAt - 3_000);
		const fresh = {
			status: 200,
			primary: { usedPercent: 0 },
			secondary: { usedPercent: weeklyUsage },
			updatedAt: expiresAt - 2_000,
		};
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, expiresAt - 1_000, fresh)).toBe(weeklyUsage === undefined);
		expect(scheduler.getDeferral("acc:model", expiresAt, floor).defer).toBe(false);
	});

	it("keeps a weekly-only primary observation through a rate-limit marker", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const floor = { secondary: 30 };
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 75, windowMinutes: 10_080 },
			secondary: {},
			updatedAt: 1_000,
		});
		scheduler.markRateLimited("acc:model", 60_000, 2_000);

		const partial = { status: 200, primary: {}, secondary: {}, updatedAt: 4_000 };
		expect(scheduler.isHeldByAccountFloor("acc:model", floor, 5_000, partial)).toBe(true);
	});

	it("does not turn a rate-limit marker into floor evidence after a partial recovery read", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.markRateLimited("acc:model", 60_000, 1_000);

		const partial = { status: 200, primary: {}, secondary: {}, updatedAt: 4_000 };
		expect(scheduler.isHeldByAccountFloor("acc:model", { primary: 30 }, 5_000, partial)).toBe(false);
	});

	it("per-account floor 0 opts an account out of preemptive benching", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 96, resetAtMs: 65_000 },
			secondary: {},
			updatedAt: 1_000,
		});

		// Pool default 5 benches this account; an explicit floor 0 does not.
		expect(scheduler.getDeferral("acc:model", 5_000).defer).toBe(true);
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 0 }).defer).toBe(false);
	});

	it("ignores invalid per-account threshold overrides and keeps pool defaults", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 96, resetAtMs: 65_000 },
			secondary: {},
			updatedAt: 1_000,
		});

		expect(scheduler.getDeferral("acc:model", 5_000, { primary: Number.NaN }).defer).toBe(true);
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 500 }).defer).toBe(true);
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: -3 }).defer).toBe(true);
	});

	it("preserves weekly window metadata when a stream frame refreshes only usage", () => {
		const previous = {
			status: 200,
			primary: { usedPercent: 95, windowMinutes: 10_080, resetAtMs: 100_000 },
			secondary: { usedPercent: 0 },
			updatedAt: 1_000,
		};
		const merged = mergeQuotaSchedulerSnapshotWindows(previous, {
			status: 200,
			primary: { usedPercent: 96 },
			secondary: {},
			updatedAt: 2_000,
		});
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 0,
		});
		scheduler.update("acc:model", merged);

		expect(merged.primary.windowMinutes).toBe(10_080);
		expect(scheduler.getDeferral("acc:model", 5_000)).toEqual({
			defer: false,
			waitMs: 0,
		});
	});

	it("drops an expired reset when fresh usage replaces the window", () => {
		const merged = mergeQuotaSchedulerSnapshotWindows({
			status: 200,
			primary: { usedPercent: 99, windowMinutes: 300, resetAtMs: 4_000 },
			secondary: {},
			updatedAt: 1_000,
		}, {
			status: 200,
			primary: { usedPercent: 96 },
			secondary: {},
			updatedAt: 5_000,
		});
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			maxDeferralMs: 30_000,
		});
		scheduler.update("acc:model", merged);

		expect(merged.primary.resetAtMs).toBeUndefined();
		expect(scheduler.getDeferral("acc:model", 5_100).waitMs).toBe(30_000);
	});
	it("keeps measured floor usage through a non-quota failure frame", () => {
		const scheduler = new PreemptiveQuotaScheduler({ remainingPercentThresholdPrimary: 0 });
		scheduler.update("acc:model", { status: 200, primary: { usedPercent: 70, resetAtMs: 100_000 }, secondary: {}, updatedAt: 1_000 });
		scheduler.updateFromObservation("acc:model", { status: 403, primary: { usedPercent: 0 }, secondary: {}, updatedAt: 2_000 });
		expect(scheduler.getDeferral("acc:model", 5_000, { primary: 40 }).accountFloorCrossed).toBe(true);
	});
	it("lets a newer valid reset replace a different older reset after usage", () => {
		const merged = mergeQuotaSchedulerSnapshotWindows({ status: 200, primary: { usedPercent: 70, resetAtMs: 4_000 }, secondary: {}, updatedAt: 1_000 }, { status: 200, primary: { usedPercent: 80, resetAtMs: 8_000 }, secondary: {}, updatedAt: 2_000 });
		expect(merged.primary.resetAtMs).toBe(8_000);
	});

	it("keeps short primary-slot windows on the 5h threshold", () => {
		const scheduler = new PreemptiveQuotaScheduler({
			remainingPercentThresholdPrimary: 5,
			remainingPercentThresholdSecondary: 0,
		});
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 95, windowMinutes: 300, resetAtMs: 100_000 },
			secondary: { usedPercent: 0 },
			updatedAt: 1_000,
		});

		expect(scheduler.getDeferral("acc:model", 5_000).defer).toBe(true);
	});

	it("can disable preemptive deferral without clearing snapshots", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.markRateLimited("acc:model", 30_000, 1_000);
		expect(scheduler.getDeferral("acc:model", 2_000).defer).toBe(true);

		scheduler.configure({ enabled: false });
		expect(scheduler.getDeferral("acc:model", 2_000).defer).toBe(false);

		scheduler.configure({ enabled: true });
		expect(scheduler.getDeferral("acc:model", 2_000).defer).toBe(true);
	});

	it("ignores empty keys and expires snapshots with a zero observation time", () => {
		const now = Date.now();
		const scheduler = new PreemptiveQuotaScheduler();

		scheduler.update("", {
			status: 200,
			primary: { usedPercent: 99, resetAtMs: now + 60_000 },
			secondary: {},
			updatedAt: now,
		});
		scheduler.markRateLimited("", 30_000, now);
		expect(scheduler.getDeferral("", now + 1_000)).toEqual({
			defer: false,
			waitMs: 0,
		});

		scheduler.update("acc:model", {
			status: 429,
			primary: { usedPercent: 100, resetAtMs: now + 45_000 },
			secondary: {},
			updatedAt: 0,
		});
		const decision = scheduler.getDeferral("acc:model", now + 5_000);
		expect(decision.defer).toBe(false);
		expect(decision.waitMs).toBe(0);
	});

	it("prunes snapshots using the latest reset from primary or secondary windows", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		scheduler.update("keep", {
			status: 200,
			primary: { resetAtMs: 1_000 },
			secondary: { resetAtMs: 7_000 },
			updatedAt: 0,
		});
		scheduler.update("drop", {
			status: 200,
			primary: { resetAtMs: 1_000 },
			secondary: { resetAtMs: 1_500 },
			updatedAt: 0,
		});

		const removed = scheduler.prune(2_000);
		expect(removed).toBe(1);
		expect(scheduler.prune(8_000)).toBe(1);
	});
	it("H4: a transient 429 does not bench the account on a benign weekly window", () => {
		const scheduler = new PreemptiveQuotaScheduler();
		const now = 1_000_000;
		const weekMs = 7 * 24 * 60 * 60 * 1000;
		// Healthy 200 snapshot: primary fine, weekly secondary resets ~7d out.
		scheduler.update("acc:model", {
			status: 200,
			primary: { usedPercent: 20, resetAtMs: now + 5 * 60_000 },
			secondary: { usedPercent: 30, resetAtMs: now + weekMs },
			updatedAt: now,
		});
		// Transient 60s 429.
		scheduler.markRateLimited("acc:model", 60_000, now);
		const decision = scheduler.getDeferral("acc:model", now + 1_000);
		expect(decision.defer).toBe(true);
		expect(decision.reason).toBe("rate-limit");
		// Must reflect the ~60s retry window, NOT the 7d weekly reset (which would
		// clamp to the 2h deferral cap). Allow the remaining ~59s.
		expect(decision.waitMs).toBeLessThanOrEqual(60_000);
		expect(decision.waitMs).toBeGreaterThan(50_000);
		// After the 429 window passes, the account is no longer rate-limit-deferred.
		const after = scheduler.getDeferral("acc:model", now + 61_000);
		expect(after.reason).not.toBe("rate-limit");
	});

});

it('clears only the recovered model quota without clearing sibling models',()=>{
 const scheduler=new PreemptiveQuotaScheduler();const now=Date.now();
 for(const key of ['account:model','account:model-other'])scheduler.update(key,{updatedAt:now,status:429,primary:{usedPercent:100,resetAtMs:now+60000},secondary:{}});
 scheduler.clear('account:model');
 expect(scheduler.getDeferral('account:model',now).defer).toBe(false);
 expect(scheduler.getDeferral('account:model-other',now).defer).toBe(true);
});
