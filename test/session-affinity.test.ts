import { describe, expect, it, vi } from "vitest";
import { SessionAffinityStore } from "../lib/session-affinity.js";

describe("SessionAffinityStore", () => {
	it("returns remembered account while entry is fresh", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000 });
		store.remember("session-a", 2, 1_000);

		expect(store.getPreferredAccountIndex("session-a", 5_000)).toBe(2);
	});

	it("expires entries after ttl", () => {
		const store = new SessionAffinityStore({ ttlMs: 1_000 });
		store.remember("session-a", 1, 1_000);

		expect(store.getPreferredAccountIndex("session-a", 2_500)).toBeNull();
		expect(store.size()).toBe(0);
	});

	it("evicts oldest entry when max size is reached", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 2_000);
		store.remember("s3", 2, 3_000);

		expect(store.getPreferredAccountIndex("s1", 3_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s2", 3_100)).toBe(1);
		expect(store.getPreferredAccountIndex("s3", 3_100)).toBe(2);
	});


	it("treats an updated entry as most recent when evicting at capacity", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 2_000);
		store.remember("s1", 0, 3_000);
		store.remember("s3", 2, 4_000);

		expect(store.getPreferredAccountIndex("s1", 4_100)).toBe(0);
		expect(store.getPreferredAccountIndex("s2", 4_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s3", 4_100)).toBe(2);
	});


	it("treats response-id updates as most recent when evicting at capacity", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 2_000);
		store.updateLastResponseId("s1", "response-1", 3_000);
		store.remember("s3", 2, 4_000);

		expect(store.getPreferredAccountIndex("s1", 4_100)).toBe(0);
		expect(store.getPreferredAccountIndex("s2", 4_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s3", 4_100)).toBe(2);
	});

	it("does not refresh eviction recency for a rejected older write version", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.rememberWithVersion("s1", 0, 1_000, 10);
		store.rememberWithVersion("s2", 1, 2_000, 11);
		store.updateLastResponseId("s1", "response-1", 3_000, 9);

		expect(store.getLastResponseId("s1", 3_100)).toBeNull();
		store.remember("s3", 2, 4_000);

		expect(store.getPreferredAccountIndex("s1", 4_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s2", 4_100)).toBe(1);
		expect(store.getPreferredAccountIndex("s3", 4_100)).toBe(2);
	});

	it("preserves insertion-order eviction when updated timestamps tie", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 1_000);
		store.remember("s2", 1, 2_000);
		store.remember("s1", 0, 2_000);
		store.remember("s3", 2, 3_000);

		expect(store.getPreferredAccountIndex("s1", 3_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s2", 3_100)).toBe(1);
		expect(store.getPreferredAccountIndex("s3", 3_100)).toBe(2);
	});

	it("uses write timestamps rather than insertion order after a backward clock move", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 10_000);
		store.remember("s2", 1, 5_000);
		store.remember("s3", 2, 6_000);

		expect(store.getPreferredAccountIndex("s1", 6_100)).toBe(0);
		expect(store.getPreferredAccountIndex("s2", 6_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s3", 6_100)).toBe(2);
	});


	it("matches scan-based eviction ordering across tied and backward timestamps", () => {
		for (let seed = 1; seed <= 12; seed += 1) {
			let state = seed;
			const random = (bound: number) => {
				state = (state * 1664525 + 1013904223) >>> 0;
				return Math.floor((state / 2 ** 32) * bound);
			};
			const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 7 });
			const reference = new Map<string, { accountIndex: number; updatedAt: number }>();
			const rememberReference = (key: string, accountIndex: number, updatedAt: number) => {
				if (!reference.has(key) && reference.size >= 7) {
					let oldestKey: string | undefined;
					let oldestTimestamp = Number.POSITIVE_INFINITY;
					for (const [candidateKey, candidate] of reference.entries()) {
						if (candidate.updatedAt < oldestTimestamp) {
							oldestTimestamp = candidate.updatedAt;
							oldestKey = candidateKey;
						}
					}
					if (oldestKey !== undefined) reference.delete(oldestKey);
				}
				reference.set(key, { accountIndex, updatedAt });
			};

			for (let step = 0; step < 160; step += 1) {
				const key = `s${random(16)}`;
				const action = random(20);
				if (action === 0) {
					store.forgetSession(key);
					reference.delete(key);
				} else if (action === 1) {
					const accountIndex = random(4);
					store.forgetAccount(accountIndex);
					for (const [candidateKey, candidate] of reference.entries()) {
						if (candidate.accountIndex === accountIndex) reference.delete(candidateKey);
					}
				} else if (action === 2) {
					const updatedAt = random(30);
					store.updateLastResponseId(key, `response-${step}`, updatedAt);
					const existing = reference.get(key);
					if (existing) {
						reference.set(key, { ...existing, updatedAt });
					}
				} else {
					const accountIndex = random(4);
					const updatedAt = random(30);
					store.remember(key, accountIndex, updatedAt);
					rememberReference(key, accountIndex, updatedAt);
				}
			}

			expect(store.size()).toBe(reference.size);
			for (let index = 0; index < 16; index += 1) {
				const key = `s${index}`;
				expect(store.getPreferredAccountIndex(key, 10_000)).toBe(reference.get(key)?.accountIndex ?? null);
			}
		}
	});


	it("preserves eviction order when account indexes shift after removal", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 3 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 2, 2_000);
		store.remember("s3", 1, 3_000);
		store.updateLastResponseId("s1", "response-1", 4_000);
		store.reindexAfterRemoval(0);
		store.remember("s4", 0, 5_000);

		expect(store.getPreferredAccountIndex("s1", 5_100)).toBe(0);
		expect(store.getPreferredAccountIndex("s2", 5_100)).toBeNull();
		expect(store.getPreferredAccountIndex("s3", 5_100)).toBe(0);
		expect(store.getPreferredAccountIndex("s4", 5_100)).toBe(0);
	});

	it("forgets all sessions mapped to account", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 10 });
		store.remember("s1", 0);
		store.remember("s2", 1);
		store.remember("s3", 1);

		const removed = store.forgetAccount(1);
		expect(removed).toBe(2);
		expect(store.getPreferredAccountIndex("s2")).toBeNull();
		expect(store.getPreferredAccountIndex("s3")).toBeNull();
		expect(store.getPreferredAccountIndex("s1")).toBe(0);
	});

	it("reindexes sessions after account removal", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 10 });
		store.remember("s1", 0);
		store.remember("s2", 2);
		store.remember("s3", 3);

		const shifted = store.reindexAfterRemoval(1);
		expect(shifted).toBe(2);
		expect(store.getPreferredAccountIndex("s2")).toBe(1);
		expect(store.getPreferredAccountIndex("s3")).toBe(2);
	});
	it("rejects invalid session keys and invalid account indices", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 4 });
		store.remember("   ", 1, 1_000);
		store.remember("session-x", Number.NaN, 1_000);
		store.remember("session-y", -1, 1_000);

		expect(store.getPreferredAccountIndex("session-x", 2_000)).toBeNull();
		expect(store.getPreferredAccountIndex(null, 2_000)).toBeNull();
		expect(store.size()).toBe(0);
	});

	it("truncates oversized session keys and can retrieve by truncated form", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 8 });
		const longKey = `  ${"x".repeat(300)}  `;
		const truncated = "x".repeat(256);
		store.remember(longKey, 3, 1_000);

		expect(store.getPreferredAccountIndex(truncated, 2_000)).toBe(3);
	});

	it("does not evict when updating an existing key at capacity", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 2 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 2_000);
		store.remember("s2", 2, 3_000);

		expect(store.getPreferredAccountIndex("s1", 3_500)).toBe(0);
		expect(store.getPreferredAccountIndex("s2", 3_500)).toBe(2);
		expect(store.size()).toBe(2);
	});

	it("forgets a specific session and no-ops on blank session key", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 10 });
		store.remember("s1", 0, 1_000);
		store.forgetSession("   ");
		store.forgetSession("s1");

		expect(store.getPreferredAccountIndex("s1", 2_000)).toBeNull();
		expect(store.size()).toBe(0);
	});

	it("returns zero for invalid forget/reindex requests", () => {
		const store = new SessionAffinityStore({ ttlMs: 60_000, maxEntries: 10 });
		store.remember("s1", 0, 1_000);

		expect(store.forgetAccount(Number.NaN)).toBe(0);
		expect(store.forgetAccount(-1)).toBe(0);
		expect(store.reindexAfterRemoval(Number.NaN)).toBe(0);
		expect(store.reindexAfterRemoval(-1)).toBe(0);
		expect(store.getPreferredAccountIndex("s1", 2_000)).toBe(0);
	});

	it("prunes expired sessions and keeps non-expired entries", () => {
		const store = new SessionAffinityStore({ ttlMs: 1_000, maxEntries: 10 });
		store.remember("s1", 0, 1_000);
		store.remember("s2", 1, 2_000);

		expect(store.prune(2_001)).toBe(1);
		expect(store.getPreferredAccountIndex("s1", 2_001)).toBeNull();
		expect(store.getPreferredAccountIndex("s2", 2_001)).toBe(1);
	});

	it("updates and retrieves the last response id for a live session", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 4 });
		store.remember("session-a", 1, 1_000);
		store.updateLastResponseId("session-a", "resp_123", 2_000);

		expect(store.getLastResponseId("session-a", 2_500)).toBe("resp_123");
		expect(store.getPreferredAccountIndex("session-a", 2_500)).toBe(1);
	});

	it("does not persist response ids for missing or expired sessions", () => {
		const store = new SessionAffinityStore({ ttlMs: 1_000, maxEntries: 4 });
		store.updateLastResponseId("missing", "resp_missing", 1_000);
		expect(store.getLastResponseId("missing", 1_500)).toBeNull();

		store.remember("session-a", 1, 1_000);
		store.updateLastResponseId("session-a", "resp_123", 2_500);
		expect(store.getLastResponseId("session-a", 2_500)).toBeNull();
		expect(store.size()).toBe(0);
	});

	it("preserves response id when account index is updated via remember()", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 4 });
		store.remember("session-a", 1, 1_000);
		store.updateLastResponseId("session-a", "resp_123", 2_000);
		store.remember("session-a", 2, 3_000);

		expect(store.getLastResponseId("session-a", 3_500)).toBe("resp_123");
		expect(store.getPreferredAccountIndex("session-a", 3_500)).toBe(2);
	});

	it("ignores stale response-id writes from older overlapping requests", () => {
		const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 4 });
		store.rememberWithVersion("session-a", 1, 1_000, 1);
		store.updateLastResponseId("session-a", "resp_first", 2_000, 1);
		store.rememberWithVersion("session-a", 2, 3_000, 2);
		store.updateLastResponseId("session-a", "resp_second", 4_000, 2);

		store.rememberWithVersion("session-a", 1, 5_000, 1);
		store.updateLastResponseId("session-a", "resp_stale", 5_000, 1);

		expect(store.getPreferredAccountIndex("session-a", 5_500)).toBe(2);
		expect(store.getLastResponseId("session-a", 5_500)).toBe("resp_second");
	});

	it("generates distinct default write versions for same-timestamp overlaps", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-06T00:00:00.000Z"));
		try {
			const store = new SessionAffinityStore({ ttlMs: 10_000, maxEntries: 4 });
			store.rememberWithVersion("session-a", 0, 1_000);
			store.rememberWithVersion("session-a", 1, 1_000);

			expect(store.getPreferredAccountIndex("session-a", 1_500)).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
