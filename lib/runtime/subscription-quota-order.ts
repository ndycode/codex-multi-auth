import { quotaWindowIsExhausted } from "../quota-readiness.js";
import type { QuotaCacheEntry } from "../quota-cache.js";

export interface SubscriptionQuotaPreference {
 plan: "subscription" | "free" | "unknown";
 remainingPercent: number | null;
 resetAtMs: number | null;
 urgency: number | null;
 exhausted: boolean;
 observedAt: number | null;
}
export const SUBSCRIPTION_RESERVE_PERCENT = 5;
export const SUBSCRIPTION_QUOTA_MAX_AGE_MS = 15 * 60_000;

export function hasFreshOrdinaryUsagePermission(entry: QuotaCacheEntry | null | undefined, now: number): boolean {
 const checkedAt = entry?.ordinaryUsageCheckedAt ?? entry?.updatedAt;
 return entry?.status === 200 && entry.ordinaryUsageAllowed === true && typeof checkedAt === "number" && Number.isFinite(checkedAt) && checkedAt <= now && now-checkedAt <= 60_000;
}

/** Scheduling hint only; percentages are not comparable dollar/token balances. */
export function subscriptionQuotaPreference(entry: QuotaCacheEntry | null | undefined, now: number): SubscriptionQuotaPreference {
 const planType = entry?.planType?.trim().toLowerCase();
 const plan = planType === "free" ? "free" : ["plus", "pro", "promax", "prolite", "team", "business", "self_serve_business_prolite", "enterprise", "edu", "edu_plus", "edu_pro"].includes(planType ?? "") ? "subscription" : "unknown";
 const windows = entry ? [entry.primary, entry.secondary] : [];
 // Admission uses the quota evidence lifetime. Ordering uses a shorter freshness window.
 const exhaustedAt = entry && !hasFreshOrdinaryUsagePermission(entry, now)
  ? windows.reduce<number | null>((latest, window) => {
   if (!quotaWindowIsExhausted(window, now, entry.updatedAt)) return latest;
   const observedAt = window.usageObservedAt ?? entry.updatedAt;
   return latest === null ? observedAt : Math.max(latest, observedAt);
  }, null)
  : null;
 const result: SubscriptionQuotaPreference = {
  plan, remainingPercent:null, resetAtMs:null, urgency:null,
  exhausted:exhaustedAt !== null, observedAt:exhaustedAt ?? entry?.updatedAt ?? null,
 };
 if (!entry || !Number.isFinite(entry.updatedAt) || entry.updatedAt > now || now-entry.updatedAt > SUBSCRIPTION_QUOTA_MAX_AGE_MS || entry.status !== 200) return result;
 const rankedWindows = windows.filter(window => {
  const observedAt = window.usageObservedAt ?? entry.updatedAt;
  return typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) &&
   window.usedPercent >= 0 && window.usedPercent <= 100 &&
   observedAt <= now && now - observedAt <= SUBSCRIPTION_QUOTA_MAX_AGE_MS &&
   !(typeof window.resetAtMs === "number" && window.resetAtMs <= now) &&
   !(window.resetAtMs === undefined && typeof window.windowMinutes === "number" &&
    window.windowMinutes > 0 && now >= observedAt + window.windowMinutes * 60_000);
 });
 // Unknown reset of a tighter window must not be replaced with an easier window.
 rankedWindows.sort((a,b)=>(b.usedPercent ?? 0)-(a.usedPercent ?? 0) || (a.resetAtMs ?? Infinity)-(b.resetAtMs ?? Infinity));
 const window = rankedWindows[0];
 if (!window) return result;
 result.remainingPercent = 100-(window.usedPercent ?? 0);
 if (!result.exhausted) result.observedAt = window.usageObservedAt ?? entry.updatedAt;
 if (typeof window.resetAtMs === "number" && Number.isFinite(window.resetAtMs) && window.resetAtMs > now) {
  result.resetAtMs=window.resetAtMs;
  result.urgency=result.remainingPercent/(Math.max(60_000,window.resetAtMs-now)/3_600_000);
 }
 return result;
}
export function usesSubscriptionReserve(preference: SubscriptionQuotaPreference | undefined): boolean {
 return preference?.remainingPercent !== null && preference?.remainingPercent !== undefined && preference.remainingPercent <= SUBSCRIPTION_RESERVE_PERCENT;
}
/** Negative means a should be used first. Equal hints leave existing health/affinity scoring intact. */
export function compareSubscriptionQuota(a: SubscriptionQuotaPreference, b: SubscriptionQuotaPreference): number {
 return Number(a.exhausted)-Number(b.exhausted) || Number(usesSubscriptionReserve(a))-Number(usesSubscriptionReserve(b)) || (a.resetAtMs ?? Infinity)-(b.resetAtMs ?? Infinity) || (b.remainingPercent ?? -1)-(a.remainingPercent ?? -1);
}
