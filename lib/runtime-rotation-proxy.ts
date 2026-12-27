import { carryRuntimeQuotaState } from "./runtime/carry-runtime-quota-state.js";
import { resolveAccountRecordId } from "./storage/record-identity.js";
import { DecisionsRuntime } from "./runtime/decisions-runtime.js";
import { createAutomaticApiCheck, startAutomaticApiChecks } from "./runtime/automatic-api-checks.js";
import { startAutomaticAccountChecks } from "./runtime/automatic-account-checks.js";
import { createAutomaticSubscriptionCheck } from "./runtime/automatic-subscription-checks.js";
import { ClientCancellationError } from "./request/client-cancellation.js";
import { fetchWithProxy } from "./request/proxy-fetch.js";
import { createNativeAccountStorageReader } from "./runtime/native-account-storage.js";
import { mergeResetQuotaObservation, resetSnapshotQuota, resetReceiptIdentity } from "./runtime/reset-credits.js";
import { createResetCreditService, loadResetCreditState } from "./runtime/account-reset-credits.js";
import { ConfirmedResetReconciler, settleReceiptBaselines, type ReceiptRead } from "./runtime/confirmed-reset-reconciler.js";
import { recoverResetQuota, primaryPoolFullyExhausted } from "./runtime/reset-credit-routing.js";
import { readSubscriptionQuotaEvent } from "./runtime/subscription-quota-event.js";
import { loadQuotaCache, type QuotaCacheEntry } from "./quota-cache.js";
import { findQuotaCacheEntryForAccount } from "./quota-readiness.js";
import { hasFreshOrdinaryUsagePermission, subscriptionQuotaPreference, compareSubscriptionQuota, type SubscriptionQuotaPreference } from "./runtime/subscription-quota-order.js";
import { inferenceAccountKey } from "./runtime/inference-activity.js";
import { modelScopeId, workspaceModelScopes } from "./runtime/workspace-model-scopes.js";
import { RuntimeCapabilityFailures, classifyCapabilityFailure } from "./runtime/runtime-capability-failures.js";
import { ResponseOutcome } from "./request/response-outcome.js";
import { MAX_UPSTREAM_WEBSOCKET_REQUEST_BYTES, ResponsesWebSocketGateway } from "./runtime/responses-websocket.js";
import { enrichPersistedApiCapabilities } from "./runtime/persisted-api-capabilities.js";
import { ApiModelCapabilities } from "./runtime/api-model-capabilities.js";
import { saveModelInventory } from "./runtime/model-discovery-status.js";
import { loadApiRoutes, updateApiModelDiscovery } from "./api-route-store.js";
import { ApiModelRuntime } from "./runtime/api-model-runtime.js";
import { buildVisibleModelUnion, parseModelRoute, canonicalServiceTier, type RouteModel } from "./model-route-policy.js";
import { isSameNativeAccount, syncNativeAccountCredentials } from "./runtime/native-account-sync.js";
import { sanitizeEmail } from "./auth/token-utils.js";
import { isNativeClientToken } from "./runtime/native-client-auth.js";
import { CatalogRetryError, AccountModelCatalog, clampCatalogRetryMs } from "./runtime/account-model-catalog.js";
import { detectInstalledCodexCliVersion, CLIENT_VERSION_PATTERN } from "./codex-cli/version.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import * as zlib from "node:zlib";
import {
	AccountManager,
	AUTH_INVALIDATION_MARKER,
	currentRejectionSequence,
	extractAccountId,
	getRateLimitObservationKey,
	type ManagedAccount,
} from "./accounts.js";
import { withRoutingMutex } from "./routing-mutex.js";
import { getQuotaKey, quotaResetTime, selectedQuotaWorkspace, workspaceQuotaKey } from "./accounts/rate-limits.js";
import {
	getFetchTimeoutMs,
	getNetworkErrorCooldownMs,
	getRetryAllAccountsMaxRetries,
	getServerErrorCooldownMs,
	getSessionAffinity,
	getSessionAffinityMaxEntries,
	getSessionAffinityTtlMs,
	getStreamStallTimeoutMs,
	getRuntimeProxyMaxRequestBodyMiB,
	getMinRotationIntervalMs,
	getTokenInvalidationCooldownMs,
	getTokenRefreshSkewMs,
	getPidOffsetEnabled,
	getPreemptiveQuotaEnabled,
	getPreemptiveQuotaMaxDeferralMs,
	getPreemptiveQuotaRemainingPercent5h,
	getPreemptiveQuotaRemainingPercent7d,
	getContextBudgetGuardEnabled,
	getContextBudgetGuardSoftPercent,
	getContextBudgetGuardHardPercent,
	getContextBudgetGuardModelWindowOverrides,
	getRoutingMutexMode,
	getSchedulingStrategy,
	loadPluginConfig,
} from "./config.js";
import {
	CODEX_BASE_URL,
	HTTP_STATUS,
	LUNA_RESERVE_MODEL,
	MAX_RATE_LIMIT_DELAY_MS,
	RATE_LIMIT_CACHE_TTL_MS,
	OPENAI_HEADERS,
	OPENAI_HEADER_VALUES,
	URL_PATHS,
	isPersistentReasoningEffort,
	resolveStreamStallTimeoutMs,
	toCatalogReasoningEffort,
} from "./constants.js";
import { getModelFamily, type ModelFamily } from "./prompts/codex.js";
import { CURRENT_CODEX_MODEL } from "./request/helpers/model-map.js";
import {
	recordRuntimeInferenceRequest,
	flushRuntimeInferenceActivity,
	mutateRuntimeObservabilitySnapshot,
	recordRuntimeAccountRecovery,
	recordRuntimePoolExhaustion,
} from "./runtime/runtime-observability.js";
import {
	createRuntimeUsageRecorder,
	evaluateRuntimePolicy,
	loadRuntimePolicyState,
	type RuntimePolicyDecision,
} from "./policy/runtime-policy.js";
import { createUsageStreamScanner } from "./usage/usage-extraction.js";
import {
	isModelAtCapacityError,
	isWorkspaceDisabledError,
} from "./request/fetch-helpers.js";
import {
	mergeQuotaSchedulerSnapshotWindows,
	PreemptiveQuotaScheduler,
	readQuotaSchedulerSnapshot,
	type QuotaSchedulerSnapshot,
	type QuotaThresholdOverride,
} from "./preemptive-quota-scheduler.js";
import { ContextBudgetGuard } from "./context-budget-guard.js";
import {
	buildContextBudgetHeaders,
	createContextBudgetPauseResponse,
} from "./context-budget-response.js";
import { createLogger, maskString, runWithCorrelationId } from "./logger.js";
import { CodexValidationError } from "./errors.js";
import { normalizeEmailKey } from "./storage/identity.js";
import {
	buildPinnedUnavailableErrorBody,
	buildTokenInvalidationBody,
	extractErrorCodeFromBody,
	isTokenInvalidationError,
	normalizeExhaustionStatus,
	parseRetryAfterBodyMs,
	parseRetryAfterHeaderMs,
} from "./request/rate-limit-decision.js";
import {
	forwardStreamingResponse,
	HOP_BY_HOP_HEADERS,
	readErrorBody,
	responseHeadersForClient,
	withTimeout,
} from "./request/stream-failover-runtime.js";
import { getAccountRecoveryBoundsForFamily } from "./runtime/account-status.js";
import { chooseAccount, chooseTranscriptionAccount } from "./runtime/rotation-account-selection.js";
import {
	createRotationProxyState,
	recoverStaleRuntimeState,
	reloadRuntimeCredentials,
	type RotationProxyState,
} from "./runtime/rotation-proxy-state.js";
import {
	REALTIME_CALL_UPSTREAM_PATH,
	RealtimeCallRequestError,
	createRealtimeSidebandRelay,
	isRealtimeCallPath,
	parseRealtimeCallId,
	translateRealtimeCallRequest,
} from "./runtime/realtime-calls.js";
import type {
	ExhaustionReason,
	RequestContext,
	RuntimeProxyHttpError,
	RuntimeRotationAccountIdentity,
	RuntimeRotationProxyOptions,
	RuntimeRotationProxyServer,
	RuntimeRotationProxyStatus,
} from "./runtime/rotation-server-types.js";
import { readStorageMetaFromDisk } from "./runtime/rotation-storage-meta.js";
import {
	applyMonotonicAuthCooldown,
	DEFAULT_AUTH_FAILURE_COOLDOWN_MS,
	ensureFreshAccessToken,
	redirectRuntimeRefreshCommits,
	withRuntimeCredentialLock,
	resolveRuntimeRefreshCommitManager,
	resolveRuntimeRefreshTarget,
} from "./runtime/rotation-token-refresh.js";
import { SessionAffinityStore } from "./session-affinity.js";
import type { RequestBody } from "./types.js";
import { isRecord, sleep } from "./utils.js";

// Re-exports: these symbols were defined in this module before the §4.1.3
// phase-1 and phase-2 carves and are part of its public surface (lib/index.ts
// star-exports this file; tests and scripts import them from here). Keep every
// existing import path working.
export type {
	RuntimeRotationProxyOptions,
	RuntimeRotationProxyServer,
	RuntimeRotationProxyStatus,
} from "./runtime/rotation-server-types.js";
export {
	buildPinnedUnavailableErrorBody,
	buildTokenInvalidationBody,
} from "./request/rate-limit-decision.js";
export type { PinnedUnavailableErrorBody } from "./request/rate-limit-decision.js";
export { chooseAccount } from "./runtime/rotation-account-selection.js";
export {
	maybeInvalidateAffinityFromDisk,
	readPinnedAccountIndexFromDisk,
	readStorageMetaFromDisk,
	resetPinCacheForTesting,
} from "./runtime/rotation-storage-meta.js";
export type { StorageMeta } from "./runtime/rotation-storage-meta.js";
export { resetRuntimePolicyCacheForTests } from "./policy/runtime-policy-cache.js";

const DEFAULT_HOST = "127.0.0.1";

function isLoopbackHost(host: string): boolean {
	const normalized = host.trim().toLowerCase();
	return (
		normalized === "127.0.0.1" ||
		normalized === "localhost" ||
		normalized === "::1" ||
		normalized === "[::1]"
	);
}

// IPv6 literals must be presented in two distinct forms and the proxy
// previously conflated them (runtime-proxy IPv6 bug). Node's
// net.Server.listen(port, host) requires the RAW literal ("::1"); a bracketed
// literal ("[::1]") makes the bind fail or behave wrong. Conversely a URL
// authority requires the BRACKETED literal ("[::1]") so "http://[::1]:port"
// parses unambiguously — the raw form yields the unparseable "http://::1:port".
// Normalize each form ONCE at startup so concurrent rotation paths never race
// on inconsistent host string representations.
function stripIpv6Brackets(host: string): string {
	const trimmed = host.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

// Raw literal suitable for server.listen: "[::1]" -> "::1", others unchanged.
function toBindHost(host: string): string {
	return stripIpv6Brackets(host);
}

// URL authority host: IPv6 literals are bracketed ("::1" -> "[::1]") while
// IPv4 addresses and hostnames (no embedded colon) pass through unchanged.
function toUrlHost(host: string): string {
	const bare = stripIpv6Brackets(host);
	return bare.includes(":") ? `[${bare}]` : bare;
}

/**
 * True only for a NUMERIC loopback literal, as `new URL().hostname` reports it.
 *
 * Duplicates the wrapper's predicate (scripts/codex.js) at library level — a
 * hostname like "localhost" is deliberately NOT enough: it is resolved by the
 * OS at connect time, so an /etc/hosts or Windows hosts entry can point it at
 * a routable address, and the upstream request carries the managed OAuth
 * bearer token and the request body. WHATWG URL always reports an IPv6 host in
 * its bracketed form, so `::1` is only ever seen here as `[::1]`.
 */
function isNumericLoopbackUrlHostname(hostname: string): boolean {
	if (hostname === "[::1]") {
		return true;
	}
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
	if (!ipv4) {
		return false;
	}
	const octets = ipv4.slice(1).map((part) => Number(part));
	if (octets.some((octet) => !Number.isInteger(octet) || octet > 255)) {
		return false;
	}
	// The whole 127.0.0.0/8 block is loopback, not just 127.0.0.1.
	return octets[0] === 127;
}

/**
 * Whether the raw URL text carries an explicit `:port` (mirrors the wrapper).
 *
 * `new URL()` erases a port that matches the scheme default, so
 * `http://127.0.0.1:80/x` reports `parsed.port === ""` and a `!parsed.port`
 * check would reject a perfectly valid, explicitly-ported loopback URL.
 */
function urlHasExplicitPort(raw: string): boolean {
	const withoutScheme = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
	const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? "";
	// Strip userinfo first, or a password containing ':' reads as a port.
	const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
	if (hostAndPort.startsWith("[")) {
		const close = hostAndPort.indexOf("]");
		return close !== -1 && /^:\d+$/.test(hostAndPort.slice(close + 1));
	}
	const colon = hostAndPort.indexOf(":");
	return colon !== -1 && /^:\d+$/.test(hostAndPort.slice(colon));
}

/**
 * Library-boundary enforcement for the upstream the proxy forwards managed
 * OAuth Bearer tokens to (runtime-proxy trust boundary).
 *
 * `options.upstreamBaseUrl` is a library input: callers are not all the
 * wrapper, so the env-var validation in scripts/codex.js does not protect this
 * boundary. A non-https or non-loopback value would exfiltrate account tokens
 * to whatever host it names. The policy mirrors the wrapper exactly: https is
 * always allowed, while http is accepted only for the documented dev path — a
 * NUMERIC loopback host (127.0.0.0/8 or [::1], never a name) with an explicit
 * port — and no URL may carry credentials, a query, or a fragment.
 */
function assertAllowedUpstreamBaseUrl(raw: string): void {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new CodexValidationError(
			`Runtime rotation proxy upstreamBaseUrl is not a valid absolute URL.`,
			{ field: "upstreamBaseUrl", expected: "an https URL, or an http URL on a numeric loopback host with an explicit port" },
		);
	}

	const isDevLoopback =
		parsed.protocol === "http:" &&
		isNumericLoopbackUrlHostname(parsed.hostname.toLowerCase()) &&
		Boolean(parsed.port || urlHasExplicitPort(raw));
	if (
		(parsed.protocol !== "https:" && !isDevLoopback) ||
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash
	) {
		throw new CodexValidationError(
			`Runtime rotation proxy refuses upstreamBaseUrl "${raw}". ` +
				"It forwards managed OAuth tokens: use https, or http only on a " +
				"numeric loopback host (127.0.0.0/8 or [::1]; a name such as " +
				'"localhost" can resolve off-host) with an explicit port, and no ' +
				"credentials, query, or fragment.",
			{
				field: "upstreamBaseUrl",
				expected: "an https URL, or an http URL on a numeric loopback host with an explicit port",
				context: { upstreamBaseUrl: raw },
			},
		);
	}
}

/**
 * Whether a fetch rejection is undici refusing to follow a redirect.
 *
 * The upstream fetch runs `redirect: "error"` so a 3xx can never re-send the
 * managed Bearer token to an arbitrary host. Instead of a Response, fetch
 * rejects with `TypeError("fetch failed")` whose `cause` is the network error
 * `unexpected redirect` (see undici's httpNetworkOrCacheFetch). Check the cause
 * level and the bare message so a custom fetchImpl delivering the same network
 * error unwrapped classifies identically.
 */
function isRedirectRejection(error: unknown): boolean {
	return [error, (error as { cause?: unknown } | null)?.cause].some(
		(candidate) =>
			candidate instanceof Error && candidate.message === "unexpected redirect",
	);
}

// Structured logger for the default-on runtime proxy (errors-logging-01,
// runtime-proxy-04). Previously the 1900-LOC proxy had zero logger integration;
// failures surfaced only as a last-write-wins status.lastError string. Logs are
// level-gated and carry the per-request correlation id set in handleRequest.
const proxyLog = createLogger("runtime-proxy");

/**
 * Pinned skip reasons that no timer clears: the account stays unselectable
 * after any concurrent rate-limit record or cooldown expires, so the pinned
 * 503 must not advertise that record's expiry as a recovery time.
 */
const PINNED_PERMANENT_SKIP_REASONS: ReadonlySet<string> = new Set([
	"missing",
	"disabled",
	"workspace-disabled",
	"policy-blocked",
	AUTH_INVALIDATION_MARKER,
]);
const DEFAULT_QUOTA_REMAINING_THRESHOLD = 10;

/** @internal Stable identity key for in-memory quota snapshots across reloads. */
/**
 * Quota-scheduler key prefix identifying ONE account across every family and
 * model key it owns.
 *
 * The trailing separator is part of the contract: without it the prefix
 * `account:email:foo` also matches `account:email:foobar:codex`, so clearing
 * one account's observations would silently clear a neighbour's.
 */
export function buildQuotaScheduleAccountPrefix(
	account: Pick<ManagedAccount, "accountId" | "email" | "refreshToken"> & {
		/** Stable per-record discriminator retained across token/account-id updates. */
		addedAt?: number;
		recordId?: string;
	},
): string {
	const emailKey = normalizeEmailKey(account.email);
	const accountId = account.accountId?.trim();
	const refreshToken = account.refreshToken?.trim() ?? "";
	const recordId = account.recordId?.trim();
	const recordDiscriminator =
		typeof account.addedAt === "number" &&
		Number.isFinite(account.addedAt) &&
		account.addedAt > 0
			? `:added:${Math.floor(account.addedAt)}`
			: "";
	const accountIdentity = recordId
		? `record:${recordId}`
		: emailKey
		? `email:${emailKey}${recordDiscriminator}`
		: accountId
			? `id:${accountId}${recordDiscriminator}`
			: `refresh:${createHash("sha256").update(refreshToken).digest("hex")}${recordDiscriminator}`;
	return `account:${accountIdentity}:`;
}

export function buildQuotaScheduleKey(
	account: Pick<ManagedAccount, "accountId" | "email" | "refreshToken"> & {
		/** Stable per-record discriminator retained across token/account-id updates. */
		addedAt?: number;
		recordId?: string;
        workspaces?: ManagedAccount["workspaces"];
        currentWorkspaceIndex?: number;
        access?: string;
        codexCliMirror?: ManagedAccount["codexCliMirror"];
	},
	family: ModelFamily,
	model?: string | null,
	servingWorkspaceId?: string,
): string {
	const workspace = account.workspaces?.length ? servingWorkspaceId ?? selectedQuotaWorkspace(account) : undefined;
    const scope = workspace ? `workspace:${modelScopeId(workspace)}:` : "";
	return `${buildQuotaScheduleAccountPrefix(account)}${scope}${model ?? family}`;
}

function buildOrdinaryQuotaKey(account: ManagedAccount, servingWorkspaceId?: string): string {
	const workspace = servingWorkspaceId ?? selectedQuotaWorkspace(account);
	return `${buildQuotaScheduleAccountPrefix(account)}ordinary-quota:${workspace ? modelScopeId(workspace) : ""}`;
}

const DEFAULT_MAX_RUNTIME_ACCOUNT_ATTEMPTS = 4;
// This is a hard safety ceiling over every pinned selection pass, including
// branches that do not consume the transient-attempt budget. It deliberately
// overrides larger retry settings for pinned requests.
const MAX_PINNED_SELECTION_ITERATIONS = 16;
/**
 * Ceiling on same-account re-sends for one pinned request.
 *
 * The pool's transient budget is derived from `retryAllAccountsMaxRetries`,
 * whose documented meaning is "wait and retry when EVERY account is
 * rate-limited". For an unpinned pool that budget spends across different
 * accounts; for a pin every unit of it is another copy of the same
 * (non-idempotent) request to the same upstream, so raising that pool knob
 * must not silently multiply pinned re-sends. A user who LOWERS the knob
 * still gets fewer attempts.
 */
const MAX_PINNED_TRANSIENT_ATTEMPTS = 4;
/**
 * Backoff before each pinned re-attempt: 250ms, 500ms, 1s, capped.
 *
 * A pinned retry re-sends the SAME non-idempotent request to the SAME
 * upstream, and the retry loop has no other delay anywhere in it. The
 * account's cooldown used to supply that spacing by accident, by blocking
 * selection outright — which is also why the retry budget could never be
 * spent. Waiving the cooldown for the retry (see `allowPinnedCooldown`)
 * removes that accidental spacing, so replace it with a real one that is
 * short enough not to dominate the request's latency: at most
 * 250 + 500 + 1000 = 1.75s across the whole request at the default budget.
 */
const PINNED_RETRY_BACKOFF_STEPS_MS = [250, 500, 1_000] as const;

function pinnedRetryBackoffMs(attempt: number): number {
	const index = Math.min(
		Math.max(0, attempt - 1),
		PINNED_RETRY_BACKOFF_STEPS_MS.length - 1,
	);
	return PINNED_RETRY_BACKOFF_STEPS_MS[index] ?? 0;
}

/**
 * Backoff schedule for a model-capacity wait (issue #689).
 *
 * Deliberately much longer than `PINNED_RETRY_BACKOFF_STEPS_MS`. That schedule
 * spaces out re-sends of a request whose account might already be fine;
 * capacity pressure is upstream and measured in minutes, so re-sending every
 * 250ms would just be a tight poll against a busy backend. The last step
 * repeats for every attempt past the table.
 */
const CAPACITY_RETRY_BACKOFF_STEPS_MS = [
	2_000, 5_000, 15_000, 30_000, 60_000,
] as const;

/**
 * Default wall-clock ceiling on capacity waiting for ONE request.
 *
 * The reporter's case is a long-running task started before stepping away, so
 * the default has to be long enough to outlast a real capacity blip. It is
 * still a hard ceiling: the request ends with the normal pool-exhausted 503
 * rather than hanging forever.
 */
const DEFAULT_MODEL_CAPACITY_RETRY_MS = 10 * 60_000;
const MAX_MODEL_CAPACITY_RETRY_MS = 60 * 60_000;
const MODEL_CAPACITY_RETRY_ENV = "CODEX_MULTI_AUTH_MODEL_CAPACITY_RETRY_MS";

function getApiModelRuntime(state:RotationProxyState):ApiModelRuntime {
 if(state.apiModelRuntime)return state.apiModelRuntime;
 const production=state.readApiRoutes===loadApiRoutes;
 // Public documentation survives refresh outages without retaining paid probe state.
 if(production)state.apiModelCapabilities??=new ApiModelCapabilities(state.upstreamFetchImpl,state.now);
 state.apiModelRuntime=new ApiModelRuntime(state.fetchImpl,state.now,production?updateApiModelDiscovery:undefined,production?(models,refresh,route,force)=>enrichPersistedApiCapabilities(models,refresh,route,force,{fetchImpl:state.upstreamFetchImpl,now:state.now,metadata:state.apiModelCapabilities,requireStoredRoute:true}):undefined,()=>{
  const runtime=state.apiModelRuntime;
  if(!runtime)return;
  const models=[...(state.catalogOAuthModels??[]),...buildVisibleModelUnion(runtime.cachedCatalogs())];
  setCatalogEtag(state,models);
  if(state.catalogInventory){
   state.catalogInventory={...state.catalogInventory,checkedAt:state.now(),entries:[
    ...state.catalogInventory.entries.filter(entry=>entry.kind==="oauth"),
    ...runtime.statuses(state.catalogApiRoutes??[]).map(entry=>({id:modelScopeId(entry.kind,entry.id),label:entry.label,kind:entry.kind,enabled:runtime.cachedCatalogs().some(c=>c.id===entry.id&&c.enabled),checkedAt:entry.checkedAt,error:entry.error,failure:entry.failure,lastSuccessfulAt:entry.lastSuccessfulAt,models:entry.availableModels,visibleModels:entry.visibleModels,entitlements:entry.entitlements})),
   ]};
   void saveModelInventory(state.catalogInventory).catch(()=>{state.status.lastError="Model discovery status could not be saved";});
  }
 },state.apiAdmissionWaitMs);
 return state.apiModelRuntime;
}
function setCatalogEtag(state:RotationProxyState,models:RouteModel[]):string {
 return state.catalogEtag='"'+createHash("sha256").update(JSON.stringify(models)).digest("hex")+'"';
}


function capacityRetryBackoffMs(attempt: number): number {
	const index = Math.min(
		Math.max(0, attempt - 1),
		CAPACITY_RETRY_BACKOFF_STEPS_MS.length - 1,
	);
	return CAPACITY_RETRY_BACKOFF_STEPS_MS[index] ?? 0;
}

/**
 * Total time one request may spend waiting out model capacity.
 *
 * `0` disables the behaviour entirely and restores the pre-#689 handling, where
 * a capacity response rotates the pool and 503s. Anything unparseable falls
 * back to the default rather than disabling, so a typo does not silently turn
 * the feature off.
 */
export function normalizeModelCapacityRetryMs(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return DEFAULT_MODEL_CAPACITY_RETRY_MS;
	}
	return Math.min(Math.floor(value), MAX_MODEL_CAPACITY_RETRY_MS);
}

export function resolveModelCapacityRetryMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = (env[MODEL_CAPACITY_RETRY_ENV] ?? "").trim();
	if (!raw) return DEFAULT_MODEL_CAPACITY_RETRY_MS;
	// An explicit 0 is the documented kill switch and must survive normalization,
	// which otherwise treats "not a usable number" as "use the default".
	const parsed = Number(raw);
	if (parsed === 0) return 0;
	return normalizeModelCapacityRetryMs(parsed);
}

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const MAX_THREAD_GOAL_FALLBACKS = 512;
const ALLOWED_RESPONSES_PATHS = new Set([
	URL_PATHS.RESPONSES,
	URL_PATHS.CODEX_RESPONSES,
	`/v1${URL_PATHS.RESPONSES}`,
	`/v1${URL_PATHS.CODEX_RESPONSES}`,
]);
const ALLOWED_MODELS_PATHS = new Set([
	URL_PATHS.MODELS,
	`/v1${URL_PATHS.MODELS}`,
]);
const ALLOWED_IMAGE_PATHS = new Set([
	"/images/generations",
	"/images/edits",
	"/v1/images/generations",
	"/v1/images/edits",
]);
const ALLOWED_TRANSCRIBE_PATHS = new Set<string>([
	URL_PATHS.TRANSCRIBE,
]);
const ALLOWED_THREAD_GOAL_PATHS = new Set([
	"/thread/goal/get",
	"/thread/goal/set",
	"/codex/thread/goal/get",
	"/codex/thread/goal/set",
]);

/**
 * Codex standalone web search (`web.run`) posts to `<provider base>/alpha/search`.
 * Against ChatGPT the provider base is `/backend-api/codex`, so the upstream
 * path is `/codex/alpha/search` (#752).
 */
const ALLOWED_SEARCH_PATHS = new Set([
	"/alpha/search",
	"/codex/alpha/search",
]);
const SEARCH_UPSTREAM_PATH = "/codex/alpha/search";

function isResponsesPath(pathname: string): boolean {
	return ALLOWED_RESPONSES_PATHS.has(pathname);
}

function isModelsPath(pathname: string): boolean {
	return ALLOWED_MODELS_PATHS.has(pathname);
}

function isThreadGoalPath(pathname: string): boolean {
	return ALLOWED_THREAD_GOAL_PATHS.has(pathname);
}

function normalizeThreadGoalUpstreamPath(pathname: string): string {
	return pathname.startsWith("/codex/") ? pathname : `/codex${pathname}`;
}

function headersFromIncoming(req: IncomingMessage): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const item of value) {
				headers.append(key, item);
			}
			continue;
		}
		headers.set(key, value);
	}
	return headers;
}

function createOutboundHeaders(
	incoming: Headers,
	account: ManagedAccount,
	accessToken: string,
	accountId: string,
): Headers {
	const headers = new Headers(incoming);
	for (const name of HOP_BY_HOP_HEADERS) {
		headers.delete(name);
	}
	headers.delete("host");
	headers.delete("x-api-key");
	// Never forward inbound client credentials upstream: a Cookie / proxy-auth
	// header would ride along with the managed OAuth Bearer to OpenAI.
	headers.delete("cookie");
	headers.delete("proxy-authorization");
	// Local capability marker for Codex image_gen, never an upstream credential.
	headers.delete("x-openai-actor-authorization");
	headers.set("authorization", `Bearer ${accessToken}`);
	headers.set(OPENAI_HEADERS.ACCOUNT_ID, accountId);
	headers.set(OPENAI_HEADERS.BETA, OPENAI_HEADER_VALUES.BETA_RESPONSES);
	headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	return headers;
}

/** Files every native Responses request reads change rarely; share one read per second. */
const PER_REQUEST_READ_TTL_MS = 1000;
function cachedRead<T>(state: RotationProxyState, key: string, load: () => Promise<T>): Promise<T> {
	const cache = state.readCache ??= new Map();
	const now = Date.now();
	const hit = cache.get(key);
	if (hit && hit.at <= now && now - hit.at < PER_REQUEST_READ_TTL_MS) return hit.value as Promise<T>;
	const value = load();
	cache.set(key, { at: now, value });
	value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
	return value;
}

async function readResetCredits(): Promise<ReceiptRead> {
	const sequence = currentRejectionSequence();
	return { state: await loadResetCreditState(), sequence };
}

function catalogAccountKey(account: ManagedAccount): string {
	return workspaceModelScopes(account).find(scope=>scope.bound)?.id ?? "unavailable";
}

function isAuthorizedClient(headers: Headers, clientApiKey: string): boolean {
	const authorization = headers.get("authorization") ?? "";
	const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
	const bearer = bearerMatch?.[1]?.trim();
	if (bearer && safeEqual(bearer, clientApiKey)) return true;
	const apiKey = headers.get("x-api-key");
	return typeof apiKey === "string" && safeEqual(apiKey, clientApiKey);
}

function safeEqual(left: string, right: string): boolean {
	const leftBuffer = Buffer.from(left, "utf8");
	const rightBuffer = Buffer.from(right, "utf8");
	const compareLength = Math.max(leftBuffer.length, rightBuffer.length, 1);
	const paddedLeft = Buffer.alloc(compareLength);
	const paddedRight = Buffer.alloc(compareLength);
	leftBuffer.copy(paddedLeft);
	rightBuffer.copy(paddedRight);
	return timingSafeEqual(paddedLeft, paddedRight) && leftBuffer.length === rightBuffer.length;
}

function readTrimmedString(value: string | undefined): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function accountIdentityFromAccount(
	account: ManagedAccount,
	updatedAt: number,
): RuntimeRotationAccountIdentity {
	return {
		index: account.index,
		label: `Account ${account.index + 1}`,
		accountId: readTrimmedString(account.accountId),
		updatedAt,
	};
}

function recordLastRuntimeAccount(
	status: RuntimeRotationProxyStatus,
	identity: RuntimeRotationAccountIdentity,
	requestedWorkspaceId: string,
): void {
	status.lastAccountIndex = identity.index;
	status.lastAccountLabel = identity.label;
	status.lastAccountId = identity.accountId;
	status.lastRequestedWorkspaceId = requestedWorkspaceId;
	status.lastAccountUpdatedAt = identity.updatedAt;
	mutateRuntimeObservabilitySnapshot((snapshot) => {
		snapshot.lastAccountIndex = identity.index;
		snapshot.lastAccountLabel = identity.label;
		snapshot.lastAccountEmail = null;
		snapshot.lastAccountId = identity.accountId;
		snapshot.lastRequestedWorkspaceId = requestedWorkspaceId;
		snapshot.lastAccountUpdatedAt = identity.updatedAt;
	});
}

async function persistRuntimeActiveAccount(
	accountManager: AccountManager,
	account: ManagedAccount,
	family: ModelFamily,
	isPinned: boolean,
	schedulingStrategy: string,
	preserveDesktopLogin = false,
): Promise<void> {
	if (isPinned) {
		// When the user has manually pinned an account, the proxy MUST NOT
		// clobber that pin via markSwitched("rotation"), saveToDiskDebounced(),
		// or syncCodexCliActiveSelectionForIndex(). Pin mutations only flow
		// from the `switch`/`unpin`/`best` CLI commands. See #474.
		return;
	}
	try {
		// accounts-01/08: serialize the cursor mutation through the routing mutex
		// (when routingMutex="enabled") because this commit spans an await
		// (syncCodexCliActiveSelectionForIndex), which is the lost-update window the
		// mutex exists to close. In legacy mode markSwitchedLocked runs inline, so
		// behavior is unchanged by default.
		//
		// L4 fix: in "enabled" mode the SELECTION path already committed the cursor
		// for this account inside the routing mutex (atomic select+commit, see the
		// hot-path caller). Re-running markSwitchedLocked here — after the upstream
		// fetch, in a *separate* critical section — would redundantly re-advance the
		// cursor and could clobber a concurrent request's atomic advance that landed
		// while this request was awaiting upstream. So only do the locked cursor
		// commit in legacy mode, where selection does NOT commit under a lock and
		// this remains the sole commit site (preserving legacy behavior exactly).
		// `saveToDiskDebounced` + CLI sync still run in both modes: they snapshot the
		// current in-memory state / mirror the CLI selection and do not advance the
		// in-memory rotation cursor.
		//
		// Sequential scheduling fix (#509): in "sequential" mode a within-request
		// fallback to a different account must NOT advance the drain-first primary
		// pointer — only a true primary-exhaustion in chooseAccount may do that.
		// Apply the same guard here as the in-loop re-commit (lines 939-958) so
		// the legacy branch cannot silently clobber the sequential drain order.
		if (
			accountManager.getRoutingMutexMode() !== "enabled" &&
			schedulingStrategy !== "sequential"
		) {
			await accountManager.markSwitchedLocked(account, "rotation", family);
		}
		accountManager.saveToDiskDebounced();
		if (!preserveDesktopLogin) await accountManager.syncCodexCliActiveSelectionForIndex(account.index);
	} catch {
		// Runtime forwarding must not fail after a valid upstream response just
		// because the local status mirrors are temporarily locked.
	}
}

function createRuntimeProxyHttpError(
	message: string,
	statusCode: number,
	code: string,
): RuntimeProxyHttpError {
	return Object.assign(new Error(message), { statusCode, code });
}

function isRuntimeProxyHttpError(error: unknown): error is RuntimeProxyHttpError {
	return (
		error instanceof Error &&
		"statusCode" in error &&
		typeof error.statusCode === "number" &&
		"code" in error &&
		typeof error.code === "string"
	);
}

async function readRequestBody(
	req: IncomingMessage,
	maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buffer.byteLength;
		if (totalBytes > maxBytes) {
			throw createRuntimeProxyHttpError(
				"Runtime rotation proxy request body is too large.",
				HTTP_STATUS.PAYLOAD_TOO_LARGE,
				"runtime_rotation_proxy_payload_too_large",
			);
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}

/** Inspect the decoded entity before any credential or policy decision. */
async function decodeRequestBody(body: Buffer, encoding: string | null, maxBytes: number): Promise<Buffer> {
	const coding = encoding?.trim().toLowerCase() ?? "identity";
	if (!coding || coding === "identity") return body;
	// Older supported Node releases lack Zstandard. Reject explicitly there;
	// forwarding opaque bytes would bypass the model/credential boundary.
	const zstd = (zlib as typeof zlib & { zstdDecompress?: typeof zlib.gunzip }).zstdDecompress;
	const decode: ((input: Buffer, options: { maxOutputLength: number }, callback: (error: Error | null, output: Buffer) => void) => void) | undefined = coding === "gzip" ? zlib.gunzip
		: coding === "deflate" ? zlib.inflate
		: coding === "br" ? zlib.brotliDecompress
		: coding === "zstd" ? zstd : undefined;
	if (!decode) throw createRuntimeProxyHttpError(
		"Unsupported request content encoding. Zstandard requires a Node runtime with Zstandard support.",
		415, "unsupported_content_encoding",
	);
	return new Promise((resolve, reject) => {
		decode(body, { maxOutputLength: maxBytes }, (error, decoded) => {
			if (error) {
				const tooLarge = "code" in error && error.code === "ERR_BUFFER_TOO_LARGE";
				reject(createRuntimeProxyHttpError(
					tooLarge ? "Decoded request body is too large." : "Invalid compressed request body.",
					tooLarge ? 413 : 400,
					tooLarge ? "runtime_rotation_proxy_payload_too_large" : "invalid_request_body",
				));
			} else resolve(decoded);
		});
	});
}

function parseRequestBody(body: Buffer): RequestBody | null {
	if (body.length === 0) return null;
	try {
		const parsed = JSON.parse(body.toString("utf8")) as unknown;
		return isRecord(parsed) ? (parsed as RequestBody) : null;
	} catch {
		return null;
	}
}

function readStringRecordValue(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function readStringSearchParam(searchParams: URLSearchParams, key: string): string | null {
	const value = searchParams.get(key);
	return value && value.trim().length > 0 ? value.trim() : null;
}

function isThreadGoalFallbackStatus(status: number): boolean {
	return status === HTTP_STATUS.FORBIDDEN;
}

function setThreadGoalFallback(
	fallbacks: Map<string, string | null>,
	key: string,
	goal: string | null,
): void {
	if (fallbacks.has(key)) {
		fallbacks.delete(key);
	}
	fallbacks.set(key, goal);
	while (fallbacks.size > MAX_THREAD_GOAL_FALLBACKS) {
		const oldestKey = fallbacks.keys().next().value;
		if (typeof oldestKey !== "string") break;
		fallbacks.delete(oldestKey);
	}
}

function getThreadGoalFallback(
	fallbacks: Map<string, string | null>,
	key: string,
): string | null {
	if (!fallbacks.has(key)) return null;
	const goal = fallbacks.get(key) ?? null;
	fallbacks.delete(key);
	fallbacks.set(key, goal);
	return goal;
}

/**
 * Session identity that is stable for the life of a conversation.
 *
 * Every source here keeps the same value across turns, so state keyed on it
 * accumulates. `resolveSessionKey` adds `previous_response_id` on top for
 * callers that only need "requests that belong together right now".
 */
function resolveStableSessionKey(
	headers: Headers,
	parsedBody: RequestBody | null,
): string | null {
	const headerKey =
		headers.get(OPENAI_HEADERS.SESSION_ID) ??
		headers.get(OPENAI_HEADERS.CONVERSATION_ID) ??
		null;
	if (headerKey && headerKey.trim().length > 0) return headerKey.trim();
	if (!parsedBody) return null;
	if (typeof parsedBody.prompt_cache_key === "string") {
		const key = parsedBody.prompt_cache_key.trim();
		if (key.length > 0) return key;
	}
	const metadata = parsedBody.metadata;
	if (isRecord(metadata)) {
		return (
			readStringRecordValue(metadata, "session_id") ??
			readStringRecordValue(metadata, "conversation_id") ??
			readStringRecordValue(metadata, "thread_id")
		);
	}
	return null;
}

/**
 * Session identity for affinity/pinning: the stable sources above, plus
 * `previous_response_id` as a last resort. Precedence is unchanged from
 * before `resolveStableSessionKey` was split out — `previous_response_id`
 * still outranks the `metadata` fallbacks — so which account a request pins
 * to does not shift.
 */
function resolveSessionKey(headers: Headers, parsedBody: RequestBody | null): string | null {
	const headerKey =
		headers.get(OPENAI_HEADERS.SESSION_ID) ??
		headers.get(OPENAI_HEADERS.CONVERSATION_ID) ??
		null;
	if (headerKey && headerKey.trim().length > 0) return headerKey.trim();
	if (!parsedBody) return null;
	if (typeof parsedBody.prompt_cache_key === "string") {
		const key = parsedBody.prompt_cache_key.trim();
		if (key.length > 0) return key;
	}
	if (typeof parsedBody.previous_response_id === "string") {
		const key = parsedBody.previous_response_id.trim();
		if (key.length > 0) return key;
	}
	const metadata = parsedBody.metadata;
	if (isRecord(metadata)) {
		return (
			readStringRecordValue(metadata, "session_id") ??
			readStringRecordValue(metadata, "conversation_id") ??
			readStringRecordValue(metadata, "thread_id")
		);
	}
	return null;
}

function buildResponsesRequestContext(
	req: IncomingMessage,
	body: Buffer,
): RequestContext {
	const headers = headersFromIncoming(req);
	const parsedBody = parseRequestBody(body);
	const model =
		typeof parsedBody?.model === "string" && parsedBody.model.trim().length > 0
			? parsedBody.model.trim()
			: null;
	return {
		body,
		headers,
		method: "POST",
		upstreamPath: URL_PATHS.CODEX_RESPONSES,
		model,
		// A model-less request buckets under the model a codex request runs on.
		// With every codex model retired that is `gpt-5.6-sol`, whose family is
		// gpt-5.2, the same family as DEFAULT_MODEL.
		family: getModelFamily(model ?? CURRENT_CODEX_MODEL),
		stream: parsedBody?.stream === true,
		sessionKey: resolveSessionKey(headers, parsedBody),
		stableSessionKey: resolveStableSessionKey(headers, parsedBody),
	};
}

const CONFIRMED_QUOTA_EXHAUSTION_PREFIX = "__confirmed-quota-exhaustion:";

function confirmedQuotaExhaustionKey(family: ModelFamily, model: string): string {
	return `${CONFIRMED_QUOTA_EXHAUSTION_PREFIX}${getQuotaKey(family, model)}`;
}

/** Rewrite one ordinary Luna request to the separately metered Reserve model. */
function switchRequestToLunaReserve(context: RequestContext): boolean {
	if (context.model !== "gpt-6-luna" && context.model !== "gpt-5.6-luna") return false;
	const body = parseRequestBody(context.body);
	if (!body) return false;
	body.model = LUNA_RESERVE_MODEL;
	// Reserve availability is independent from paid Fast service-tier access.
	// Let the backend choose its supported tier instead of carrying a Luna-only
	// preference into the fallback request.
	delete body.service_tier;
	context.body = Buffer.from(JSON.stringify(body));
	context.model = LUNA_RESERVE_MODEL;
	context.family = getModelFamily(LUNA_RESERVE_MODEL);
	return true;
}

/** True only for 429s that identify subscription usage/quota exhaustion. */
function isSubscriptionQuota429(status: number, bodyText: string): boolean {
	if (status !== HTTP_STATUS.TOO_MANY_REQUESTS) return false;
	const code = extractErrorCodeFromBody(bodyText)?.toLowerCase() ?? "";
	if (code.includes("usage_limit") || code.includes("quota")) return true;
	if (code) return false;
	return /\busage[ _-]+limit[ _-]+(?:reached|exceeded|exhausted)\b|\bquota[ _-]+(?:reached|exceeded|exhausted)\b/i.test(bodyText);
}

function buildImageRequestContext(
	req: IncomingMessage,
	body: Buffer,
	pathname: string,
): RequestContext {
	return {
		...buildResponsesRequestContext(req, body),
		upstreamPath: `/codex${pathname.replace(/^\/v1/, "")}`,
		family: "codex",
	};
}

function buildTranscribeRequestContext(
	req: IncomingMessage,
	body: Buffer,
): RequestContext {
	return {
		body,
		headers: headersFromIncoming(req),
		method: "POST",
		upstreamPath: URL_PATHS.TRANSCRIBE,
		model: null,
		family: "codex",
		stream: false,
		sessionKey: null,
		stableSessionKey: null,
	};
}

function buildSearchRequestContext(
	req: IncomingMessage,
	body: Buffer,
): RequestContext {
	const headers = headersFromIncoming(req);
	const parsedBody = parseRequestBody(body);
	return {
		body,
		headers,
		method: "POST",
		upstreamPath: SEARCH_UPSTREAM_PATH,
		model: null,
		family: "codex",
		stream: false,
		sessionKey: resolveSessionKey(headers, parsedBody),
		stableSessionKey: resolveStableSessionKey(headers, parsedBody),
	};
}

/**
 * Codex voice call creation (#750). The body is translated from the API
 * multipart shape Codex uses against a loopback base URL into the ChatGPT
 * backend shape; see lib/runtime/realtime-calls.ts.
 */
function buildRealtimeCallRequestContext(
	req: IncomingMessage,
	body: Buffer,
	pathname: string,
): RequestContext {
	const headers = headersFromIncoming(req);
	const incomingUrl = new URL(req.url ?? "/", "http://127.0.0.1");
	let translated: ReturnType<typeof translateRealtimeCallRequest>;
	try {
		translated = translateRealtimeCallRequest(pathname, incomingUrl.search, headers.get("content-type"), body);
	} catch (error) {
		if (error instanceof RealtimeCallRequestError) {
			throw createRuntimeProxyHttpError(error.message, 400, "invalid_realtime_call");
		}
		throw error;
	}
	if (translated.contentType) headers.set("content-type", translated.contentType);
	headers.delete("content-length");
	return {
		body: translated.body,
		headers,
		method: "POST",
		upstreamPath: REALTIME_CALL_UPSTREAM_PATH,
		upstreamSearch: translated.search,
		model: null,
		family: "codex",
		stream: false,
		sessionKey: resolveSessionKey(headers, null),
		stableSessionKey: resolveStableSessionKey(headers, null),
	};
}

function buildModelsRequestContext(req: IncomingMessage): RequestContext {
	return {
		body: Buffer.alloc(0),
		headers: headersFromIncoming(req),
		method: "GET",
		upstreamPath: URL_PATHS.MODELS,
		model: null,
		family: "codex",
		stream: false,
		sessionKey: null,
		stableSessionKey: null,
	};
}

function buildThreadGoalRequestContext(
	req: IncomingMessage,
	body: Buffer,
	pathname: string,
): RequestContext {
	const headers = headersFromIncoming(req);
	const parsedBody = parseRequestBody(body);
	const searchParams = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
	const queryThreadKey =
		readStringSearchParam(searchParams, "thread_id") ??
		readStringSearchParam(searchParams, "threadId");
	const bodyThreadKey = parsedBody
		? (readStringRecordValue(parsedBody, "thread_id") ??
			readStringRecordValue(parsedBody, "threadId"))
		: null;
	const sessionKey = bodyThreadKey ?? queryThreadKey ?? resolveSessionKey(headers, parsedBody);
	return {
		body,
		headers,
		method: req.method === "GET" ? "GET" : "POST",
		upstreamPath: normalizeThreadGoalUpstreamPath(pathname),
		model: null,
		family: "codex",
		stream: false,
		sessionKey,
		stableSessionKey:
			bodyThreadKey ?? queryThreadKey ?? resolveStableSessionKey(headers, parsedBody),
	};
}

function buildUpstreamUrl(
	req: IncomingMessage,
	upstreamBaseUrl: string,
	upstreamPath: string,
	upstreamSearch?: string,
): string {
	const incomingUrl = new URL(req.url ?? "/", "http://127.0.0.1");
	const upstream = new URL(upstreamBaseUrl);
	const basePath = upstream.pathname.replace(/\/+$/, "");
	upstream.pathname = `${basePath}${upstreamPath}`;
	upstream.search = upstreamSearch ?? incomingUrl.search;
	return upstream.toString();
}

function resolveAccountId(account: ManagedAccount, accessToken: string): string | null {
	const stored = account.accountId?.trim();
	if (stored) return stored;
	return extractAccountId(accessToken)?.trim() || null;
}

function writeJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(`${JSON.stringify(payload)}\n`);
}

function writeMethodOrPathError(res: ServerResponse): void {
	writeJson(res, 404, {
		error: {
			message:
				"Runtime rotation proxy only accepts Decisions API, Responses API, images, transcription, web search, voice calls, model discovery, and Codex thread goal requests.",
			code: "runtime_rotation_proxy_not_found",
		},
	});
}

function writeUnauthorized(res: ServerResponse): void {
	writeJson(res, HTTP_STATUS.UNAUTHORIZED, {
		error: {
			message: "Runtime rotation proxy rejected an unauthenticated local request.",
			code: "runtime_rotation_proxy_unauthorized",
		},
	});
}

function writePoolExhausted(params: {
	res: ServerResponse;
	accountManager: AccountManager;
	family: ModelFamily;
	model: string | null;
	reason: ExhaustionReason;
	accountSkipReasons?: Record<string, string>;
	retryAfterMs?: number;
	ineligibleAccountIndexes?: ReadonlySet<number>;
}): void {
	const { res, accountManager, family, model, reason } = params;
	const computedWaitMs = accountManager.getMinWaitTimeForFamily(family, model, params.ineligibleAccountIndexes);
	const tokenBucketWaitMs = accountManager.getTokenBucketWaitTimeForFamily(family, model, params.ineligibleAccountIndexes);
	const waitMs = params.retryAfterMs ??
		(computedWaitMs > 0 && tokenBucketWaitMs > 0
			? Math.min(computedWaitMs, tokenBucketWaitMs)
			: tokenBucketWaitMs > 0
				? tokenBucketWaitMs
				: computedWaitMs);
	const accountCount = accountManager.getAccountCount();
	const accountSkipReasons = params.accountSkipReasons ?? {};
	recordRuntimePoolExhaustion({
		reason,
		retryAfterMs: waitMs,
		accountSkipReasons,
	});
	const hint =
		reason === "no-account" && accountCount > 0
			? "Accounts exist but all failed runtime availability checks. Run `codex-multi-auth report --json` to inspect runtime skip reasons, or `codex-multi-auth rotation reset-runtime` to reload the runtime proxy."
			: "Run `codex-multi-auth rotation status` to inspect account state.";
	if (waitMs > 0) {
		res.setHeader("retry-after", String(Math.max(1, Math.ceil(waitMs / 1000))));
	}
	writeJson(res, normalizeExhaustionStatus(reason), {
		error: {
			message:
				"All managed Codex accounts are temporarily unavailable for this runtime request.",
			code: "codex_runtime_rotation_pool_exhausted",
			reason,
			retry_after_ms: waitMs,
			account_skip_reasons: accountSkipReasons,
			hint,
		},
	});
}

/**
 * Coerce a forced-account pin from an option (number) or the launcher's env
 * string into a normalized 0-based index, or null when absent/invalid. Invalid
 * or negative values collapse to null so an out-of-range env value can never
 * throw at proxy startup; chooseAccount reports the deterministic
 * pinned-account failure per-request instead. Exported for unit tests.
 *
 * @internal
 */
export function normalizeForcedAccountIndex(
	value: number | string | null | undefined,
): number | null {
	if (value === null || value === undefined) {
		return null;
	}
	const parsed =
		typeof value === "number" ? value : Number.parseInt(value.trim(), 10);
	if (!Number.isInteger(parsed) || parsed < 0) {
		return null;
	}
	return parsed;
}

export async function startRuntimeRotationProxy(
	options: RuntimeRotationProxyOptions,
): Promise<RuntimeRotationProxyServer> {
	const pluginConfig = loadPluginConfig();
	const readNativeAccountStorage = options.readNativeAccountStorage || !options.accountManager ? createNativeAccountStorageReader(options.readNativeAccountStorage) : undefined;
	// Adopt the complete credential pair before legacy startup hydration can
	// copy just the access token and leave an unrelated refresh token behind.
	if (!options.accountManager) await readNativeAccountStorage?.();
	const activeAccountManager = options.accountManager ?? (await AccountManager.loadFromDisk());
	// accounts-01/08: apply the configured routing-mutex mode so the proxy's
	// async select->commit path (persistRuntimeActiveAccount) can serialize cursor
	// mutations when routingMutex="enabled". Legacy mode keeps the inline fast path.
	const routingMutexMode = getRoutingMutexMode(pluginConfig);
	activeAccountManager.setRoutingMutexMode(routingMutexMode);
	const schedulingStrategy = getSchedulingStrategy(pluginConfig);
	const fetchImpl = options.fetchImpl ?? fetchWithProxy;
	const host = options.host ?? DEFAULT_HOST;
	// Defense in depth (runtime-proxy-01): the proxy presents managed OAuth tokens
	// and must never be reachable off-box. It is loopback-only with NO opt-out —
	// binding a non-loopback host would expose every managed account to the
	// network, so it is refused unconditionally.
	if (!isLoopbackHost(host)) {
		throw new CodexValidationError(
			`Runtime rotation proxy refuses to bind non-loopback host "${host}". ` +
				"It forwards managed OAuth tokens and is loopback-only.",
			{ field: "host", expected: "a loopback host", context: { host } },
		);
	}
	// Normalize the validated host into its two representations exactly once so the
	// listen() bind and the emitted baseUrl can never disagree under concurrent
	// rotation: bindHost is the raw literal Node's listen() expects ("[::1]"->"::1"),
	// urlHost is the bracketed form a URL authority requires ("::1"->"[::1]").
	const bindHost = toBindHost(host);
	const urlHost = toUrlHost(host);
	const port = options.port ?? 0;
	// Library-boundary trust enforcement: the wrapper validates the env override,
	// but options.upstreamBaseUrl reaches here from any caller — and Bearer
	// tokens are forwarded to whatever host it names. https always passes; http
	// is allowed only for the documented numeric-loopback dev path.
	if (options.upstreamBaseUrl !== undefined) {
		assertAllowedUpstreamBaseUrl(options.upstreamBaseUrl);
	}
	if (options.realtimeSidebandUpstreamBaseUrl !== undefined) {
		assertAllowedUpstreamBaseUrl(options.realtimeSidebandUpstreamBaseUrl);
	}
	const upstreamBaseUrl = options.upstreamBaseUrl ?? CODEX_BASE_URL;
	const clientApiKey =
		typeof options.clientApiKey === "string" &&
		options.clientApiKey.trim().length > 0
			? options.clientApiKey.trim()
			: null;
	if (!clientApiKey) {
		throw new CodexValidationError(
			"Runtime rotation proxy requires a clientApiKey.",
			{ field: "clientApiKey", expected: "a non-empty string" },
		);
	}
	const now = options.now ?? Date.now;
	// Ephemeral per-invocation pin (issue #623). Prefer an explicit option (used by
	// tests and the in-process inline proxy); otherwise fall back to the numeric env
	// the launcher publishes, which is how the value reaches a detached app-helper
	// process. `??` means both `undefined` and an explicit `null` option defer to the
	// env, so "no option" and "no pin" behave identically. Invalid/negative values
	// are ignored (treated as "no forced pin") rather than throwing — the launcher
	// already validated the selector, and an out-of-range index is surfaced
	// per-request as a deterministic pinned-account failure by chooseAccount rather
	// than crashing proxy startup.
	const forcedAccountIndex = normalizeForcedAccountIndex(
		options.forcedAccountIndex ??
			process.env.CODEX_MULTI_AUTH_FORCE_ACCOUNT_INDEX,
	);
	const tokenRefreshSkewMs = getTokenRefreshSkewMs(pluginConfig);
	const networkErrorCooldownMs = getNetworkErrorCooldownMs(pluginConfig);
	const serverErrorCooldownMs = getServerErrorCooldownMs(pluginConfig);
	// Normalize the explicit option as well as the env var: a caller passing a
	// negative or multi-hour value would otherwise bypass the documented cap.
	// `0` stays 0, since it is the documented kill switch.
	const modelCapacityRetryMs =
		options.modelCapacityRetryMs === 0
			? 0
			: options.modelCapacityRetryMs === undefined
				? resolveModelCapacityRetryMs()
				: normalizeModelCapacityRetryMs(options.modelCapacityRetryMs);
	const tokenInvalidationCooldownMs = getTokenInvalidationCooldownMs(pluginConfig);
	const minRotationIntervalMs = getMinRotationIntervalMs(pluginConfig);
	const pidOffsetEnabled = getPidOffsetEnabled(pluginConfig);
	const fetchTimeoutMs = options.fetchTimeoutMs ?? getFetchTimeoutMs(pluginConfig);
	const streamStallTimeoutMs =
		options.streamStallTimeoutMs ?? getStreamStallTimeoutMs(pluginConfig);
	const configuredMaxRetries = getRetryAllAccountsMaxRetries(pluginConfig);
	const maxRuntimeAccountAttempts =
		configuredMaxRetries > 0
			? configuredMaxRetries + 1
			: DEFAULT_MAX_RUNTIME_ACCOUNT_ATTEMPTS;
	const maxRequestBodyBytes =
		options.maxRequestBodyBytes ?? getRuntimeProxyMaxRequestBodyMiB(pluginConfig) * 1024 * 1024;
	const quotaRemainingPercentThreshold =
		options.quotaRemainingPercentThreshold ?? DEFAULT_QUOTA_REMAINING_THRESHOLD;
	const preemptiveQuotaScheduler = new PreemptiveQuotaScheduler({
		enabled: getPreemptiveQuotaEnabled(pluginConfig),
		remainingPercentThresholdPrimary:
			options.quotaRemainingPercentThreshold ??
			(options.nativeOpenai ? 0 : getPreemptiveQuotaRemainingPercent5h(pluginConfig)),
		remainingPercentThresholdSecondary:
			options.quotaRemainingPercentThreshold ??
			(options.nativeOpenai ? 0 : getPreemptiveQuotaRemainingPercent7d(pluginConfig)),
		maxDeferralMs: getPreemptiveQuotaMaxDeferralMs(pluginConfig),
	});
	const contextBudgetGuard = new ContextBudgetGuard({
		enabled: getContextBudgetGuardEnabled(pluginConfig),
		softPercent: getContextBudgetGuardSoftPercent(pluginConfig),
		hardPercent: getContextBudgetGuardHardPercent(pluginConfig),
		modelWindowOverrides: getContextBudgetGuardModelWindowOverrides(pluginConfig),
	});
	const sessionAffinityStore = getSessionAffinity(pluginConfig)
		? new SessionAffinityStore({
				ttlMs: getSessionAffinityTtlMs(pluginConfig),
				maxEntries: getSessionAffinityMaxEntries(pluginConfig),
			})
		: null;
	// Initialize from disk so the proxy starts in sync with whatever generation
	// the storage file already shows. Subsequent disk bumps (from CLI commands)
	// are detected per-request via `maybeInvalidateAffinityFromDisk`.
	const lastObservedAffinityGeneration =
		readStorageMetaFromDisk().affinityGeneration;
	const state = createRotationProxyState({
		nativeOpenai: options.nativeOpenai === true,
		readNativeAccountStorage,
		readApiRoutes: options.readApiRoutes ?? loadApiRoutes,
		readSubscriptionQuota: options.readSubscriptionQuota ?? (options.accountManager ? undefined : loadQuotaCache),
		catalogAccount: options.catalogAccount,
		activeAccountManager,
		routingMutexMode,
		schedulingStrategy,
		fetchImpl,
		upstreamFetchImpl: fetchImpl,
		upstreamBaseUrl,
		clientApiKey,
		now,
		tokenRefreshSkewMs,
		networkErrorCooldownMs,
		serverErrorCooldownMs,
		modelCapacityRetryMs,
		apiAdmissionWaitMs: options.apiAdmissionWaitMs,
		tokenInvalidationCooldownMs,
		minRotationIntervalMs,
		pidOffsetEnabled,
		fetchTimeoutMs,
		streamStallTimeoutMs,
		maxRuntimeAccountAttempts,
		maxRequestBodyBytes,
		quotaRemainingPercentThreshold,
		preemptiveQuotaScheduler,
		contextBudgetGuard,
		sessionAffinityStore,
		lastObservedAffinityGeneration,
		forcedAccountIndex,
	});

	const realtimeSidebandRelay = createRealtimeSidebandRelay({
		registry: state.realtimeCalls,
		upstreamBaseUrl: options.realtimeSidebandUpstreamBaseUrl,
		maxPayloadBytes: state.maxRequestBodyBytes,
		onError: (message) => {
			state.status.lastError = message;
		},
	});
	const websocketGateway = new ResponsesWebSocketGateway(fetchImpl, {
		maxPayloadBytes: state.maxRequestBodyBytes,
		upgrade: (req, socket, head) => realtimeSidebandRelay.handleUpgrade(req, socket, head),
	});
	state.fetchImpl = websocketGateway.fetch;
	const server = createServer((req, res) => {
		websocketGateway.handle(req, () => handleRequest(state, req, res));
	});
	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
		});
	});
	const onPostStartupServerError = (error: Error): void => {
		state.status.lastError = error.message;
	};

	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error): void => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = (): void => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, bindHost);
	});
	server.on("error", onPostStartupServerError);

	const address = server.address();
	const resolvedPort =
		typeof address === "object" && address ? address.port : port;

	// Every mode authenticates upgrades and relays realtime voice sidebands;
	// only native OpenAI binds serve Responses over WebSocket.
	websocketGateway.attach(server, `http://${urlHost}:${resolvedPort}`, { responses: state.nativeOpenai === true });
	// Embedded managers own their own lifecycle; ordinary CLI/app routers check opted-in accounts periodically.
	const automaticChecks = options.accountManager ? undefined : startAutomaticAccountChecks(createAutomaticSubscriptionCheck());
	const automaticApiChecks = options.accountManager || options.readApiRoutes ? undefined : startAutomaticApiChecks(createAutomaticApiCheck(fetchImpl));
	return {
		host: bindHost,
		port: resolvedPort,
		baseUrl: `http://${urlHost}:${resolvedPort}`,
		close: async () => {
			await Promise.all([automaticChecks?.stop(), automaticApiChecks?.stop()]);
			websocketGateway.close();
			realtimeSidebandRelay.close();
			state.realtimeCalls.clear();
			await closeServer(server, sockets);
            state.subscriptionQuotaRejections?.clear();
			await flushRuntimeInferenceActivity();
			await state.activeAccountManager.flushPendingSave();
		},
		// Live client connections, which the app helper reads as evidence that a
		// detached consumer is still attached: a helper whose launcher is gone
		// and whose socket set is empty has nobody left to serve.
		getOpenConnectionCount: () => sockets.size,
		getStatus: () => ({
			...state.status,
			schedulingStrategy: state.schedulingStrategy,
 websocketConnections: websocketGateway.stats.connections,
 websocketUpstreamRequests: websocketGateway.stats.upstreamRequests,
 websocketActiveConnections: websocketGateway.stats.activeConnections,
 websocketCapacityReclaims: websocketGateway.stats.capacityReclaims,
 lastWebsocketUpgradeRejection: websocketGateway.stats.lastUpgradeRejection,
 lastWebsocketDisconnect: websocketGateway.stats.lastDisconnect,
			// Redact any email/token material that leaked into a raw upstream or
			// refresh error string before exposing it to status/report consumers
			// (errors-logging-08). maskString is a no-op for clean diagnostic text.
			lastError: state.status.lastError === null ? null : maskString(state.status.lastError),
		}),
	};
}

async function handleRequest(
	state: RotationProxyState,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	// Per-request trace id (errors-logging-03): distinct from sessionKey, which
	// is shared across a thread's requests. Bound to this request's async context
	// so every proxyLog line and usage row can be correlated to one request.
	const traceId = randomUUID();
	return runWithCorrelationId(traceId, () => handleRequestInner(state, req, res, traceId));
}

async function handleRequestInner(
	state: RotationProxyState,
	req: IncomingMessage,
	res: ServerResponse,
	traceId: string,
): Promise<void> {
	let usageRecorder: ReturnType<typeof createRuntimeUsageRecorder> | null = null;
	let accountManager = state.activeAccountManager;
	try {
		const incomingUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		// Authenticate before discriminating path/method so an unauthenticated
		// caller cannot enumerate which endpoints exist: an unknown caller always
		// gets 401, never a 404 that would confirm a path is invalid (vs. just
		// unauthorized). Authorized callers still fall through to the 404 below
		// when they hit an unsupported path/method.
		const incomingHeaders = headersFromIncoming(req);
		const bearer = incomingHeaders.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
		const apiKeyClient = isAuthorizedClient(incomingHeaders, state.clientApiKey);
		const isLiveManagedToken = (access: string | undefined, expires: number | undefined, enabled: boolean | undefined, invalidatedAt: number | undefined): boolean =>
			!!bearer && enabled !== false && !invalidatedAt && !!access && (expires ?? 0) > state.now() && safeEqual(bearer, access);
		const managedOAuthFor = (manager: AccountManager): boolean => state.nativeOpenai === true && manager.getAccountsSnapshot().some(account =>
			isLiveManagedToken(account.access, account.expires, account.enabled, account.authInvalidatedAt));
		let managedStorageVerified = true;
		// A missing or unreadable store (not a transient lock) must not become an
		// empty pool: that would discard the live manager's learned state and hide
		// the cause behind catalog/403 errors.
		let nativeStorageMissing = false;
		let nativeStorageUnavailable = false;
        let nativeOAuthResult: boolean | undefined;
		const nativeOAuth = async (): Promise<boolean> =>
			(nativeOAuthResult ??= !!(state.nativeOpenai && bearer && await isNativeClientToken(bearer, state.now())));
		// Provider-bound routers are long-lived too: login/refresh in another
		// process replaces credentials without changing the client API key. Sync
		// before selection so an obsolete auth-invalid marker cannot veto re-login.
		// Provider mode must authenticate its local key before reading the store;
		// accepting managed OAuth bearers remains exclusive to native mode.
		if (state.readNativeAccountStorage && (state.nativeOpenai || apiKeyClient)) {
			// Screen the caller before account storage can reshape the manager: a
			// request with no credential never reads disk, and a bearer that matches
			// nothing we hold (in memory or on disk) is refused before any credential
			// sync or manager swap.
			if (!apiKeyClient && !bearer) {
				writeUnauthorized(res);
				return;
			}
			const readStorage = state.readNativeAccountStorage;
			await withRuntimeCredentialLock(state.activeAccountManager, async () => {
			const snapshot = await readStorage();
            const disk = snapshot.storage ?? {version: 3 as const, accounts: [], activeIndex: 0, activeIndexByFamily: {}};
            managedStorageVerified = snapshot.verified && snapshot.storage !== null;
            // A concurrent request may have replaced the manager while this read waited.
            accountManager = state.activeAccountManager;
			const presentsKnownCredential = apiKeyClient || (snapshot.storage !== null && managedOAuthFor(accountManager)) ||
				!!disk?.accounts.some(a => isLiveManagedToken(a.accessToken, a.expiresAt, a.enabled, a.authInvalidatedAt)) ||
				await nativeOAuth();
			if (!presentsKnownCredential) {
				writeUnauthorized(res);
				return;
			}
			nativeStorageUnavailable = snapshot.transientFailure === true && snapshot.routingAvailable === false;
            nativeStorageMissing = snapshot.storage === null && !snapshot.transientFailure;
            if (snapshot.verified && snapshot.storage !== null) {
			const accountCount = accountManager.getAccountCount();
			let sameInventory = accountCount === disk.accounts.length;
			for (let index = 0; sameInventory && index < accountCount; index += 1) {
				sameInventory = isSameNativeAccount(accountManager.getAccountByIndex(index) ?? {}, disk.accounts[index]);
			}
			if (!sameInventory) {
				const accounts = accountManager.getAccountsSnapshot();
				const previousManager = accountManager;
				accountManager = new AccountManager(undefined, disk);
				accountManager.setRoutingMutexMode(state.routingMutexMode);
				redirectRuntimeRefreshCommits(previousManager, accountManager);
                // Preserve independently learned limits by identity, never by the old index.
                // A record id survives an email change; the account identity survives a
                // re-login that re-derives an unstored record id. Rows with neither an
                // accountId nor an email share no identity and match only by refresh token.
                const rebuilt = accountManager.getAccountsSnapshot();
                const claimed = new Set<number>();
                const identityOf = (a: { accountId?: string; email?: string; refreshToken?: string }) => {
                    const id = a.accountId?.trim(), email = sanitizeEmail(a.email);
                    return id || email ? JSON.stringify([id ?? null, email ?? null]) : a.refreshToken?.trim() ? `refresh:${a.refreshToken.trim()}` : null;
                };
                const carryTarget = (previous: (typeof accounts)[number]) => {
                    const unclaimed = rebuilt.filter(a => !claimed.has(a.index));
                    const identity = identityOf(previous);
                    const found = unclaimed.find(a => a.recordId && a.recordId === previous.recordId)
                        ?? (identity === null ? undefined : unclaimed.find(a => identityOf(a) === identity));
                    if (found) claimed.add(found.index);
                    return found;
                };
                for (const previous of accounts) {
                    const current = carryTarget(previous);
                    const live = current && accountManager.getAccountByIndex(current.index);
                    if (!live) continue;
                    carryRuntimeQuotaState(previous, live, state.now(), (oldAccount, newAccount) => oldAccount.access === newAccount.access);
                }
                // Reorders change index-based pins/affinity, so they deliberately reload too.
                const generation = disk.affinityGeneration ?? 0;
                if (generation <= state.lastObservedAffinityGeneration) state.sessionAffinityStore?.clearAll();
                state.activeAccountManager = accountManager;
				state.knownAccountManagers.add(accountManager);
				state.modelCatalog = undefined;
                state.modelCatalogs?.clear();
			} else if (syncNativeAccountCredentials(accountManager, disk)) {
				state.modelCatalog = undefined;
                state.modelCatalogs?.clear();
			}
            }
			});
			if (res.writableEnded) return;
		}
		// Decide against the synced manager, so a credential revoked or disabled on
		// disk is refused even though it passed the screen above.
		if (!apiKeyClient && !(managedStorageVerified && managedOAuthFor(accountManager)) && !(await nativeOAuth())) {
			writeUnauthorized(res);
			return;
		}

		// The native client treats 426 as a signal to retry over HTTP/SSE.
		// Authenticate first; never forward an unsupported WebSocket handshake.
		if (
			req.method === "GET" && isResponsesPath(incomingUrl.pathname) &&
			incomingHeaders.get("upgrade")?.toLowerCase() === "websocket"
		) {
			res.setHeader("connection", "close");
			writeJson(res, 426, {
				error: {
					message: "Use HTTP streaming for Responses API requests.",
					code: "runtime_rotation_proxy_http_required",
				},
			});
			return;
		}

		const isDecisionsRequest = req.method === "POST" && ["/decisions", "/v1/decisions"].includes(incomingUrl.pathname);
		const isResponsesRequest =
			req.method === "POST" && isResponsesPath(incomingUrl.pathname);
		const isModelsRequest =
			req.method === "GET" && isModelsPath(incomingUrl.pathname);
		const isImageRequest =
			req.method === "POST" && ALLOWED_IMAGE_PATHS.has(incomingUrl.pathname);
		const isTranscribeRequest =
			req.method === "POST" && ALLOWED_TRANSCRIBE_PATHS.has(incomingUrl.pathname);
		const isThreadGoalRequest =
			(req.method === "GET" || req.method === "POST") &&
			isThreadGoalPath(incomingUrl.pathname);
		const isSearchRequest =
			req.method === "POST" && ALLOWED_SEARCH_PATHS.has(incomingUrl.pathname);
		const isRealtimeCallRequest =
			req.method === "POST" && isRealtimeCallPath(incomingUrl.pathname);
		if (
			!isDecisionsRequest && !isResponsesRequest && !isModelsRequest && !isSearchRequest && !isRealtimeCallRequest &&
			!isThreadGoalRequest && !isImageRequest && !isTranscribeRequest
		) {
			writeMethodOrPathError(res);
			return;
		}

		state.status.totalRequests += 1;
		let requestBody =
			isDecisionsRequest || isResponsesRequest || isImageRequest || isTranscribeRequest || isSearchRequest || isRealtimeCallRequest ||
			(isThreadGoalRequest && req.method === "POST")
				? await readRequestBody(req, state.maxRequestBodyBytes)
				: Buffer.alloc(0);
		let parsedResponsesBody: ReturnType<typeof parseRequestBody> = null;
		if (isResponsesRequest || isDecisionsRequest) {
			requestBody = await decodeRequestBody(requestBody, incomingHeaders.get("content-encoding"), state.maxRequestBodyBytes);
			const parsed = parseRequestBody(requestBody);
			parsedResponsesBody = parsed;
			if (!parsed || typeof parsed.model !== "string" || !parsed.model.trim()) {
				throw createRuntimeProxyHttpError("Responses requests require a JSON object with a model.", 400, "invalid_request_body");
			}
   let route;
   try { route=parseModelRoute(parsed.model); } catch { throw createRuntimeProxyHttpError("Invalid model route.",400,"invalid_model_route"); }
   if(isResponsesRequest&&route.kind==="oauth"&&route.serviceTier){
    if(parsed.service_tier&&canonicalServiceTier(String(parsed.service_tier))!==canonicalServiceTier(route.serviceTier))throw createRuntimeProxyHttpError("Conflicting speed selection.",400,"conflicting_service_tier");
    parsed.model=route.upstreamModel;parsed.service_tier=route.serviceTier;
    requestBody=Buffer.from(JSON.stringify(parsed));
   }
		}
		const context = isModelsRequest
			? buildModelsRequestContext(req)
			: isThreadGoalRequest
				? buildThreadGoalRequestContext(req, requestBody, incomingUrl.pathname)
				: isImageRequest
					? buildImageRequestContext(req, requestBody, incomingUrl.pathname)
					: isTranscribeRequest
						? buildTranscribeRequestContext(req, requestBody)
						: isSearchRequest
							? buildSearchRequestContext(req, requestBody)
							: isRealtimeCallRequest
								? buildRealtimeCallRequestContext(req, requestBody, incomingUrl.pathname)
								: buildResponsesRequestContext(req, requestBody);
		if (isDecisionsRequest) {
			context.upstreamPath = "/decisions";
			if (!context.model || !/^(api|zdr)\//.test(context.model)) {writeJson(res,400,{error:{code:"explicit_decisions_api_route_required"}});return;}
		}
		if (isResponsesRequest || isDecisionsRequest) {
			context.headers.delete("content-encoding");
			context.headers.delete("content-length");
		}
		// Persistent turns get Codex's own idle window on the success stream. The
		// body parsed above still carries the client's reasoning: the OAuth
		// rewrite only touches model and service_tier.
		const requestedReasoning = isResponsesRequest ? parsedResponsesBody?.reasoning : undefined;
		const responseStreamStallTimeoutMs = resolveStreamStallTimeoutMs(
			state.streamStallTimeoutMs,
			isRecord(requestedReasoning) ? requestedReasoning.effort : undefined,
		);
		// Explicit API/ZDR/PSP routes never touch the OAuth pool, so they stay available.
		// Everything else would route through a manager the store no longer backs.
		// A 401 would tell the native client its login is bad when the store is what
		// is missing, so independently authenticated clients get a 503 (#702).
		if ((nativeStorageMissing || nativeStorageUnavailable) && !((isResponsesRequest || isDecisionsRequest) && context.model && /^(api|zdr|psp)\//.test(context.model))) {
			writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
				error: {
					message: nativeStorageUnavailable
						? "Account storage is temporarily unavailable. Retry when it is readable."
						: "Account storage is unavailable. Run codex-multi-auth login or check the account store.",
					code: "native_account_storage_unavailable",
				},
			});
			return;
		}
		const requestStartedAt = state.now();
		const usageOperation = isDecisionsRequest ? "decisions" : isModelsRequest
			? "models"
			: isThreadGoalRequest
				? "thread-goal"
				: isImageRequest
					? "images"
					: isTranscribeRequest
						? "transcribe"
						: isSearchRequest
							? "search"
							: isRealtimeCallRequest
								? "realtime"
								: "responses";
		let policyDecision: RuntimePolicyDecision | null = null;
		let runtimePolicyState: Awaited<ReturnType<typeof loadRuntimePolicyState>> | null = null;
		let projectKey: string | null = null;
		let policyError: string | null = null;
		try {
			runtimePolicyState = await loadRuntimePolicyState();
			projectKey = runtimePolicyState.project.projectKey;
			policyDecision = await evaluateRuntimePolicy({
				state: runtimePolicyState,
				accounts: accountManager.getAccountsSnapshot(),
				model: context.model,
				now: requestStartedAt,
				operation: usageOperation,
			});
			mutateRuntimeObservabilitySnapshot((snapshot) => {
				snapshot.policyBlockedIndexes = [
					...(policyDecision?.blockedAccountIndexes ?? new Set<number>()),
				];
				snapshot.policyBlockedReasons = Object.fromEntries(
					[...(policyDecision?.blockedAccountIndexes ?? new Set<number>())].map(
						(index) => [String(index), "policy-blocked"],
					),
				);
			});
		} catch (error) {
			policyError = error instanceof Error ? error.message : String(error);
			state.status.lastError = policyError;
		}
		/** Build a recorder for the model that actually serves this request. */
		const createUsageRecorderForModel = (model: string | null) => createRuntimeUsageRecorder({
			source: "runtime-proxy",
			operation: usageOperation,
			model,
			projectKey,
			requestId: traceId,
			startedAt: requestStartedAt,
		});
		/**
		 * Per-account preemptive-quota floor from `account min-remaining` policy,
		 * or undefined when the account inherits the pool-wide thresholds. Read
		 * through the per-request policy decision, so a raised floor applies to
		 * the next request without a proxy restart. A floor-only bench is
		 * recorded for at most QUOTA_FLOOR_RECHECK_MS and then re-checked here,
		 * so a lowered or cleared floor takes effect within that interval.
		 */
		const quotaFloorOverrideFor = (
			account: { index: number } | null | undefined,
		): QuotaThresholdOverride | undefined =>
			account && context.model !== LUNA_RESERVE_MODEL
				? policyDecision?.quotaFloorByAccount?.[account.index]
				: undefined;
		const getQuotaDeferral = (account: ManagedAccount, key: string, workspaceId?: string) =>
			state.preemptiveQuotaScheduler.getDeferral(
				key, state.now(), quotaFloorOverrideFor(account), buildOrdinaryQuotaKey(account, workspaceId),
			);
		const holdsOrdinaryQuotaFloor = (account: ManagedAccount, workspaceId: string, fresh?: QuotaCacheEntry) => {
			const key = buildOrdinaryQuotaKey(account, workspaceId);
			if (fresh) state.preemptiveQuotaScheduler.updateFromObservation(key, fresh);
			const floor = quotaFloorOverrideFor(account);
			return floor !== undefined && state.preemptiveQuotaScheduler.isHeldByAccountFloor(key, floor, state.now());
		};
		usageRecorder = createUsageRecorderForModel(context.model);
		if (policyError) {
			await usageRecorder.record({
				outcome: "failure",
				statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
				errorCode: "runtime_policy_unavailable",
			});
			writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
				error: {
					message: "Runtime policy could not be loaded for this local request.",
					code: "runtime_policy_unavailable",
				},
			});
			return;
		}
		if (policyDecision && !policyDecision.allowed) {
			await usageRecorder.record({
				outcome: "blocked",
				statusCode: policyDecision.statusCode,
				errorCode: policyDecision.errorCode,
			});
			writeJson(res, policyDecision.statusCode, {
				error: {
					message: "Runtime policy blocked this local request.",
					code: policyDecision.errorCode ?? "policy_blocked",
					reasons: policyDecision.reasons,
				},
			});
			return;
		}
		// Context budget guard: pause BEFORE spending an upstream round-trip on a
		// request that the tracked session is already over the hard threshold
		// for, rather than reacting to the eventual context_length_exceeded 400
		// (which this rotation-proxy path does not otherwise handle at all — see
		// lib/context-overflow.ts, wired only into the plugin-loader fetch path).
		// Runs independent of account selection: which account serves the
		// request has no bearing on how full its context already is. Hoisted
		// to function scope (not just this `if`) so the soft-threshold branch
		// below can attach its non-blocking header to the eventual forwarded
		// response.
		let budgetAdvisory: ReturnType<typeof state.contextBudgetGuard.getAdvisory> = {
			level: "ok",
		};
		if (isResponsesRequest) {
			budgetAdvisory = state.contextBudgetGuard.getAdvisory(
				context.stableSessionKey ?? "",
				requestStartedAt,
				context.model,
			);
			if (budgetAdvisory.level === "hard") {
				// One-shot: the pause returns before the request is forwarded, so
				// `update()` below never runs for it and the recorded usage cannot
				// fall on its own. Without dropping the snapshot the first crossing
				// would wedge the session permanently — including the `/compact`
				// turn this pause tells the user to run, which carries the same
				// session key.
				state.contextBudgetGuard.noteHardPauseEmitted(
					context.stableSessionKey ?? "",
				);
				await usageRecorder.record({
					outcome: "blocked",
					statusCode: HTTP_STATUS.OK,
					errorCode: "context_budget_guard_paused",
				});
				const pauseResponse = createContextBudgetPauseResponse(budgetAdvisory);
				res.writeHead(
					pauseResponse.status,
					Object.fromEntries(pauseResponse.headers.entries()),
				);
				res.end(await pauseResponse.text());
				return;
			}
		}

		// Explicit API aliases are handled before all OAuth selection. An absent
		// credential or catalog is a hard failure, never an ordinary-model fallback.
		if (context.model && /^(api|zdr|psp)\//.test(context.model)) {
			if (!isResponsesRequest && !isDecisionsRequest) {
				writeJson(res, 400, { error: { code: "api_route_requires_responses" } });
				return;
			}
			const body = parseRequestBody(requestBody);
			if (!body) {
				writeJson(res, 400, { error: { code: "invalid_request_body" } });
				return;
			}
			const apiRuntime=getApiModelRuntime(state);
			let apiResponse: Response | undefined;
			let apiResponseSucceeded = false;
			const controller = new AbortController();
			const abort = () => {
				if (!res.writableEnded) controller.abort();
			};
			res.on("close", abort);
			try {
				const apiRoutes = (await state.readApiRoutes?.()) ?? [];
				let attemptedCredentialIndex: number | undefined;
				const decisionsRuntime = state.decisionsRuntime ??= new DecisionsRuntime(state.upstreamFetchImpl, {cached: routes => apiRuntime.warmCatalogs(routes), discover: routes => apiRuntime.catalogs(routes, false, false, false, false, routes[0]?.kind, false)}, state.now);
                const request = isDecisionsRequest
                    ? (_alias: string, payload: Record<string, unknown>, routes: Awaited<ReturnType<typeof loadApiRoutes>>, signal: AbortSignal, onAttempt: (index: number) => void) => decisionsRuntime.request(payload, routes, signal, onAttempt)
                    : apiRuntime.request.bind(apiRuntime);
                const upstream = await request(
					context.model,
					body,
					apiRoutes,
					controller.signal,
					(credentialIndex) => {
						attemptedCredentialIndex = credentialIndex;
      const credential = apiRoutes[credentialIndex];
      if (credential) recordRuntimeInferenceRequest(`sha256:${modelScopeId(credential.kind, credential.id)}`, state.now());
						const label = `${context.model?.startsWith("psp/") ? "PSP" : context.model?.startsWith("zdr/") ? "ZDR" : "API"} credential ${credentialIndex + 1}`;
						state.status.upstreamRequests++;
						state.status.lastAccountIndex = null;
						state.status.lastAccountId = null;
						state.status.lastRequestedWorkspaceId = null;
						state.status.lastAccountLabel = label;
						state.status.lastAccountUpdatedAt = state.now();
						mutateRuntimeObservabilitySnapshot((snapshot) => {
							snapshot.lastAccountIndex = null;
							snapshot.lastAccountId = null;
							snapshot.lastRequestedWorkspaceId = null;
							snapshot.lastAccountEmail = null;
							snapshot.lastAccountLabel = label;
							snapshot.lastAccountUpdatedAt = state.now();
						});
					},
					async (auxUsage, auxStatusCode) => {
						await usageRecorder?.record({
							outcome: "success",
							statusCode: auxStatusCode,
							...auxUsage,
						});
					},
				);
				apiResponse = upstream;
				const scanner = createUsageStreamScanner({
					contentType: upstream.headers.get("content-type"),
					onEvent: event => responseOutcome.observe(event),
				});
				const responseOutcome = new ResponseOutcome(() => scanner.isSse());
				let streamErrored = false;
				const forwarded = await forwardStreamingResponse(
					upstream,
					res,
					state.status,
					() => { streamErrored = true; controller.abort(); },
					responseStreamStallTimeoutMs,
					scanner.push,
 state.catalogEtag ? {"x-models-etag":state.catalogEtag} : undefined,
					() => {scanner.result();return responseOutcome.finish();},
				);
				const clientDisconnected = !forwarded && !streamErrored && !res.writableEnded;
				const attemptedCredential = attemptedCredentialIndex === undefined ? undefined : apiRoutes[attemptedCredentialIndex];
				if (!isDecisionsRequest && !forwarded && !clientDisconnected && attemptedCredential) apiRuntime.recordStreamFailure(attemptedCredential, context.model, body, responseOutcome.rejection);
				apiResponseSucceeded = forwarded && upstream.ok;
				if (apiRuntime.lastPersistenceError) state.status.lastError = apiRuntime.lastPersistenceError;
				await usageRecorder.record({
					outcome: forwarded && upstream.ok ? "success" : clientDisconnected ? "cancelled" : "failure",
					statusCode: upstream.status,
					errorCode: clientDisconnected ? "client_disconnected" : responseOutcome.finish().errorCode ?? (forwarded ? null : "stream_forward_failed"),
					...((isDecisionsRequest ? decisionsRuntime.usageFor(upstream) : scanner.result()) ?? {}),
				});
            } catch (error) {
                if (error instanceof ClientCancellationError || res.destroyed) {
                    if (!res.destroyed) res.destroy();
                    return;
                }
                throw error;
            } finally {
				if (apiResponse && !isDecisionsRequest) apiRuntime.completeRequest(apiResponse, apiResponseSucceeded);
				res.off("close", abort);
			}
			return;
		}

		const upstreamUrl = buildUpstreamUrl(
			req,
			state.upstreamBaseUrl,
			context.upstreamPath,
			context.upstreamSearch,
		);
		const attemptedIndexes = new Set<number>();
		const ownRejections = new Map<number, string>();
		// The upstream's own capability 400/403/404, forwarded instead of a
		// synthetic 503 when no other account can take the request.
		let lastCapabilityRejection: { status: number; body: string; headers: Record<string, string>; account: ManagedAccount } | undefined;
		// True while no other failure has followed the last capability rejection.
		let capabilityRejectionIsLatest = false;
		// Entitlements belong to the workspace, so each workspace is tried at most
		// once per request even when several accounts share it.
		const rejectedWorkspaces = new Set<string>();
		const forwardCapabilityRejection = async (rejection: NonNullable<typeof lastCapabilityRejection>): Promise<void> => {
			res.writeHead(rejection.status, rejection.headers);
			res.end(rejection.body);
			await usageRecorder?.record({ outcome: "failure", statusCode: rejection.status, errorCode: "upstream_capability_rejected", account: rejection.account });
		};
        let catalogEligibleKeys: Set<string> | undefined;
        const catalogExcludedIndexes = (): number[] => {
            const eligible = catalogEligibleKeys;
            return eligible ? accountManager.getAccountsSnapshot().filter(account => !workspaceCandidates.has(account.index)).map(account => account.index) : [];
        };
		let exhaustionReason: ExhaustionReason = "no-account";
		let accountCount = accountManager.getAccountCount();
		let transientAttemptLimit = Math.max(
			1,
			Math.min(accountCount, state.maxRuntimeAccountAttempts),
		);
		let transientAttempts = 0;
		let transientExhaustionReason: ExhaustionReason | null = null;
		// Capacity waits are counted separately from `transientAttempts` and from
		// the pinned selection cap. Both of those bound how many DIFFERENT
		// accounts or re-sends a failing request may burn; a capacity wait is not
		// a failure of any account, it is the same request pausing for an
		// upstream that is busy, and it has its own wall-clock ceiling. See #689.
		let capacityRetries = 0;
		// A wall-clock deadline, not a sum of sleeps. The upstream request and
		// the error-body read also consume the budget, so summing only the
		// planned sleeps let a slow capacity response push one request past the
		// documented ceiling. Request-local, so concurrent requests never share
		// a deadline.
		let capacityDeadlineAt: number | null = null;
		// Only the RESPONSE tells us the caller is still there. `req` is an
		// IncomingMessage whose stream Node destroys once the request body has
		// been fully read, which this proxy does up front, so `req.destroyed` is
		// routinely true on a perfectly healthy request and must not be read as a
		// disconnect.
		const clientGone = (): boolean => res.destroyed || res.writableEnded;
		const accountSkipReasons = new Map<number, string>();
		let reloadedAfterNoAccount = false;

		// Read the manual pin and affinity generation from disk (mtime-cached)
		// on each request so a `codex-multi-auth switch|unpin|best` invocation
		// in another process is honored without forcing a full AccountManager
		// reload. The CLI bumps `affinityGeneration` on user-initiated changes
		// so the proxy can invalidate sticky session affinity that would
		// otherwise glue an in-flight chat thread to the previously selected
		// account. The proxy itself never bumps the generation, so its own
		// debounced disk writes do not clear affinity. See issue #474.
		/** Reconcile once before selection or recording a new upstream observation. */
		const reconcileManualSelection = () => {
			const meta = readStorageMetaFromDisk();
			for (const manager of state.knownAccountManagers) {
				manager.applyManualSelection(meta);
			}
			if (meta.affinityGeneration > state.lastObservedAffinityGeneration) {
				const switchedAccount = meta.pinnedAccountIndex === null
					? null
					: accountManager.getAccountByIndex(meta.pinnedAccountIndex);
				if (switchedAccount) {
					state.preemptiveQuotaScheduler.clearByPrefix(
						buildQuotaScheduleAccountPrefix(switchedAccount),
					);
				} else if (meta.pinnedAccountIndex !== null) {
					// A pin we cannot resolve: this long-lived proxy re-reads only
					// pin/gen, never the account list, so a `login` that appended an
					// account before the `switch` leaves the new index out of range
					// here. The generation only bumps on the NEXT user-initiated
					// switch, so skipping the clear and advancing anyway would strand
					// the pre-switch quota observation forever, which is the exact
					// deferral this reconciliation exists to end. Drop every cached
					// observation instead: it only costs a re-probe, and real 429
					// windows live on the accounts themselves, not in this cache.
					state.preemptiveQuotaScheduler.clearAll();
				}
				state.sessionAffinityStore?.clearAll();
				state.lastObservedAffinityGeneration = meta.affinityGeneration;
			}
			return meta;
		};
		const storageMeta = reconcileManualSelection();
		// The ephemeral --account pin (issue #623) takes precedence over the
		// persisted `switch` pin for this invocation, without ever mutating disk
		// state. Use `??` (not `||`) so a forced index of 0 is honored. When set,
		// everything downstream — deterministic pick, no cursor advance, no
		// stale-state recovery, the `codex_pinned_account_unavailable` failure —
		// applies unchanged because it all keys off `pinnedIndex` / `isPinned`.
		const preferredIndex = state.nativeOpenai
			? storageMeta.pinnedAccountIndex ?? accountManager.getCurrentAccountForFamily(context.family)?.index ?? null
			: null;
		const workspaceCandidates = new Map<number, ReturnType<typeof workspaceModelScopes>>();
  const readSubscriptionQuota = state.readSubscriptionQuota;
  const subscriptionQuotaCache = state.nativeOpenai && isResponsesRequest && readSubscriptionQuota ? await cachedRead(state, "subscription-quota", readSubscriptionQuota).catch(()=>null) ?? null : null;
  const subscriptionQuotaByAccount: Record<number, SubscriptionQuotaPreference> = {};
		const workspaceIds = (account: ManagedAccount): Set<string> =>
			new Set(
				[
					account.accountId?.trim(),
					...(account.workspaces ?? []).map((workspace) => workspace.id.trim()),
				].filter((value): value is string => Boolean(value)),
			);
		const uniqueAccount = (candidates: ManagedAccount[]): ManagedAccount | null =>
			candidates.length === 1 ? candidates[0] ?? null : null;
		const matchReplacementAccount = (
			previous: ManagedAccount,
			previousManager: AccountManager,
			replacementManager: AccountManager,
		): ManagedAccount | null => {
			const replacementAccounts = replacementManager.getAccountsSnapshot();
			// Only a persisted record id is stable across re-login; a derived
			// in-memory id hashes the refresh token and changes on rotation.
			if (previous.recordId && previousManager.hasPersistedRecordId(previous)) {
				return uniqueAccount(replacementAccounts.filter((candidate) => candidate.recordId === previous.recordId));
			}
			const sourceIds = workspaceIds(previous);
			const compatible = replacementAccounts.filter((candidate) => {
				const candidateIds = workspaceIds(candidate);
				return !(
					sourceIds.size > 0 &&
					candidateIds.size > 0 &&
					![...sourceIds].some((id) => candidateIds.has(id))
				);
			});
			const sourceEmail = sanitizeEmail(previous.email);
			return (
				uniqueAccount(compatible.filter((candidate) => candidate.refreshToken === previous.refreshToken)) ??
				(previous.accountId && sourceEmail
					? uniqueAccount(compatible.filter((candidate) =>
						candidate.accountId === previous.accountId && sanitizeEmail(candidate.email) === sourceEmail))
					: null) ??
				// accountId alone cannot merge logins: two members of one workspace
				// share it. Known-but-different emails are different logins, so the
				// remap must not adopt the sibling row for the removed account.
				(previous.accountId
					? uniqueAccount(compatible.filter((candidate) =>
						candidate.accountId === previous.accountId &&
							(!sourceEmail ||
								!sanitizeEmail(candidate.email) ||
								sanitizeEmail(candidate.email) === sourceEmail)))
					: null) ??
				(sourceEmail
					? uniqueAccount(compatible.filter((candidate) => sanitizeEmail(candidate.email) === sourceEmail))
					: null)
			);
		};
		const remapRequestWorkspaceState = (
			previousManager: AccountManager,
			replacementManager: AccountManager,
		): void => {
			const previousAccounts = previousManager.getAccountsSnapshot();
			const oldCandidates = [...workspaceCandidates.entries()];
			const oldQuota = { ...subscriptionQuotaByAccount };
			workspaceCandidates.clear();
			for (const key of Object.keys(subscriptionQuotaByAccount)) {
				delete subscriptionQuotaByAccount[Number(key)];
			}

			for (const [previousIndex, scopes] of oldCandidates) {
				const previous = previousAccounts.find((account) => account.index === previousIndex);
				if (!previous) continue;
				const replacement = matchReplacementAccount(previous, previousManager, replacementManager);
				if (!replacement) continue;
				const live = replacementManager.getAccountByIndex(replacement.index);
				if (!live) continue;
				const currentScopes = new Map(
					workspaceModelScopes(live).map((scope) => [scope.accountId, scope] as const),
				);
				const remapped = scopes
					.map((scope) => currentScopes.get(scope.accountId))
					.filter((scope): scope is ReturnType<typeof workspaceModelScopes>[number] => Boolean(scope?.routable));
				// Keep an explicit empty candidate list: it is a request-local guard that
				// prevents fallback to a stored workspace binding when every catalog-approved
				// scope disappeared or became unroutable during the manager swap.
				workspaceCandidates.set(live.index, remapped);
				if (oldQuota[previousIndex] !== undefined) {
					subscriptionQuotaByAccount[live.index] = oldQuota[previousIndex];
				}
			}
		};
  // Shared across concurrent requests; a blocked request rereads before reconciling.
  const sharedResetCredits=isResponsesRequest ? await cachedRead(state, "reset-credits", readResetCredits).catch(()=>null):null;
  let resetCreditState=sharedResetCredits?.state ?? null;
  // Bound unsequenced rejections now, before a later redemption becomes visible.
  if (sharedResetCredits) for (let index = 0; index < accountManager.getAccountCount(); index++) {
   const account = accountManager.getAccountByIndex(index);
   if (account) settleReceiptBaselines(account, sharedResetCredits.state, sharedResetCredits.sequence);
  }
  const observeResetGenerations = (account: ManagedAccount, receipts: typeof resetCreditState, scopeId: string | undefined) => {
   if(scopeId === undefined)return;
   const receipt=receipts?.redemptions?.[scopeId] ?? (receipts?.lastRedemption?.key===scopeId ? receipts.lastRedemption : undefined);
   if(receipt && receipt.generation===undefined)(account.resetReceiptIdentities??={})[scopeId]=resetReceiptIdentity(receipt);
   if(receipt?.generation!==undefined){
    const generations=account.resetReceiptGenerations??={};
    generations[scopeId]=Math.max(generations[scopeId]??0,receipt.generation);
   }
  };
  // A scheduler deferral restates an earlier rejection, which recorded what its request knew.
  const deferralChronology = (account: ManagedAccount, scopeId: string | undefined) =>
   scopeId !== undefined && account.rateLimitObservations?.[getRateLimitObservationKey(context.family, scopeId)]
    ? { receipts: {} } : { receiptReadFailed: isResponsesRequest && resetCreditState === null };
  const quotaForScope = (account: ManagedAccount, scope: ReturnType<typeof workspaceModelScopes>[number], includeOrdinary = false) => {
   // Scoped observations belong to this credential and workspace; legacy entries only describe the binding.
   const cached = findQuotaCacheEntryForAccount(subscriptionQuotaCache,account,accountManager.getAccountsSnapshot(),undefined,scope.accountId);
			const observed = state.subscriptionQuotaObservations?.get(JSON.stringify([scope.id,context.model]));
   const reset=resetCreditState?.snapshots[scope.id];
   const ordinaryCandidate = includeOrdinary
    ? state.preemptiveQuotaScheduler.getSnapshot(buildOrdinaryQuotaKey(account, scope.accountId))
    : undefined;
   const observedQuota = cached && observed
    ? mergeQuotaSchedulerSnapshotWindows(cached, observed)
    : observed ?? cached;
   const mergedQuota = ordinaryCandidate && observedQuota
    ? mergeQuotaSchedulerSnapshotWindows(observedQuota, ordinaryCandidate)
    : ordinaryCandidate ?? observedQuota;
   const permissionSource = [cached, observed]
    .filter((entry): entry is QuotaCacheEntry => entry?.ordinaryUsageCheckedAt !== undefined)
    .sort((left, right) => (right.ordinaryUsageCheckedAt ?? 0) - (left.ordinaryUsageCheckedAt ?? 0))[0];
   // The scheduler keeps no check time, so its permission only counts while no newer frame exists.
   const schedulerPermission = ordinaryCandidate as
    (typeof ordinaryCandidate & Partial<Pick<QuotaCacheEntry, "ordinaryUsageAllowed" | "ordinaryUsageCheckedAt">>) | undefined;
   const schedulerPermissionCurrent = schedulerPermission?.ordinaryUsageAllowed !== undefined &&
    schedulerPermission.updatedAt >= Math.max(cached?.updatedAt ?? 0, observed?.updatedAt ?? 0);
   const permission = schedulerPermissionCurrent &&
    (!permissionSource || schedulerPermission.updatedAt > (permissionSource.ordinaryUsageCheckedAt ?? 0))
    ? { ordinaryUsageAllowed: schedulerPermission.ordinaryUsageAllowed, ordinaryUsageCheckedAt: schedulerPermission.ordinaryUsageCheckedAt }
    : permissionSource
     ? { ordinaryUsageAllowed: permissionSource.ordinaryUsageAllowed, ordinaryUsageCheckedAt: permissionSource.ordinaryUsageCheckedAt }
     : { ordinaryUsageAllowed: undefined, ordinaryUsageCheckedAt: undefined };
   const effectiveLatest: QuotaCacheEntry | null | undefined = mergedQuota
    ? {
      ...mergedQuota,
      model: context.model ?? ("model" in mergedQuota && typeof mergedQuota.model === "string" ? mergedQuota.model : ""),
      ...(ordinaryCandidate ? { model: context.model ?? "", status: 200 } : {}),
      ...permission,
     }
    : undefined;
   if(reset && reset.updatedAt > (effectiveLatest?.updatedAt??0) && reset.updatedAt <= state.now() && state.now()-reset.updatedAt<=60000) {
    return mergeResetQuotaObservation(effectiveLatest,resetSnapshotQuota(reset));
   }
   return effectiveLatest;
  };
  // A stored `switch` pin is a hard constraint in native mode too (#702), not a
  // preference: it fails with codex_pinned_account_unavailable rather than
  // silently serving from another account.
  let pinnedIndex = state.forcedAccountIndex ?? storageMeta.pinnedAccountIndex;
		const isPinned = typeof pinnedIndex === "number";
		let pinnedIdentityAccount = isPinned && typeof pinnedIndex === "number"
			? accountManager.getAccountByIndex(pinnedIndex) ?? null
			: null;
		let pinnedIdentityMissing = false;
		const matchPinnedReplacementAccount = (
			previousManager: AccountManager,
			previous: ManagedAccount,
			replacementManager: AccountManager,
		): ManagedAccount | null => {
			const replacements = replacementManager.getAccountsSnapshot();
			// A persisted record id is authoritative. Legacy rows receive a derived
			// in-memory id whose hash includes the refresh token; an external re-login
			// can therefore change that derived id for the same workspace. In that legacy
			// case continue to the strict workspace/account fallback below.
			if (previous.recordId && previousManager.hasPersistedRecordId(previous)) {
				return uniqueAccount(replacements.filter((candidate) => candidate.recordId === previous.recordId));
			}
			const sourceIds = workspaceIds(previous);
			const compatible = replacements.filter((candidate) => {
				const candidateIds = workspaceIds(candidate);
				return !(
					sourceIds.size > 0 &&
					candidateIds.size > 0 &&
					![...sourceIds].some((id) => candidateIds.has(id))
				);
			});
			const sourceEmail = sanitizeEmail(previous.email);
			// Hard pins deliberately omit the email-only fallback used by request-local
			// workspace remapping. Same-email sibling logins are not interchangeable.
			return (
				uniqueAccount(compatible.filter((candidate) => candidate.refreshToken === previous.refreshToken)) ??
				(previous.accountId && sourceEmail
					? uniqueAccount(compatible.filter((candidate) =>
						candidate.accountId === previous.accountId && sanitizeEmail(candidate.email) === sourceEmail))
					: null) ??
				(previous.accountId
					? uniqueAccount(compatible.filter((candidate) => {
						if (candidate.accountId !== previous.accountId) return false;
						const candidateEmail = sanitizeEmail(candidate.email);
						return !sourceEmail || !candidateEmail || candidateEmail === sourceEmail;
					}))
					: null)
			);
		};
		const remapPinnedAccount = (
			previousManager: AccountManager,
			replacementManager: AccountManager,
		): void => {
			if (!isPinned || typeof pinnedIndex !== "number" || pinnedIdentityMissing) return;
			// If the pin resolved when this request began, bind the request to that
			// account identity rather than to an index that can be reused after a
			// concurrent inventory change. A pin that was already out of range keeps
			// the legacy numeric behavior because there is no identity to preserve.
			const source = pinnedIdentityAccount ?? previousManager.getAccountByIndex(pinnedIndex) ?? null;
			if (!source) return;
			const replacement = matchPinnedReplacementAccount(previousManager, source, replacementManager);
			const live = replacement ? replacementManager.getAccountByIndex(replacement.index) ?? null : null;
			if (!live) {
				pinnedIdentityMissing = true;
				pinnedIdentityAccount = source;
				accountSkipReasons.set(pinnedIndex, "missing");
				return;
			}
			pinnedIndex = live.index;
			pinnedIdentityAccount = live;
		};
		let requestModelCatalog: AccountModelCatalog | undefined;
		/** Rebuild native routing scopes after Luna is rewritten to separately metered Reserve. */
		const rebuildReserveWorkspaceCandidates = async (): Promise<void> => {
			const modelCatalog = requestModelCatalog;
			if (!(state.nativeOpenai && isResponsesRequest && context.model === LUNA_RESERVE_MODEL && modelCatalog)) return;
			const body = parseRequestBody(context.body);
			const effort = toCatalogReasoningEffort(isRecord(body?.reasoning) && typeof body.reasoning.effort === "string" ? body.reasoning.effort : undefined);
			const tier = typeof body?.service_tier === "string" ? body.service_tier : undefined;
			if (!state.capabilityFailures) state.capabilityFailures = new RuntimeCapabilityFailures(state.now);
			const failures = state.capabilityFailures;
			const eligibleAccounts = accountManager.getAccountsSnapshot().filter((account) =>
				account.enabled !== false && (!isPinned || account.index === pinnedIndex) && !policyDecision?.blockedAccountIndexes.has(account.index));
			const routableScopes = eligibleAccounts.flatMap(workspaceModelScopes).filter((scope) => scope.routable);
			await modelCatalog.prepareRouting(routableScopes.map((scope) => scope.id), context.model, effort, tier,
				(key) => failures.supports(key, context.model ?? LUNA_RESERVE_MODEL, effort, tier));
			workspaceCandidates.clear();
			catalogEligibleKeys = new Set();
			for (const key of Object.keys(subscriptionQuotaByAccount)) delete subscriptionQuotaByAccount[Number(key)];
			for (const account of eligibleAccounts) {
				const candidates = workspaceModelScopes(account).filter((scope) => scope.routable)
					.sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.bound) - Number(a.bound))
					.filter((scope) => failures.supports(scope.id, context.model ?? LUNA_RESERVE_MODEL, effort, tier) && modelCatalog.supportsForRouting(scope.id, context.model ?? LUNA_RESERVE_MODEL, effort, tier));
				if (!candidates.length) continue;
				workspaceCandidates.set(account.index, candidates);
				catalogEligibleKeys.add(catalogAccountKey(account));
			}
		};
		if (state.nativeOpenai && (isModelsRequest || (isResponsesRequest && context.model))) {
			const requestedVersion = incomingUrl.searchParams.get("client_version") ?? incomingHeaders.get("version");
			const requestedCatalogVersion = requestedVersion?.trim();
			const hasRequestedCatalogVersion = Boolean(
				requestedCatalogVersion && CLIENT_VERSION_PATTERN.test(requestedCatalogVersion),
			);
			let installedCatalogVersion: string | null = null;
			if (!hasRequestedCatalogVersion) {
				if (
					!state.catalogClientVersionPromise &&
					(state.catalogClientVersionRetryAt ?? 0) <= state.now()
				) {
					state.catalogClientVersionPromise = detectInstalledCodexCliVersion();
				}
				if (state.catalogClientVersionPromise) {
					try {
						installedCatalogVersion = await state.catalogClientVersionPromise;
					} catch {
						state.catalogClientVersionPromise = undefined;
						state.catalogClientVersionRetryAt = state.now() + 30_000;
					}
					if (installedCatalogVersion === null) {
						state.catalogClientVersionPromise = undefined;
						state.catalogClientVersionRetryAt = state.now() + 30_000;
					}
				}
			}
			const catalogClientVersion = hasRequestedCatalogVersion
				? requestedCatalogVersion
				: installedCatalogVersion ?? undefined;
            const backoff = state.catalogBackoff ??= new Map();
			const forceCatalogRefresh = isModelsRequest && incomingUrl.searchParams.get("refresh_capabilities") === "1";
			// An explicit capability check is a deliberate retry: it must not stay
			// parked behind an earlier throttle's backoff.
			if (forceCatalogRefresh) backoff.clear();
			const catalogsByVersion = state.modelCatalogs ??= new Map();
			const versionKey = catalogClientVersion ?? "";
			state.modelCatalog = catalogsByVersion.get(versionKey);
			if (forceCatalogRefresh) state.modelCatalog?.refresh();
			state.modelCatalog ??= new AccountModelCatalog(async (key) => {
                const retryAt = backoff.get(key) ?? 0;
                if (retryAt > state.now()) throw new CatalogRetryError(retryAt - state.now());
                backoff.delete(key);
				const scope = state.activeAccountManager.getAccountsSnapshot().flatMap(workspaceModelScopes).find(s=>s.id===key && s.routable);
    const account = scope ? state.activeAccountManager.getAccountByIndex(scope.accountIndex) : null;
				if (!account || account.enabled === false || account.authInvalidatedAt ||
                    (account.cooldownReason === "auth-failure" && (account.coolingDownUntil ?? 0) > state.now())) throw new Error("Account unavailable");
				const fresh = await ensureFreshAccessToken({					accountManager: state.activeAccountManager, account,
					family: "codex", model: null, now: state.now(), tokenRefreshSkewMs: state.tokenRefreshSkewMs,
					tokenInvalidationCooldownMs: state.tokenInvalidationCooldownMs				});
				if (!fresh.ok) throw new Error("Account authentication unavailable");
				const accountId = scope?.accountId;
				if (!accountId) throw new Error("Account identity unavailable");
				const url = new URL(state.upstreamBaseUrl);
				url.pathname = url.pathname.replace(/\/+$/, "") + "/codex/models";
				const clientVersion = catalogClientVersion;
				if (clientVersion && /^[0-9A-Za-z.+_-]{1,80}$/.test(clientVersion)) url.searchParams.set("client_version", clientVersion);
				const response = await state.fetchImpl(url.toString(), {					method: "GET", redirect: "error",
					headers: createOutboundHeaders(new Headers(), fresh.account, fresh.accessToken, accountId),
					signal: AbortSignal.timeout(Math.min(state.fetchTimeoutMs, 15_000))				});
				if (!response.ok) {
                    await response.body?.cancel();
                    if (response.status === 429) {
                        const retryMs = clampCatalogRetryMs(parseRetryAfterHeaderMs(response.headers, state.now()));
                        if (backoff.size >= 100) backoff.delete(backoff.keys().next().value ?? "");
                        backoff.set(key, state.now() + retryMs);
                        throw new CatalogRetryError(retryMs);
                    }
                    throw new Error("Catalog unavailable");
                }
				// Bound remote bytes, not just the advertised content length.
				const reader = response.body?.getReader(); if (!reader) throw new Error("Empty catalog");
				const chunks: Uint8Array[] = []; let size = 0;
				try {					for (;;) {						const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
						if (size > 8 * 1024 * 1024) throw new Error("Catalog too large"); chunks.push(part.value);					}				}
				finally { await reader.cancel(); }
				return JSON.parse(Buffer.concat(chunks).toString("utf8"));
			}, state.now);
			const modelCatalog = state.modelCatalog;
			requestModelCatalog = modelCatalog;
			if (catalogsByVersion.size >= 4 && !catalogsByVersion.has(versionKey)) catalogsByVersion.delete(catalogsByVersion.keys().next().value ?? "");
			catalogsByVersion.set(versionKey, modelCatalog);
			const eligible = accountManager.getAccountsSnapshot().filter(a => a.enabled !== false &&
				(!isPinned || a.index === pinnedIndex) && !policyDecision?.blockedAccountIndexes.has(a.index));
			if (isModelsRequest) {
				const reference = state.catalogAccount;
				const discovery = accountManager
					.getAccountsSnapshot()
					.filter((a) => a.enabled !== false)
					.sort(
						(a, b) =>
							Number(
								Boolean(
									reference &&
										b.email === reference.email &&
										b.accountId === reference.accountId,
								),
							) -
							Number(
								Boolean(
									reference &&
										a.email === reference.email &&
										a.accountId === reference.accountId,
								),
							),
					);
				const scopes = discovery.flatMap(workspaceModelScopes);
				const enabledKeys = scopes.filter(scope => scope.routable).map(scope => scope.id);
				const routableKeys = scopes.filter(scope => scope.routable).map(scope => scope.id);
				const oauthRefresh = modelCatalog.list(enabledKeys);
				// Explicit check waits for all workspaces; picker discovery runs API and OAuth in parallel.
				if (forceCatalogRefresh) await oauthRefresh;
				const apiRuntime = getApiModelRuntime(state);
				let apiConfigurationUnavailable = false;
                const configuredRoutes = await state.readApiRoutes?.().catch(() => {
                    apiConfigurationUnavailable = true;
                    state.status.lastError = "api_configuration_unavailable";
                    return [];
                }) ?? [];
				if (!apiConfigurationUnavailable && state.status.lastError === "api_configuration_unavailable") state.status.lastError = null;
                state.catalogApiRoutes = configuredRoutes;
				// Paid API probes respect the 15-minute cache unless `check capabilities` forces them.
				const forceProbes = forceCatalogRefresh && incomingUrl.searchParams.get("force_probes") === "1";
				const apiRefresh = apiRuntime.catalogs(configuredRoutes, forceCatalogRefresh, forceProbes, forceCatalogRefresh);
				const pickerSnapshot = () => [
					...modelCatalog.cachedList(routableKeys).filter(model => !/^(api|zdr|psp)\//.test(model.slug)),
					...buildVisibleModelUnion(apiRuntime.cachedCatalogs().flatMap(catalog => {
						const route = configuredRoutes.find(route => route.id === catalog.id && route.enabled);
						return route ? [{...catalog, visibleModels: route.visibleModels, priority: route.priority}] : [];
					})),
				];
				const refresh = (async () => {
				await oauthRefresh;
				const apiCatalogs = await apiRefresh;
				const oauthModels = modelCatalog.cachedList(routableKeys).filter(model => !/^(api|zdr|psp)\//.test(model.slug));
				const models = [...oauthModels, ...buildVisibleModelUnion(apiCatalogs)];
				if (state.modelCatalog === modelCatalog) {
					state.catalogOAuthModels = oauthModels;
					setCatalogEtag(state, models);
				}

				await saveModelInventory(state.catalogInventory = {
                    ...(apiConfigurationUnavailable ? {apiConfigurationUnavailable:true} : {}),
					version: 1,
					checkedAt: state.now(),
					clientVersion: catalogClientVersion,
					entries: [
						...scopes.map((scope) => {
							const entry = modelCatalog.snapshot(scope.id) ?? {
								checkedAt: 0,
								models: [],
								error: true,
							};
							return {
								...entry,
								id:scope.id,label:scope.label,routable:scope.routable,bound:scope.bound,selected:scope.selected,
        kind: "oauth" as const, enabled:scope.enabled,error:scope.enabled && entry.error,
        visibleModels: scope.routable?entry.models:[],
							};
						}),
						...apiRuntime
							.statuses(configuredRoutes)
							.map((a) => ({
								id:modelScopeId(a.kind,a.id),label: a.label,
								kind: a.kind,
								enabled: apiCatalogs.some((c) => c.id === a.id && c.enabled),
								checkedAt: a.checkedAt,
								error: a.error,
 failure:a.failure,lastSuccessfulAt:a.lastSuccessfulAt,
								models: a.availableModels,
								visibleModels: a.visibleModels,
 entitlements:a.entitlements,
							})),
					],
				}).catch(() => {
					state.status.lastError = "Model discovery status could not be saved";
				});

				return models;
				})();
				// Observe background failures even after the picker response has finished.
				void refresh.catch(() => { state.status.lastError = "Background model catalog refresh failed"; });
				let models: RouteModel[];
				if (forceCatalogRefresh) models = await refresh;
				else {
					const cached = pickerSnapshot();
					// An API cache can be warm while this client-version's OAuth
					// catalog is still cold. Give subscription discovery the same
					// bounded opportunity as an entirely empty picker.
					const oauthReady = modelCatalog.cachedList(routableKeys).length > 0 ||
                        routableKeys.every(key => modelCatalog.hasUsablePickerSnapshot(key));
					if (cached.length && oauthReady) models = cached;
					else {
						let timer: ReturnType<typeof setTimeout> | undefined;
						try {
							models = await Promise.race([refresh, new Promise<RouteModel[]>(resolve => {
								timer = setTimeout(() => {
									// Do not let an incomplete API-only success replace the
									// native client's complete cached catalog for minutes.
									const missingSubscription = routableKeys.length > 0 && !modelCatalog.cachedList(routableKeys).length;
									resolve(missingSubscription && routableKeys.some(key => !modelCatalog.hasUsablePickerSnapshot(key)) ? [] : pickerSnapshot());
								}, 2000);
							})]);
						} finally { if (timer) clearTimeout(timer); }
					}
				}
                // A completed failed fetch is still unknown, not a successful
                // empty catalog. Never replace native subscription entries with
                // an API-only success while a routable catalog is unknown.
                if (!forceCatalogRefresh && !models.some(model => !/^(api|zdr|psp)\//.test(model.slug)) &&
                    routableKeys.some(key => !modelCatalog.hasUsablePickerSnapshot(key))) models = [];
				res.setHeader("etag", setCatalogEtag(state, models));

				writeJson(
					res,
					models.length ? 200 : 503,
					models.length
						? { models }
						: {
								error: {
									code: "account_catalog_unavailable",
									message: "No eligible account catalog is available.",
								},
							},
				);
				return;
			}

			const requestedModel = context.model;
			if (!requestedModel) throw new Error("Missing requested model");
			const requestedBody = parseRequestBody(requestBody);
			// Catalogs advertise `persistent`; Codex sends it as `disabled`.
			const effort = toCatalogReasoningEffort(isRecord(requestedBody?.reasoning) && typeof requestedBody.reasoning.effort === "string" ? requestedBody.reasoning.effort : undefined);
			const requestedTier = typeof requestedBody?.service_tier === "string" ? requestedBody.service_tier : undefined;
			const failures = state.capabilityFailures ??= new RuntimeCapabilityFailures(state.now);
			await modelCatalog.prepareRouting(
				eligible.flatMap(workspaceModelScopes).filter(scope => scope.routable).map(scope => scope.id),
				requestedModel, effort, requestedTier, key => failures.supports(key, requestedModel, effort, requestedTier),
			);
			if (res.destroyed || res.writableEnded) return;
			let supported = 0;
   catalogEligibleKeys = new Set();
   for (const account of eligible) {
    const candidates: ReturnType<typeof workspaceModelScopes> = [];
    const scopes=workspaceModelScopes(account).filter(scope=>scope.routable).sort((a,b)=>Number(b.selected)-Number(a.selected)||Number(b.bound)-Number(a.bound));
    for(const scope of scopes) {
     // Fail open: an unknown catalog (outage/throttle) stays routable; only a fetched one excludes.
     if(failures.supports(scope.id,requestedModel,effort,requestedTier) && modelCatalog.supportsForRouting(scope.id,requestedModel,effort,requestedTier)) candidates.push(scope);
    }
    if(candidates.length){
     if (requestedModel !== LUNA_RESERVE_MODEL) {
      candidates.sort((a,b)=>compareSubscriptionQuota(subscriptionQuotaPreference(quotaForScope(account,a),state.now()),subscriptionQuotaPreference(quotaForScope(account,b),state.now())));
      const first=candidates[0];
      subscriptionQuotaByAccount[account.index]=subscriptionQuotaPreference(first?quotaForScope(account,first):null,state.now());
     }
     workspaceCandidates.set(account.index,candidates);catalogEligibleKeys.add(catalogAccountKey(account));supported++;
    }

   }
			if (!supported) {
				// Say which part is missing. A model that is listed but without the
				// requested effort (today: `persistent`) otherwise reads as a missing model.
				// Only when the model itself is usable (listed, not blocked by a learned
				// model rejection) and the catalog is what leaves the effort out.
				const effortMissing = effort !== undefined && eligible.some(account => workspaceModelScopes(account).some(scope =>
					scope.routable &&
					failures.supports(scope.id, requestedModel, undefined, requestedTier) &&
					modelCatalog.supportsForRouting(scope.id, requestedModel, undefined, requestedTier) &&
					!modelCatalog.supportsForRouting(scope.id, requestedModel, effort, requestedTier)));
				if (effortMissing) {
					writeJson(res, 403, { error: { code: "reasoning_effort_not_available_in_account_catalog", param: "reasoning.effort", message: `Reasoning effort '${effort}' is not advertised for ${requestedModel} by any eligible account. Pick another effort or wait until the account catalog lists it.` } }); return;
				}
				writeJson(res, 403, { error: { code: "model_not_available_in_account_catalog", message: "Selected model is not advertised by an eligible account. Refresh account access or account routing settings." } }); return;
			}
		}


  const reconcileConfirmedResets = async (): Promise<boolean> => {
   const model = context.model;
   if (!isResponsesRequest || !model || model === LUNA_RESERVE_MODEL) return false;
   const manager = accountManager;
   const reconciler = state.confirmedResetReconciler ??= new ConfirmedResetReconciler();
   // A blocked request must see a redemption that completed a moment ago.
   let receipts: Promise<ReceiptRead | null> | undefined;
   const freshReceipts = () => receipts ??= readResetCredits().then(fresh => { resetCreditState = fresh.state; return fresh; }, () => null);
   let recovered = false;
   for (const row of manager.getAccountsSnapshot()) {
    const account = manager.getAccountByIndex(row.index);
    if (!account || account.enabled === false || account.authInvalidatedAt || (isPinned && account.index !== pinnedIndex) || policyDecision?.blockedAccountIndexes.has(account.index)) continue;
    const scopes = state.nativeOpenai ? workspaceCandidates.get(account.index) ?? [] : workspaceModelScopes(account).filter(scope => scope.routable);
    for (const scope of scopes) {
     if (await reconciler.reconcile({state:freshReceipts,account,scope,model,family:context.family,manager,
      read:async()=> (await createResetCreditService(manager).refresh([{key:scope.id,accountId:scope.accountId}]))[scope.id],
      isCurrent:()=>state.activeAccountManager === manager && manager.getAccountByIndex(account.index) === account,
      observations:state.subscriptionQuotaObservations ??= new Map(),now:state.now,
      usesAdmissionBucket:!state.nativeOpenai && !isPinned,
      hasCachedQuotaBlock:()=>state.nativeOpenai === true && subscriptionQuotaPreference(quotaForScope(account,scope),state.now()).exhausted,
      hasQuotaDeferral:()=>getQuotaDeferral(account,buildQuotaScheduleKey(account,context.family,context.model,scope.accountId),scope.accountId).defer,
      clearQuotaScheduler:()=>state.preemptiveQuotaScheduler.clear(buildQuotaScheduleKey(account,context.family,context.model,scope.accountId)),
      // Same fresh-read floor check as recoverPrimaryQuota: a receipt that
      // leaves the floor crossed must not lift the bench.
      holdsQuotaFloor:fresh=>holdsOrdinaryQuotaFloor(account,scope.accountId,fresh),
     })) {
      if (!isPinned) return true;
      recovered = true;
     }
    }
   }
   return recovered;
  };
  // A pin has no sibling to serve meanwhile; unpinned requests reconcile only when nothing is selectable.
  if (isPinned) {
   await reconcileConfirmedResets();
   if (clientGone()) return;
  }
  const primaryWorkspaceCandidates = () => new Map([...workspaceCandidates].filter(([index]) => {
   const account = accountManager.getAccountByIndex(index);
   // Catalog candidates can outlive credential invalidation while preparing a request.
   return account && account.enabled !== false && !account.authInvalidatedAt &&
    !policyDecision?.emergencyAccountIndexes?.has(index) && !policyDecision?.blockedAccountIndexes.has(index);
  }));
  const emergencyBackupsAllowed = () => state.nativeOpenai && isResponsesRequest &&
   context.model !== LUNA_RESERVE_MODEL && primaryPoolFullyExhausted(
    primaryWorkspaceCandidates(), resetCreditState, state.now(), (index, scope) => {
     const account = accountManager.getAccountByIndex(index);
     return account ? quotaForScope(account, scope) : undefined;
    },
   );
  const recoverPrimaryQuota = async (): Promise<boolean> => {
   if (!state.nativeOpenai || !isResponsesRequest || !context.model || context.model === LUNA_RESERVE_MODEL || isPinned) return false;
   try {
    const observations = state.subscriptionQuotaObservations ??= new Map();
    const recovered=await recoverResetQuota({model:context.model,family:context.family,native:true,pinned:false,manager:accountManager,
     scopes:primaryWorkspaceCandidates(),quotaForScope:(account,scope)=>quotaForScope(account,scope,true),priorityByAccount:policyDecision?.priorityByAccount,preferredIndex:storageMeta.pinnedAccountIndex,service:createResetCreditService(accountManager),
     observations,quotaRejections:state.subscriptionQuotaRejections,now:state.now,
     clearQuotaScheduler:(account,scope)=>state.preemptiveQuotaScheduler.clear(buildQuotaScheduleKey(account,context.family,context.model,scope.accountId)),
     // A min-remaining bench is not exhaustion: native permission stays true
     // above the floor, so recovery must not lift it unless the fresh read
     // shows the floor no longer crossed (e.g. after an out-of-band reset).
     holdsQuotaFloor:(account,scope,fresh)=>holdsOrdinaryQuotaFloor(account,scope.accountId,fresh),
    });
    try { resetCreditState=await loadResetCreditState(); } catch { resetCreditState=null; }
    return recovered;
   } catch {
    resetCreditState=null;
    state.status.lastError="Subscription reset recovery could not be confirmed; no further automatic redemption attempted.";
    return false;
   } finally { state.readCache?.delete("reset-credits"); }
  };
  await recoverPrimaryQuota();
  if (clientGone()) return;

		// A pinned Luna request can arrive after an earlier turn already proved
		// ordinary subscription quota exhausted. That persisted family marker
		// would make chooseAccount reject the hard pin before any upstream call,
		// so move the request to the independently metered Reserve model first.
		if (
			isPinned &&
			(context.model === "gpt-6-luna" || context.model === "gpt-5.6-luna")
		) {
			const pinnedAccount = typeof pinnedIndex === "number" ? accountManager.getAccountByIndex(pinnedIndex) : null;
			const now = state.now();
			const familyResetAt = pinnedAccount && quotaResetTime(pinnedAccount, getQuotaKey(context.family));
			const modelResetAt = pinnedAccount && quotaResetTime(pinnedAccount, getQuotaKey(context.family, context.model));
			const confirmedQuotaResetAt =
				pinnedAccount && quotaResetTime(pinnedAccount, confirmedQuotaExhaustionKey(context.family, context.model));
			const persistedQuotaExhausted =
				typeof familyResetAt === "number" &&
				familyResetAt > now &&
				typeof confirmedQuotaResetAt === "number" &&
				confirmedQuotaResetAt > now &&
				!(typeof modelResetAt === "number" && modelResetAt > now);
			if (persistedQuotaExhausted && switchRequestToLunaReserve(context)) {
				usageRecorder = createUsageRecorderForModel(context.model);
				if (runtimePolicyState) {
					try {
						const reservePolicy = await evaluateRuntimePolicy({ state: runtimePolicyState, accounts: accountManager.getAccountsSnapshot(), model: context.model, now });
						policyDecision = reservePolicy;
						mutateRuntimeObservabilitySnapshot((snapshot) => {
							snapshot.policyBlockedIndexes = [...reservePolicy.blockedAccountIndexes];
							snapshot.policyBlockedReasons = Object.fromEntries([...reservePolicy.blockedAccountIndexes].map((index) => [String(index), "policy-blocked"]));
						});
						if (!reservePolicy.allowed) {
							await usageRecorder.record({ outcome: "blocked", statusCode: reservePolicy.statusCode, errorCode: reservePolicy.errorCode });
							writeJson(res, reservePolicy.statusCode, { error: { message: "Runtime policy blocked Luna Reserve fallback.", code: reservePolicy.errorCode ?? "policy_blocked", reasons: reservePolicy.reasons } });
							return;
						}
					} catch {
						await usageRecorder.record({ outcome: "failure", statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE, errorCode: "runtime_policy_unavailable" });
						writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, { error: { message: "Runtime policy could not be loaded for Luna Reserve fallback.", code: "runtime_policy_unavailable" } });
						return;
					}
				}
				attemptedIndexes.clear();
				accountSkipReasons.clear();
				await rebuildReserveWorkspaceCandidates();
				state.status.lunaReserveFallbacks = (state.status.lunaReserveFallbacks ?? 0) + 1;
				mutateRuntimeObservabilitySnapshot((snapshot) => { snapshot.lunaReserveFallbacks = (snapshot.lunaReserveFallbacks ?? 0) + 1; });
				proxyLog.info("persisted Luna quota exhausted; routing pinned request through Luna Reserve", { traceId });
			}
		}

		// The token bucket spreads load across a selectable pool. A pin has no
		// alternative account, so exhausting that local heuristic can only reject a
		// request that the pinned account could serve. Transcription is not inference
		// and must not debit the Codex model pool or claim its inference circuit probe.
		// Native subscriptions use upstream quota for admission; local scoring must
		// not synthesize a 429 while actual subscription capacity remains.
		// Transcription uses credential-only admission below.
		const bypassPoolTokenBucket = isPinned || isTranscribeRequest || (state.nativeOpenai && isResponsesRequest);
		// Deliberately ignore attemptedIndexes here: a token-exhausted account is
		// still pool capacity after its refill, so it must prevent the last
		// account in a multi-account pool from bypassing the bucket heuristic.
		// Upstream failures remove themselves through their runtime skip state.
		const hasSelectableAlternativeAccount = (selectedIndex: number): boolean => {
			if (isPinned) return false;
			const backupsReserved = !emergencyBackupsAllowed();
			return accountManager.getAccountsSnapshot().some((account) => {
				if (account.index === selectedIndex) return false;
				if (policyDecision?.blockedAccountIndexes.has(account.index)) return false;
				if (backupsReserved && policyDecision?.emergencyAccountIndexes?.has(account.index)) return false;
				if (subscriptionQuotaByAccount[account.index]?.exhausted) return false;
				return accountManager.getAccountRuntimeSkipReason(
					account.index,
					context.family,
					context.model,
				) === null;
			});
		};
		const refundConsumedPoolToken = (account: ManagedAccount): void => {
			if (!bypassPoolTokenBucket) {
				accountManager.refundToken(account, context.family, context.model);
			}
		};
		// `rotations` counts moves to a DIFFERENT account. A pinned request has
		// nowhere to move: every retry below re-attempts the same one. Counting
		// those reported several account rotations on a single-account pool whose
		// pin forbids rotation, in `rotation status` and the persisted counters.
		const noteRotation = (): void => {
			if (!isPinned) state.status.rotations += 1;
		};
		// Pool attempts are normally capped by account count because an unpinned
		// account is selected at most once per request. A pin can only retry the
		// same account, so use the configured transient-attempt limit instead of
		// the account-count limit -- capped by MAX_PINNED_TRANSIENT_ATTEMPTS so a
		// pool knob about rate-limited rotation cannot become a same-account
		// re-send multiplier. Every pinned pass is still subject to the hard
		// 16-selection ceiling above.
		if (isPinned) {
			transientAttemptLimit = Math.max(
				1,
				Math.min(state.maxRuntimeAccountAttempts, MAX_PINNED_TRANSIENT_ATTEMPTS),
			);
		}

		/**
		 * Wait out a "selected model is at capacity" response, then let the loop
		 * re-send the request (issue #689).
		 *
		 * Capacity is a property of the MODEL, not of an account, so the normal
		 * handling is actively wrong for it: rotating spends the pool's transient
		 * budget against accounts that will all fail identically, and the request
		 * ends as a pool-exhausted 503 within seconds. That is what kills a
		 * long-running task started before the user stepped away.
		 *
		 * The responding account is left completely unpenalized: its pool token is
		 * refunded, it is not marked rate limited, not cooled down, and it is
		 * removed from `attemptedIndexes` so it stays selectable. Selection then
		 * runs normally on the next pass, which may pick a different account. That
		 * is deliberate: with capacity being model-wide, no account is a better bet,
		 * and forcing a request-local pin here would duplicate the pinning path for
		 * no gain.
		 *
		 * @param retryAfterMs Upstream hint when one was actually sent, else `null`
		 * so the backoff table is used. Do NOT pass a synthesized default.
		 * @param account Account that just saw the capacity response.
		 * @returns `"retry"` to re-send, `"give-up"` to fall through to normal
		 * handling, `"client-gone"` when the caller must abandon the request.
		 */
		const waitOutModelCapacity = async (
			retryAfterMs: number | null,
			account: ManagedAccount,
		): Promise<"retry" | "give-up" | "client-gone"> => {
			const budgetMs = state.modelCapacityRetryMs;
			if (!Number.isFinite(budgetMs) || budgetMs <= 0) return "give-up";
			if (capacityDeadlineAt === null) {
				capacityDeadlineAt = state.now() + budgetMs;
			}
			const remainingMs = capacityDeadlineAt - state.now();
			if (remainingMs <= 0) return "give-up";
			if (clientGone()) return "client-gone";
			const hinted =
				retryAfterMs !== null &&
				Number.isFinite(retryAfterMs) &&
				retryAfterMs > 0
					? retryAfterMs
					: capacityRetryBackoffMs(capacityRetries + 1);
			const waitMs = Math.min(Math.max(0, Math.floor(hinted)), remainingMs);
			if (waitMs <= 0) return "give-up";
			capacityRetries += 1;
			state.status.retries += 1;
			proxyLog.warn("model at capacity; waiting before re-sending", {
				traceId,
				waitMs,
				attempt: capacityRetries,
				remainingMs,
				budgetMs,
			});
			// The attempt debited a pool token before the upstream call. The account
			// did not fail, so refund it: without this a sustained capacity event
			// drains healthy accounts and later requests are refused admission with
			// `token-exhausted` well before the retry budget expires.
			refundConsumedPoolToken(account);
			attemptedIndexes.delete(account.index);
			await sleep(waitMs);
			// A capacity wait runs for tens of seconds. Re-sending an authenticated
			// upstream request for a response nobody is reading wastes upstream
			// capacity and extends how long the token is in flight.
			if (clientGone()) return "client-gone";
			return "retry";
		};

		// Policy decisions are keyed by account index, so every manager swap
		// needs a fresh one. Writes the blocked/unavailable response and
		// returns false when the request cannot continue.
		const reevaluatePolicyForManager = async (): Promise<boolean> => {
			if (!runtimePolicyState) return true;
			try {
				const nextPolicyDecision = await evaluateRuntimePolicy({
					state: runtimePolicyState,
					accounts: accountManager.getAccountsSnapshot(),
					model: context.model,
					now: state.now(),
				});
				policyDecision = nextPolicyDecision;
				mutateRuntimeObservabilitySnapshot((snapshot) => {
					snapshot.policyBlockedIndexes = [...nextPolicyDecision.blockedAccountIndexes];
					snapshot.policyBlockedReasons = Object.fromEntries(
						[...nextPolicyDecision.blockedAccountIndexes].map((index) => [String(index), "policy-blocked"]),
					);
				});
				if (!nextPolicyDecision.allowed) {
					await usageRecorder?.record({
						outcome: "blocked",
						statusCode: nextPolicyDecision.statusCode,
						errorCode: nextPolicyDecision.errorCode,
					});
					writeJson(res, nextPolicyDecision.statusCode, {
						error: {
							message: "Runtime policy blocked this local request.",
							code: nextPolicyDecision.errorCode ?? "policy_blocked",
							reasons: nextPolicyDecision.reasons,
						},
					});
					return false;
				}
			} catch (error) {
				state.status.lastError = error instanceof Error ? error.message : String(error);
				await usageRecorder?.record({
					outcome: "failure",
					statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
					errorCode: "runtime_policy_unavailable",
				});
				writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
					error: {
						message: "Runtime policy could not be loaded for this local request.",
						code: "runtime_policy_unavailable",
					},
				});
				return false;
			}
			return true;
		};

		// Indexes are local to one manager, so moving to another drops every index-keyed record of this request.
		const adoptAccountManager = async (next: AccountManager): Promise<boolean> => {
			const previousManager = accountManager;
			remapRequestWorkspaceState(previousManager, next);
			remapPinnedAccount(previousManager, next);
			accountManager = next;
			accountCount = accountManager.getAccountCount();
			transientAttemptLimit = Math.max(
				1,
				Math.min(accountCount, state.maxRuntimeAccountAttempts),
			);
			if (!(await reevaluatePolicyForManager())) return false;
			accountSkipReasons.clear();
			attemptedIndexes.clear();
			ownRejections.clear();
			return true;
		};

		let runtimeSelectionIterations = 0;
		let recoveryRetriedAfterExhaustion = false;
		let resetsReconciledAfterExhaustion = false;
		while (
			(isPinned ||
				attemptedIndexes.size < accountCount ||
                (!isPinned && !recoveryRetriedAfterExhaustion) ||
				(isTranscribeRequest && !state.nativeOpenai && accountCount === 0 && !reloadedAfterNoAccount)) &&
			transientAttempts < transientAttemptLimit &&
			(!isPinned ||
				runtimeSelectionIterations - capacityRetries <
					MAX_PINNED_SELECTION_ITERATIONS)
		) {
			// Space out same-account re-sends. The loop has no other delay in it,
			// and the pinned retry deliberately waives the account's own cooldown
			// (below), so without this two copies of the same non-idempotent
			// request would hit upstream back to back.
			if (isPinned && transientAttempts > 0) {
				await sleep(pinnedRetryBackoffMs(transientAttempts));
			}
			runtimeSelectionIterations += 1;
			const rotationStickyBoost: Record<number, number> =
				state.minRotationIntervalMs > 0 &&
				state.lastGlobalAccountIndex !== null &&
				state.now() - state.lastGlobalSwitchAt < state.minRotationIntervalMs
					? { [state.lastGlobalAccountIndex]: 1000 }
					: {};
			// L4 fix (routing mutex): when `routingMutex === "enabled"`, run the
			// selection AND the cursor commit inside ONE mutex acquisition so two
			// concurrent requests cannot read the same cursor and stampede before
			// the locked commit lands. `chooseAccount` is sync and mutates the
			// cursor internally (session-affinity `markSwitched`, the hybrid
			// selector's own advance, and the round-robin fallback `markSwitched`);
			// holding the mutex across the whole call serializes all of those.
			// We then `markSwitchedLocked` the winner to (a) re-commit the cursor
			// under the lock across the await boundary and (b) hand
			// `persistRuntimeActiveAccount` a cursor that is already correct. That
			// later `markSwitchedLocked` runs INLINE (reentrant) within this held
			// section, so there is no double-acquire and no deadlock on the
			// non-reentrant FIFO queue. In legacy mode the inline `markSwitched`
			// calls inside `chooseAccount` are used unchanged and no lock is taken,
			// so default behavior and perf are identical to before.
			const selectAccount = (): ManagedAccount | null => {
				if (pinnedIdentityMissing && typeof pinnedIndex === "number") {
					accountSkipReasons.set(pinnedIndex, "missing");
					return null;
				}
    if (context.model !== LUNA_RESERVE_MODEL) {
     for(const [index,scopes] of workspaceCandidates){
      const account=accountManager.getAccountByIndex(index);
      if(!account)continue;
      scopes.sort((a,b)=>compareSubscriptionQuota(subscriptionQuotaPreference(quotaForScope(account,a),state.now()),subscriptionQuotaPreference(quotaForScope(account,b),state.now())));
      const scope=scopes[0];
      if(scope)subscriptionQuotaByAccount[index]=subscriptionQuotaPreference(quotaForScope(account,scope),state.now());
     }
    }
				const attemptedForSelection = new Set([...attemptedIndexes, ...catalogExcludedIndexes()]);
				if (!isPinned && policyDecision?.emergencyAccountIndexes?.size) {
					const backupsAllowed = emergencyBackupsAllowed();
					if (!backupsAllowed) for (const index of policyDecision.emergencyAccountIndexes) {
						attemptedForSelection.add(index);
						accountSkipReasons.set(index,"policy: emergency backup reserved");
					}
				}
				if (isTranscribeRequest) {
					const candidate = chooseTranscriptionAccount({
						accountManager,
						attemptedIndexes: attemptedForSelection,
						policy: policyDecision,
						pinnedIndex,
						now: state.now(),
						transcriptionRateLimitUntilByRecordId: state.transcriptionRateLimitUntilByRecordId,
						startIndex: state.transcriptionNextAccountIndex,
						// Native inference preference must not pin dictation to the current
						// Responses account; transcription owns an independent round-robin cursor.
						preferredIndex: null,
						fallbackPinnedIndex: state.nativeOpenai ? storageMeta.pinnedAccountIndex : null,
						skipReasons: accountSkipReasons,
					});
					if (candidate && pinnedIndex === null) {
						state.transcriptionNextAccountIndex = candidate.index + 1;
					}
					return candidate;
				}
				const result=chooseAccount({
					accountManager,
					sessionAffinityStore: state.sessionAffinityStore,
					sessionKey: context.sessionKey,
					family: context.family,
					model: context.model,
					attemptedIndexes: attemptedForSelection,
					now: state.now(),
					policy: policyDecision,
					pinnedIndex,
					preferredIndex,
					subscriptionQuotaByAccount: state.nativeOpenai && isResponsesRequest && context.model !== LUNA_RESERVE_MODEL ? subscriptionQuotaByAccount : undefined,
					fallbackPinnedIndex: state.nativeOpenai ? storageMeta.pinnedAccountIndex : null,
					skipReasons: accountSkipReasons,
					stickyBoostByAccount: rotationStickyBoost,
					pidOffsetEnabled: state.pidOffsetEnabled,
					schedulingStrategy: state.accountSelectionStrategy,
					// A shared network cooldown is not evidence that the pinned
					// credentials cannot serve independent concurrent work. Let each
					// new request try; its own retries remain bounded and backed off.
					// Other initial cooldowns still block, as do quota/auth/policy
					// checks and the circuit admission immediately after selection.
					allowPinnedCooldown: isPinned && (transientAttempts > 0 ||
						(typeof pinnedIndex === "number" && accountManager.getAccountByIndex(pinnedIndex)?.cooldownReason === "network-error")),
				});
    return result;
   };
			const selected =
				state.routingMutexMode === "enabled"
					? await withRoutingMutex(state.routingMutexMode, async () => {
							const candidate = selectAccount();
							if (
								candidate &&
								!isTranscribeRequest &&
								pinnedIndex === null &&
								state.schedulingStrategy !== "sequential"
							) {
								// Re-commit the cursor under the held mutex. Skipped when a
								// manual pin is active so the proxy never clobbers the pin
								// (see #474); pinned selections are deterministic and need no
								// cursor advance. Also skipped in sequential mode: the
								// sequential selector already committed the correct active
								// index inside this held mutex, and re-committing `candidate`
								// would wrongly advance the drain-first primary when the pick
								// came from the non-advancing linear-scan fallback (#509).
								// Runs inline via reentrancy — see comment above.
								await accountManager.markSwitchedLocked(
									candidate,
									"rotation",
									context.family,
								);
							}
							return candidate;
						})
					: selectAccount();
            for (const index of catalogExcludedIndexes()) accountSkipReasons.set(index, "model-not-supported");
			if (!selected) {
                // Select again even when a concurrent request performed the shared check.
                if (!isPinned && isResponsesRequest && !resetsReconciledAfterExhaustion) {
                    // A recovered account can still be limited for this model, so its siblings get another pass.
                    const recovered = await reconcileConfirmedResets();
                    const liveManager = resolveRuntimeRefreshCommitManager(accountManager);
                    if (liveManager !== accountManager) {
                        // A credential reload holds this request's later 429s and any reset that lifted them.
                        if (!(await adoptAccountManager(liveManager))) return;
                    } else if (recovered) {
                        attemptedIndexes.clear();
                        accountSkipReasons.clear();
                    } else {
                        resetsReconciledAfterExhaustion = true;
                        for (const [index, key] of ownRejections) {
                            // Another request's reset may have lifted this request's own 429 before this check ran.
                            if (!accountManager.getAccountByIndex(index)?.rateLimitObservations?.[key]?.liftedByReset) continue;
                            attemptedIndexes.delete(index);
                            accountSkipReasons.delete(index);
                        }
                    }
                    if (clientGone()) return;
                    continue;
                }
                // A 429 can be the first evidence that cached ordinary capacity is gone.
                // Recheck once before failing; only an explicit pre-inference rejection
                // reaches this path, never an ambiguous or already-streaming generation.
                if (!isPinned && !recoveryRetriedAfterExhaustion) {
                    recoveryRetriedAfterExhaustion = true;
                    const backupsWereAllowed = emergencyBackupsAllowed();
                    if (await recoverPrimaryQuota()) {
                        attemptedIndexes.clear();
                        accountSkipReasons.clear();
                        continue;
                    }
                    if (clientGone()) return;
                    if (!backupsWereAllowed && emergencyBackupsAllowed()) continue;
                }
				if (
					isTranscribeRequest &&
					!state.nativeOpenai &&
					!reloadedAfterNoAccount
				) {
					reloadedAfterNoAccount = true;
					const reloadedManager = await reloadRuntimeCredentials(state);
					if (reloadedManager && reloadedManager !== accountManager) {
						const previousManager = accountManager;
						remapPinnedAccount(previousManager, reloadedManager);
						accountManager = reloadedManager;
						accountCount = accountManager.getAccountCount();
						transientAttemptLimit = Math.max(
							1,
							Math.min(accountCount, state.maxRuntimeAccountAttempts),
						);
						if (runtimePolicyState) {
							try {
								const reloadedPolicyDecision = await evaluateRuntimePolicy({
									state: runtimePolicyState,
									accounts: accountManager.getAccountsSnapshot(),
									model: context.model,
									now: state.now(),
								});
								policyDecision = reloadedPolicyDecision;
								mutateRuntimeObservabilitySnapshot((snapshot) => {
									snapshot.policyBlockedIndexes = [...reloadedPolicyDecision.blockedAccountIndexes];
									snapshot.policyBlockedReasons = Object.fromEntries(
										[...reloadedPolicyDecision.blockedAccountIndexes].map((index) => [String(index), "policy-blocked"]),
									);
								});
								if (!reloadedPolicyDecision.allowed) {
									await usageRecorder.record({
										outcome: "blocked",
										statusCode: reloadedPolicyDecision.statusCode,
										errorCode: reloadedPolicyDecision.errorCode,
									});
									writeJson(res, reloadedPolicyDecision.statusCode, {
										error: {
											message: "Runtime policy blocked this local request.",
											code: reloadedPolicyDecision.errorCode ?? "policy_blocked",
											reasons: reloadedPolicyDecision.reasons,
										},
									});
									return;
								}
							} catch (error) {
								state.status.lastError = error instanceof Error ? error.message : String(error);
								await usageRecorder.record({
									outcome: "failure",
									statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
									errorCode: "runtime_policy_unavailable",
								});
								writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
									error: {
										message: "Runtime policy could not be loaded for this local request.",
										code: "runtime_policy_unavailable",
									},
								});
								return;
							}
						}
						accountSkipReasons.clear();
						attemptedIndexes.clear();
						continue;
					}
				}
				if (
					!isTranscribeRequest &&
					!reloadedAfterNoAccount &&
					!isPinned &&
					accountCount > 0 &&
					exhaustionReason === "no-account" &&
					(policyDecision?.blockedAccountIndexes.size ?? 0) === 0 &&
					![...accountSkipReasons.values()].some(
						// Only policy blocks still suppress stale-state recovery: a policy
						// decision is external and won't change across a disk reload, so
						// reloading cannot help. "rate-limited" and "cooling-down*" are
						// transient states that recovery is *designed* to escape — they are
						// persisted to disk (buildStorageSnapshot) and so survive a reload,
						// which previously deadlocked the pool against the very recovery that
						// would clear them. recoverStaleRuntimeState now wipes that transient
						// state after reloading, so let those reasons through (issue #606).
						(reason) => reason === "policy-blocked",
					)
				) {
					reloadedAfterNoAccount = true;
                    const eligibilityIdentity = (manager: AccountManager) => JSON.stringify(manager.getAccountsSnapshot().map(account =>
                        [account.recordId, account.enabled, account.authInvalidatedAt, workspaceModelScopes(account)]));
                    const checkedInventory = state.nativeOpenai ? eligibilityIdentity(accountManager) : undefined;
					const reloadedManager = await recoverStaleRuntimeState(state);
					if (reloadedManager) {
                        if (checkedInventory !== undefined && checkedInventory !== eligibilityIdentity(reloadedManager)) {
                            res.setHeader("retry-after", "1");
                            writeJson(res,503,{error:{code:"account_catalog_refresh_pending",message:"Account inventory changed; retry with refreshed eligibility."}});
                            return;
                        }
						accountManager = reloadedManager;
						accountCount = accountManager.getAccountCount();
						transientAttemptLimit = Math.max(
							1,
							Math.min(accountCount, state.maxRuntimeAccountAttempts),
						);
						// The reload can reorder or remove accounts; index-keyed
						// decisions (blocks, priorities, quota floors) must follow.
						if (!(await reevaluatePolicyForManager())) return;
						accountSkipReasons.clear();
						attemptedIndexes.clear();
						ownRejections.clear();
						continue;
					}
				}
				break;
			}
			attemptedIndexes.add(selected.index);
			const selectedScope = workspaceCandidates.get(selected.index)?.[0];
			const selectionQuotaScheduleKey = buildQuotaScheduleKey(
				selected,
				context.family,
				context.model,
				selectedScope?.accountId,
			);
            const selectedScopeId = selectedScope?.id ?? workspaceModelScopes(selected).find(scope=>scope.routable)?.id;
            const selectedWorkspaceId = selectedScope?.accountId ?? selectedQuotaWorkspace(selected);
			const selectedQuota = selectedScope ? quotaForScope(selected, selectedScope) : undefined;
			// The scheduler merges each window by its own reading time, so an older
			// frame can still contribute a newer weekly reading.
			if (selectedQuota && selectedScope && quotaFloorOverrideFor(selected) !== undefined) {
				state.preemptiveQuotaScheduler.updateOrdinaryQuota(
					buildOrdinaryQuotaKey(selected, selectedScope.accountId),
					selectedQuota,
				);
			}
			const nativePermission = selectedScope && hasFreshOrdinaryUsagePermission(selectedQuota,state.now());
			const preemptiveDeferral = getQuotaDeferral(selected, selectionQuotaScheduleKey, selectedScope?.accountId);
			if (
				!isTranscribeRequest &&
				context.model !== LUNA_RESERVE_MODEL &&
				// Native permission proves ordinary quota remains, which is
				// exactly what a min-remaining floor reserves; it cannot lift one.
				(!nativePermission || preemptiveDeferral.accountFloorCrossed === true) &&
				preemptiveDeferral.defer &&
				preemptiveDeferral.waitMs > 0
			) {
				accountSkipReasons.set(
					selected.index,
					preemptiveDeferral.reason ?? "quota-near-exhaustion",
				);
				exhaustionReason = "rate-limit";
				capabilityRejectionIsLatest = false;
				observeResetGenerations(selected, resetCreditState, selectedScopeId);
				accountManager.markRateLimitedWithReason(
					selected,
					preemptiveDeferral.waitMs,
					context.family,
					"quota",
					context.model,
					selectedScopeId,
					selectedWorkspaceId ? { workspaceId: selectedWorkspaceId, ...deferralChronology(selected, selectedScopeId) } : undefined,
				);
				// A floor-only bench recurs every QUOTA_FLOOR_RECHECK_MS on a
				// healthy account; it must not wear down the health score.
				if (preemptiveDeferral.accountFloor !== true) {
					accountManager.recordRateLimit(selected, context.family, context.model);
				}
				accountManager.saveToDiskDebounced();
				noteRotation();
				continue;
			}

			// Inference consumes both the pool token and the race-safe circuit probe.
			// Transcription deliberately bypasses both: its credential-only selector
			// already enforced disabled/workspace/auth/policy gates, and claiming the
			// inference probe here could strand a half-open account after dictation.
			let releaseUnusedProbe: (() => void) | undefined;
			let probeDispatched = false;
			let admission = isTranscribeRequest
				? { ok: true as const }
				: accountManager.consumeTokenWithReason(
					selected,
					context.family,
					context.model,
					{ bypassTokenBucket: bypassPoolTokenBucket, onProbeAcquired: release => { releaseUnusedProbe = release; } },
				);
			if (
				!admission.ok &&
				admission.reason === "token-exhausted" &&
				!bypassPoolTokenBucket &&
				!hasSelectableAlternativeAccount(selected.index)
			) {
				// When rotation has no other account this request can select, the
				// client-side bucket is a heuristic with no failover value. Treat
				// the sole carrier like a pin and let upstream quota adjudicate.
				admission = accountManager.consumeTokenWithReason(
					selected,
					context.family,
					context.model,
					{ bypassTokenBucket: true, onProbeAcquired: release => { releaseUnusedProbe = release; } },
				);
			}
			if (!admission.ok) {
				accountSkipReasons.set(selected.index, admission.reason);
				exhaustionReason = "rate-limit";
				capabilityRejectionIsLatest = false;
				// Neither gate can change inside this loop -- nothing here refills the
				// bucket or closes a circuit -- and a pin has no other account to move
				// to, so re-selecting would burn the whole 16-iteration ceiling
				// re-deriving the identical verdict. (For a pin the bucket is bypassed
				// entirely, so the reason here is always circuit-open.) Unpinned
				// selection still continues -- there the next pass picks a DIFFERENT
				// account.
				if (isPinned) break;
				continue;
			}

			try {
			const refreshed = await ensureFreshAccessToken({
				accountManager,
				account: selected,
				family: context.family,
				model: context.model,
				now: state.now(),
				tokenRefreshSkewMs: state.tokenRefreshSkewMs,
				tokenInvalidationCooldownMs: state.tokenInvalidationCooldownMs,
			});
			// A credential reload may have published a replacement manager while this
			// request was awaiting refresh. Keep the refreshed account and its owner
			// together for every later mutation/persist; account indexes are local to
			// one manager and can shift when rows are removed or reordered.
			if (refreshed.accountManager !== accountManager && !(await adoptAccountManager(refreshed.accountManager))) return;
			if (!refreshed.ok) {
				refundConsumedPoolToken(selected);
				if (!refreshed.selectionRestart && refreshed.coordinationFailed) {
					writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, { error: {
						code: "refresh_coordination_unavailable",
						message: "OAuth refresh is blocked by local lease coordination. Check the refresh lease before retrying; do not reuse a possibly consumed token.",
					} });
					await usageRecorder.record({outcome: "failure", statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE, errorCode: "refresh_coordination_unavailable", account: selected});
					return;
				}
				if (refreshed.selectionRestart) {
					// The credential row vanished while refresh was in flight. The manager
					// swap above already cleared request-local attempt state; restart selection
					// without charging a transient auth failure to the replacement pool.
					exhaustionReason = "no-account";
					capabilityRejectionIsLatest = false;
					continue;
				}
				// No accountSkipReasons write here: ensureFreshAccessToken always
				// applies an auth cooldown before returning !ok, so the next
				// selection pass overwrites whatever this set with
				// cooling-down:auth-failure, the invalidated exit returns a 401
				// without reading the map at all, and the budget-boundary block
				// below already records "auth-failure" for a pin out of retries.
				exhaustionReason = "auth-failure";
				capabilityRejectionIsLatest = false;
				if (refreshed.invalidated) {
					// Refresh endpoint explicitly revoked the token. Stop cascade:
					// return auth error to client instead of rotating to the next account.
					state.sessionAffinityStore?.forgetSession(context.sessionKey);
					res.writeHead(HTTP_STATUS.UNAUTHORIZED, { "content-type": "application/json" });
					// Route through the shared builder so both invalidation exit paths stay
					// in lockstep — empty input yields { error: { message: <fallback>,
					// code: "token_invalidated" } }.
					res.end(buildTokenInvalidationBody(""));
					await usageRecorder.record({
						outcome: "failure",
						statusCode: HTTP_STATUS.UNAUTHORIZED,
						errorCode: "token_invalidated",
						account: selected,
					});
					return;
				}
				if (!refreshed.retryable) continue;
				transientAttempts += 1;
				transientExhaustionReason = "auth-failure";
				state.status.retries += 1;
				noteRotation();
				continue;
			}

			let pendingScopes = workspaceCandidates.get(refreshed.account.index);
			// Routes without model-catalog preparation still use the selected enabled workspace.
			if (!state.nativeOpenai || isImageRequest || isTranscribeRequest || isThreadGoalRequest || isSearchRequest || isRealtimeCallRequest) {
				pendingScopes = workspaceModelScopes(refreshed.account)
					.filter((scope) => scope.routable)
					.sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.bound) - Number(a.bound));
			}
   // A legacy row without any workspace identity still takes the missing-id
   // auth cooldown below; an explicitly disabled selected workspace must not.
   if (!state.nativeOpenai && !refreshed.account.workspaces?.length && !pendingScopes?.length) pendingScopes = undefined;
   // Revalidate enabled scopes after token refresh; never write a per-request choice to the account.
   const enabledScopes = new Set(workspaceModelScopes(refreshed.account).filter(s=>s.routable).map(s=>s.id));
   while(pendingScopes?.length && !enabledScopes.has(pendingScopes[0]?.id ?? "")) pendingScopes.shift();
   if (pendingScopes && !pendingScopes.length) {
    refundConsumedPoolToken(refreshed.account);
    accountSkipReasons.set(refreshed.account.index, "workspace-disabled");
    capabilityRejectionIsLatest = false;
    if (isPinned) break;
    continue;
   }
   const requestScope = pendingScopes?.[0];
   const accountId = requestScope?.accountId ?? resolveAccountId(refreshed.account, refreshed.accessToken);
			// Refresh can publish another manager/selection. Attribute all response
			// observations to the finalized serving workspace, not the pre-refresh one.
			const quotaScheduleKey = buildQuotaScheduleKey(refreshed.account, context.family, context.model, accountId ?? undefined);
			// Provider refresh may change the selected workspace after admission.
			// Recheck its actual bounds before dispatch, without claiming another
			// pool token or half-open circuit probe through a selection restart.
			if (isResponsesRequest && accountId) {
				const now = state.now();
				const familyDeadline = state.nativeOpenai || context.model === LUNA_RESERVE_MODEL ? 0 :
					quotaResetTime(refreshed.account, getQuotaKey(context.family), accountId);
				const modelDeadline = state.nativeOpenai ? 0 :
					quotaResetTime(refreshed.account, getQuotaKey(context.family, context.model), accountId);
				const deferral = getQuotaDeferral(refreshed.account, quotaScheduleKey, accountId);
				const deferred = context.model !== LUNA_RESERVE_MODEL && deferral.defer && deferral.waitMs > 0 &&
					(!state.nativeOpenai || deferral.accountFloorCrossed === true);
				if (Math.max(familyDeadline, modelDeadline) > now || deferred) {
					refundConsumedPoolToken(refreshed.account);
					accountSkipReasons.set(refreshed.account.index, "rate-limited");
					exhaustionReason = "rate-limit";
					capabilityRejectionIsLatest = false;
					if (deferred) {
						observeResetGenerations(refreshed.account, resetCreditState, requestScope?.id);
						accountManager.markRateLimitedWithReason(refreshed.account, deferral.waitMs,
							context.family, "quota", context.model, requestScope?.id, {workspaceId: accountId, ...deferralChronology(refreshed.account, requestScope?.id)});
						accountManager.saveToDiskDebounced();
					}
					attemptedIndexes.add(refreshed.account.index);
					if (isPinned) break;
					noteRotation();
					continue;
				}
			}
			if (!accountId) {
				refundConsumedPoolToken(refreshed.account);
				accountManager.recordFailure(refreshed.account, context.family, context.model);
				accountManager.markAccountCoolingDown(
					refreshed.account,
					DEFAULT_AUTH_FAILURE_COOLDOWN_MS,
					"auth-failure",
				);
				// Persist the cooldown like every other cooldown branch in this loop
				// (network-error, 429, server-error, 401). `coolingDownUntil`/
				// `cooldownReason` are serialized in the V3 snapshot, so without this
				// a restart inside the cooldown window loses it and immediately
				// re-selects the still-broken account.
				accountManager.saveToDiskDebounced();
				exhaustionReason = "auth-failure";
				capabilityRejectionIsLatest = false;
				transientAttempts += 1;
				transientExhaustionReason = "auth-failure";
				state.status.retries += 1;
				noteRotation();
				continue;
			}

			if (rejectedWorkspaces.has(accountId)) {
				// This workspace already rejected the model or setting for this request.
				refundConsumedPoolToken(refreshed.account);
				if (pendingScopes && pendingScopes.length > 1) {
					pendingScopes.shift();
					attemptedIndexes.delete(refreshed.account.index);
				} else {
					policyDecision?.blockedAccountIndexes.add(refreshed.account.index);
				}
				continue;
			}

			if (state.readNativeAccountStorage) {
				const readStorage = state.readNativeAccountStorage;
				const latestSnapshot = await withRuntimeCredentialLock(state.activeAccountManager, readStorage);
                const latest = latestSnapshot.storage;
                const retained = latestSnapshot.transientFailure && latestSnapshot.routingAvailable === true && (apiKeyClient || await nativeOAuth())
                    ? state.activeAccountManager.getAccountsSnapshot().find(item => item.recordId === refreshed.account.recordId)
                    : undefined;
				const disk = latest?.accounts.find(item => item.recordId && item.recordId === refreshed.account.recordId)
					?? latest?.accounts.find(item => item.accountId === refreshed.account.accountId && sanitizeEmail(item.email) === sanitizeEmail(refreshed.account.email)) ?? retained;
                const diskToken = (disk as { accessToken?: string } | undefined)?.accessToken ?? (disk as { access?: string } | undefined)?.access;
                const stillEligible = disk && disk.enabled !== false && !disk.authInvalidatedAt &&
                    workspaceModelScopes({...disk,index:refreshed.account.index,access:diskToken} as ManagedAccount)
                        .some(scope=>scope.routable && scope.accountId===accountId);

				if (!stillEligible) {
					writeJson(res, 503, {error:{code:"routing_configuration_changed",message:"Routing eligibility changed while preparing the request. Retry with the current configuration."}});
					return;
				}
			}
			if (isResponsesRequest && accountId) {
				const latestDeferral = getQuotaDeferral(refreshed.account, quotaScheduleKey, accountId);
				if (context.model !== LUNA_RESERVE_MODEL && latestDeferral.defer && latestDeferral.waitMs > 0 && (!state.nativeOpenai || latestDeferral.accountFloorCrossed === true)) {
					refundConsumedPoolToken(refreshed.account);
					accountSkipReasons.set(refreshed.account.index, "rate-limited");
					if (latestDeferral.accountFloorCrossed === true) accountManager.markRateLimitedWithReason(refreshed.account, latestDeferral.waitMs, context.family, "quota", context.model, requestScope?.id, requestScope?.accountId ? {workspaceId: requestScope.accountId} : undefined);
					if (latestDeferral.accountFloorCrossed === true) accountManager.saveToDiskDebounced();
					if (isPinned) break;
					continue;
				}
			}
			const accountIdentity = accountIdentityFromAccount(refreshed.account, state.now());
			recordLastRuntimeAccount(state.status, accountIdentity, accountId);
			// A credential/inventory reload can publish while this request is waiting
			// on upstream. Resolve response-derived health/auth mutations lazily onto
			// the latest owner so late transport/429/401/5xx/success state cannot land
			// only on a superseded manager. If the row vanished entirely, retain the
			// captured object for this request; there is no replacement row to penalize.
			const responseCredential = {
				access: refreshed.accessToken,
				refreshToken: refreshed.account.refreshToken,
			};
			const responseStateTarget = () =>
				resolveRuntimeRefreshTarget(accountManager, refreshed.account) ?? {
					accountManager,
					account: refreshed.account,
				};
			const responseAuthStateTarget = () => {
				const target = responseStateTarget();
				return target.account.access === responseCredential.access &&
					target.account.refreshToken === responseCredential.refreshToken
					? target
					: null;
			};

			// A rejection answers this request: a reset completed while it was in
			// flight is newer, and the fresh native read decides whether it applies.
			observeResetGenerations(refreshed.account, resetCreditState, modelScopeId("oauth", resolveAccountRecordId(refreshed.account), accountId));
			const dispatchedReceipts = {
				receipts: {
					resetReceiptGenerations: { ...refreshed.account.resetReceiptGenerations },
					resetReceiptIdentities: { ...refreshed.account.resetReceiptIdentities },
				},
				receiptReadFailed: resetCreditState === null,
			};
			const outboundHeaders = createOutboundHeaders(
				context.headers,
				refreshed.account,
				refreshed.accessToken,
				accountId,
			);

			let upstream: Response;
			// Abort the in-flight upstream fetch when the client disconnects
			// before headers arrive. Image generation holds upstream capacity
			// for the full fetch timeout, so a caller that goes away right
			// after sending must not leave that work running. `forwardStreamingResponse`
			// already cancels the stream once headers are written; this covers
			// the pre-header window instead. `writableEnded` distinguishes a
			// premature close from the clean `res.end()` that ends every request.
			//
			// The listener is removed in `finally` once the fetch settles. Without
			// that, every retry above the 10-listener default threshold that reaches
			// this fetch leaks another one-shot `close` handler onto the same `res`,
			// emitting `MaxListenersExceededWarning` when `retryAllAccountsMaxRetries`
			// is high and the account pool is large.
			const fetchAbortController = new AbortController();
			const onClientClose = () => {
				if (!res.writableEnded) fetchAbortController.abort();
			};
			try {
				state.status.upstreamRequests += 1;
				res.once("close", onClientClose);
				const upstreamRequestInit: RequestInit = {
					method: context.method,
					headers: outboundHeaders,
					signal: fetchAbortController.signal,
					// Redirect pinning: never follow an upstream redirect — a 3xx from
					// a compromised or misconfigured endpoint would re-send the
					// managed Bearer token to an arbitrary host. Matches the model
					// catalog fetch above.
					redirect: "error",
				};
				if (context.method === "POST") {
					upstreamRequestInit.body = context.body;
					// A native collaboration child can inherit its parent's program. Use
					// only the serving workspace's advertised programs for this attempt.
					const metadata = parsedResponsesBody?.client_metadata;
					const child = incomingHeaders.get("x-openai-subagent") === "collab_spawn" ||
						(isRecord(metadata) && metadata["x-openai-subagent"] === "collab_spawn");
					if (
						isResponsesRequest && child && requestScope && requestModelCatalog && context.model &&
						isRecord(parsedResponsesBody?.access_programs) && parsedResponsesBody.access_programs.cyber === "daybreak_red"
					) {
						const programs = requestModelCatalog.programsForRouting(requestScope.id, context.model, "cyber");
						if (programs.includes("daybreak_blue") && !programs.includes("daybreak_red")) {
							const payload = context.body === requestBody ? parsedResponsesBody : parseRequestBody(context.body);
							if (payload && isRecord(payload.access_programs)) {
								upstreamRequestInit.body = Buffer.from(JSON.stringify({
									...payload,
									access_programs: { ...payload.access_programs, cyber: "daybreak_blue" },
								}));
							}
						}
					}
				}
				const fetchTimeoutMs = isImageRequest
					? Math.max(state.fetchTimeoutMs, 300_000)
					: state.fetchTimeoutMs;
				if (isResponsesRequest || isImageRequest) recordRuntimeInferenceRequest(inferenceAccountKey(refreshed.account), state.now());
				probeDispatched = true;
				upstream = await withTimeout(
					state.fetchImpl(upstreamUrl, upstreamRequestInit),
					fetchTimeoutMs,
					() => fetchAbortController.abort(),
					`upstream fetch timed out after ${fetchTimeoutMs}ms`,
				);
			} catch (error) {
                if (clientGone() || (error instanceof ClientCancellationError)) {
                    refundConsumedPoolToken(refreshed.account);
                    if (!res.destroyed) res.destroy();
                    return;
                }
				// errors-logging-08: a custom fetchImpl, a proxy agent, or an undici
				// cause chain can embed the request URL or credential material in the
				// raw message, so mask before it reaches any state.status consumer.
				const transportError = maskString(
					error instanceof Error ? error.message : String(error),
				);
				state.status.lastError = transportError;
				// errors-logging-01: give the failure a structured, trace-correlated
				// line instead of only a last-write-wins status string. Nothing else
				// on this path reaches proxyLog, because the request does not throw.
				proxyLog.error("upstream transport failure", {
					traceId,
					code: "codex_runtime_rotation_transport_error",
					error: transportError,
				});
				refundConsumedPoolToken(refreshed.account);
				// A redirect rejection is upstream configuration, not a transport
				// outage or an account-health signal: the 3xx arrived (so the path
				// works and no generation started), the Bearer token never reached
				// the redirect target, and every managed account would hit the
				// same redirect — cooling + rotating here would drain the pool on
				// one endpoint fault. This also covers the WebSocket httpFetch
				// fallback: SocketSession preserves init, so a refused-upgrade
				// turn on API/ZDR/PSP credentials can reject this way. Fail the
				// request in place and leave account state untouched.
				if (isRedirectRejection(error)) {
					writeJson(res, 502, {
						error: {
							code: "upstream_redirect_rejected",
							message:
								"Upstream endpoint attempted a redirect; redirects are never followed.",
						},
					});
					await usageRecorder.record({
						outcome: "failure",
						statusCode: 502,
						errorCode: "upstream_redirect_rejected",
						account: refreshed.account,
					});
					return;
				}
				// A timeout may occur after generation; do not retry within this request.
				// A realtime call may already exist upstream; never create a second one.
				// A web search outage is not a reason to cool inference accounts.
				const skipResponsesReplay = isResponsesRequest && (
					context.body.byteLength > MAX_UPSTREAM_WEBSOCKET_REQUEST_BYTES ||
					[error, error instanceof Error ? error.cause : undefined]
						.some((cause) => isRecord(cause) && cause.code === "UND_ERR_INVALID_ARG")
				);
				const operation = isImageRequest ? ["image", "Image"]
					: isTranscribeRequest ? ["transcribe", "Transcription"]
					: isRealtimeCallRequest ? ["realtime", "Realtime call"]
					: isSearchRequest ? ["search", "Web search"]
					: skipResponsesReplay ? ["responses", "Responses"]
					: undefined;
				if (operation) {
					const [name, label] = operation;
					const errorCode = `${name}_upstream_transport_error`;
					writeJson(res, 502, {
						error: {
							code: errorCode,
							message: `${label} upstream transport failed; not retried by the proxy.`,
						},
					});
					await usageRecorder.record({
						outcome: "failure", statusCode: 502,
						errorCode, account: refreshed.account,
					});
					return;
				}
				// A pre-header transport exception is a property of the network path,
				// not of this account's credentials or quota, so it must NOT feed the
				// account's circuit breaker / health tracker: that is what would
				// otherwise retire a healthy account for an outage it did not cause.
				// See #677.
				//
				// The short timed cooldown IS still applied. It is self-healing, it
				// keeps an account whose upstream hangs from stalling 1/N of every
				// later request for the full fetch timeout, and it is what gives the
				// exhaustion 503 a non-zero `retry_after_ms` to back the client off
				// with (`getMinWaitTimeForFamily` returns 0 while any account is
				// still selectable).
				const transportState = responseStateTarget();
				transportState.accountManager.markAccountCoolingDown(
					transportState.account,
					state.networkErrorCooldownMs,
					"network-error",
				);
				transportState.accountManager.saveToDiskDebounced();
				accountSkipReasons.set(refreshed.account.index, "network-error");
				exhaustionReason = "network-error";
				capabilityRejectionIsLatest = false;
				transientAttempts += 1;
				transientExhaustionReason = "network-error";
				state.status.retries += 1;
				noteRotation();
				continue;
			} finally {
				res.off("close", onClientClose);
			}
			reconcileManualSelection();
			const observeQuota = (snapshot: QuotaSchedulerSnapshot, planType?: string): void => {
				const previous = requestScope ? quotaForScope(refreshed.account, requestScope) : undefined;
				const merged = mergeQuotaSchedulerSnapshotWindows(previous ?? undefined, snapshot);
				state.preemptiveQuotaScheduler.update(quotaScheduleKey, merged);
				state.preemptiveQuotaScheduler.updateOrdinaryQuota(buildOrdinaryQuotaKey(refreshed.account, accountId), snapshot);
				if (state.nativeOpenai && requestScope && isResponsesRequest) {
					const observations = state.subscriptionQuotaObservations ??= new Map();
					const key = JSON.stringify([requestScope.id, context.model]);
					if (observations.size >= 1000 && !observations.has(key)) observations.delete(observations.keys().next().value ?? "");
					observations.set(key, { ...merged, model: context.model ?? "unknown", planType: planType ?? previous?.planType,
      ...(snapshot.status === 200 && hasFreshOrdinaryUsagePermission(previous,state.now()) ? {ordinaryUsageAllowed:true,ordinaryUsageCheckedAt:previous?.ordinaryUsageCheckedAt ?? previous?.updatedAt} : {}),
     });
				}
			};
			const quotaSnapshot = readQuotaSchedulerSnapshot(upstream.headers, upstream.status, state.now());
			if (quotaSnapshot && !isTranscribeRequest && context.model !== LUNA_RESERVE_MODEL) {
				observeQuota(quotaSnapshot, upstream.headers.get("x-codex-plan-type") ?? undefined);
			}

			if (isResponsesRequest && context.model && [400,403,404].includes(upstream.status)) {
    const errorBody = await readErrorBody(upstream,state.streamStallTimeoutMs,65536);
    let data:unknown;try {data=JSON.parse(errorBody);}catch {data=null;}
    // Learning and rotating on capability rejections is native-only; other
    // proxies forward the upstream 4xx as they always have.
    const failure=state.nativeOpenai ? classifyCapabilityFailure(upstream.status,data) : null;
    upstream=new Response(errorBody,{status:upstream.status,headers:upstream.headers});
    if(failure){
     // A capability 400/403/404 says nothing about account health. Hand back
     // a half-open circuit probe so the next request on this account can run.
     releaseUnusedProbe?.();
     lastCapabilityRejection={status:upstream.status,body:errorBody,headers:responseHeadersForClient(upstream.headers),account:refreshed.account};
     const body=parseRequestBody(context.body);
     const effort=toCatalogReasoningEffort(isRecord(body?.reasoning)&&typeof body.reasoning.effort==="string"?body.reasoning.effort:undefined);
     const tier=typeof body?.service_tier==="string"?body.service_tier:undefined;
     (state.capabilityFailures??=new RuntimeCapabilityFailures(state.now)).record(requestScope?.id ?? catalogAccountKey(refreshed.account),context.model,failure,effort,tier);
     rejectedWorkspaces.add(accountId);capabilityRejectionIsLatest=true;
     // A rejected persistent turn is not worth another account: no catalog
     // serves it yet, so rotating would only repeat the same 400 on every
     // workspace. Hand the upstream error straight back.
     if(failure==="effort"&&isPersistentReasoningEffort(effort)){
      refundConsumedPoolToken(refreshed.account);
      await forwardCapabilityRejection(lastCapabilityRejection);
      return;
     }
     if(pendingScopes && pendingScopes.length>1){
      pendingScopes.shift();attemptedIndexes.delete(refreshed.account.index);refundConsumedPoolToken(refreshed.account);state.status.retries++;continue;
     }
     policyDecision?.blockedAccountIndexes.add(refreshed.account.index);
     refundConsumedPoolToken(refreshed.account);
     if(!isPinned){state.status.retries++;noteRotation();continue;}
     writeJson(res,upstream.status,{error:{code:"pinned_model_capability_rejected",message:"The pinned account rejected this model or setting; no other account was used."}});
     await usageRecorder.record({outcome:"failure",statusCode:upstream.status,errorCode:"pinned_model_capability_rejected",account:refreshed.account});
     return;
    }
   }
			if (upstream.status === HTTP_STATUS.TOO_MANY_REQUESTS) {
				const bodyText = await readErrorBody(upstream, state.streamStallTimeoutMs);
				// Web search and voice limits belong to those endpoints. Rate-limiting
				// the shared `codex` family would take the account out of the
				// Responses pool, and replaying would only spread the limit across
				// every account. A rejected call creation also never created a call.
				if (isSearchRequest || isRealtimeCallRequest) {
					res.writeHead(upstream.status, responseHeadersForClient(upstream.headers));
					res.end(bodyText);
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode:
							extractErrorCodeFromBody(bodyText) ??
							(isSearchRequest ? "search_rate_limited" : "realtime_rate_limited"),
						account: refreshed.account,
					});
					return;
				}
				if (isTranscribeRequest) {
					const now = state.now();
					const retryAfterMs =
						parseRetryAfterHeaderMs(upstream.headers, now) ??
						parseRetryAfterBodyMs(bodyText, now) ??
						60_000;
					for (const [recordId, until] of state.transcriptionRateLimitUntilByRecordId) {
						if (until <= now) state.transcriptionRateLimitUntilByRecordId.delete(recordId);
					}
					if (refreshed.account.recordId) {
						const boundedDelayMs = Math.min(
							MAX_RATE_LIMIT_DELAY_MS,
							Math.max(1_000, Math.floor(retryAfterMs)),
						);
						const existingUntil = state.transcriptionRateLimitUntilByRecordId.get(
							refreshed.account.recordId,
						) ?? 0;
						state.transcriptionRateLimitUntilByRecordId.set(
							refreshed.account.recordId,
							Math.max(existingUntil, now + boundedDelayMs),
						);
					}
					res.writeHead(upstream.status, responseHeadersForClient(upstream.headers));
					res.end(bodyText);
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode: extractErrorCodeFromBody(bodyText) ?? "transcribe_rate_limited",
						account: refreshed.account,
					});
					return;
				}
				// Keep the upstream HINT separate from the 60s fallback. Passing the
				// synthesized default into the capacity wait would make every
				// hint-less capacity 429 sleep a full minute and leave the 2s/5s/15s
				// backoff table dead on this path.
				const retryAfterHintMs =
					parseRetryAfterHeaderMs(upstream.headers, state.now()) ??
					parseRetryAfterBodyMs(bodyText, state.now());
				const retryAfterMs = retryAfterHintMs ?? 60_000;
				// Reading the body awaited I/O; a switch may have landed meanwhile.
				reconcileManualSelection();
				// A capacity 429 is not this account's quota. Marking it rate
				// limited would take a healthy account out of the pool for the
				// retry-after window on an outage that affects every account.
				const modelAtCapacity = isModelAtCapacityError(upstream.status, bodyText);
				const subscriptionQuotaExceeded = isSubscriptionQuota429(upstream.status, bodyText);
				if (modelAtCapacity) {
					const outcome = await waitOutModelCapacity(
						retryAfterHintMs,
						refreshed.account,
					);
					if (outcome === "client-gone") {
						await usageRecorder.record({
							outcome: "failure",
							statusCode: upstream.status,
							errorCode: "client_disconnected_during_capacity_wait",
							account: refreshed.account,
						});
						return;
					}
					if (outcome === "retry") continue;
				}

                if (state.nativeOpenai && isResponsesRequest && requestScope && context.model !== LUNA_RESERVE_MODEL && subscriptionQuotaExceeded && !modelAtCapacity) {
                    // A body-only quota rejection is newer evidence than an earlier
                    // native permission. Record no invented quota percentage or permission.
                    // An older in-flight success cannot clear this hint; newer native
                    // permission checks or its bounded lifetime invalidate it during recovery.
                    const rejections=state.subscriptionQuotaRejections??=new Map();
                    const key=JSON.stringify([requestScope.id,context.model]);
                    if(rejections.size>=1000&&!rejections.has(key))rejections.delete(rejections.keys().next().value??"");
                    rejections.set(key,{key:requestScope.id,accountId:requestScope.accountId,observedAt:state.now()});
                }
				if (context.model !== LUNA_RESERVE_MODEL && subscriptionQuotaExceeded) {
					state.preemptiveQuotaScheduler.markRateLimited(
						quotaScheduleKey,
						retryAfterMs,
						state.now(),
					);
				}
				// Every 429 still drains this account for its retry window, but only an
				// explicit subscription-usage signal is persisted as quota exhaustion.
				const rateLimitState = responseStateTarget();
				const rejectionScopeId = modelScopeId("oauth", resolveAccountRecordId(rateLimitState.account), accountId);
				rateLimitState.accountManager.recordRateLimit(rateLimitState.account, context.family, context.model);
				rateLimitState.accountManager.markRateLimitedWithReason(
					rateLimitState.account,
					retryAfterMs,
					context.family,
					subscriptionQuotaExceeded ? "quota" : "unknown",
					context.model,
					rejectionScopeId,
					{ workspaceId: accountId, ...dispatchedReceipts },
				);
				ownRejections.set(refreshed.account.index, getRateLimitObservationKey(context.family, rejectionScopeId));
				if (
					subscriptionQuotaExceeded &&
					(context.model === "gpt-6-luna" || context.model === "gpt-5.6-luna")
				) {
					const confirmedKey = workspaceQuotaKey(confirmedQuotaExhaustionKey(context.family, context.model), accountId);
					const confirmedResetAt =
						state.now() +
						Math.min(Math.max(0, Math.floor(retryAfterMs)), RATE_LIMIT_CACHE_TTL_MS);
					rateLimitState.account.rateLimitResetTimes[confirmedKey] = Math.max(
						rateLimitState.account.rateLimitResetTimes[confirmedKey] ?? 0,
						confirmedResetAt,
					);
				}
				rateLimitState.accountManager.saveToDiskDebounced();
				if (!modelAtCapacity && subscriptionQuotaExceeded && switchRequestToLunaReserve(context)) {
					usageRecorder = createUsageRecorderForModel(context.model);
					if (runtimePolicyState) {
						try {
							const reservePolicy = await evaluateRuntimePolicy({ state: runtimePolicyState, accounts: accountManager.getAccountsSnapshot(), model: context.model, now: state.now() });
							policyDecision = reservePolicy;
							mutateRuntimeObservabilitySnapshot((snapshot) => { snapshot.policyBlockedIndexes = [...reservePolicy.blockedAccountIndexes]; snapshot.policyBlockedReasons = Object.fromEntries([...reservePolicy.blockedAccountIndexes].map((index) => [String(index), "policy-blocked"])); });
							if (!reservePolicy.allowed) {
								await usageRecorder.record({ outcome: "blocked", statusCode: reservePolicy.statusCode, errorCode: reservePolicy.errorCode });
								writeJson(res, reservePolicy.statusCode, { error: { message: "Runtime policy blocked Luna Reserve fallback.", code: reservePolicy.errorCode ?? "policy_blocked", reasons: reservePolicy.reasons } }); return;
							}
						} catch {
							await usageRecorder.record({ outcome: "failure", statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE, errorCode: "runtime_policy_unavailable" });
							writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, { error: { message: "Runtime policy could not be loaded for Luna Reserve fallback.", code: "runtime_policy_unavailable" } }); return;
						}
					}
					attemptedIndexes.clear(); accountSkipReasons.clear(); rejectedWorkspaces.clear();
					await rebuildReserveWorkspaceCandidates();
					state.status.lunaReserveFallbacks = (state.status.lunaReserveFallbacks ?? 0) + 1;
					mutateRuntimeObservabilitySnapshot((snapshot) => { snapshot.lunaReserveFallbacks = (snapshot.lunaReserveFallbacks ?? 0) + 1; });
					proxyLog.info("ordinary Luna quota exhausted; retrying with Luna Reserve", {
						traceId,
						pinned: isPinned,
					});
					capabilityRejectionIsLatest = false;
					exhaustionReason = "no-account";
					state.status.retries += 1;
					continue;
				}
				exhaustionReason = "rate-limit";
				capabilityRejectionIsLatest = false;
				// Account-local throttles are bounded by distinct accounts/workspaces.
				// They must not spend the network/server budget before a usable sibling.
				// Pins and model-wide capacity failures retain the transient bound.
				if (isPinned || modelAtCapacity) transientAttempts += 1;
				transientExhaustionReason = "rate-limit";
				state.status.retries += 1;
				noteRotation();
				continue;
			}

			if (upstream.status === 402 || upstream.status === HTTP_STATUS.FORBIDDEN) {
				const bodyText = await readErrorBody(upstream, state.streamStallTimeoutMs);
				const errorCode = extractErrorCodeFromBody(bodyText);
				if (isWorkspaceDisabledError(upstream.status, errorCode, bodyText)) {
     if(requestScope?.storedWorkspaceId !== undefined) {
      const workspaceState = responseStateTarget();
      if(workspaceState.accountManager.disableWorkspace(workspaceState.account,requestScope.storedWorkspaceId)) workspaceState.accountManager.saveToDiskDebounced();
      pendingScopes?.shift();
      refundConsumedPoolToken(refreshed.account);
      if(pendingScopes?.length) attemptedIndexes.delete(refreshed.account.index);
      else policyDecision?.blockedAccountIndexes.add(refreshed.account.index);
      state.status.retries++;noteRotation();continue;
     }
					const disabledState = responseStateTarget();
					const accountWasEnabled = disabledState.account.enabled !== false;
					refundConsumedPoolToken(refreshed.account);
					if (accountWasEnabled) {
						disabledState.accountManager.recordFailure(
							disabledState.account,
							context.family,
							context.model,
						);
						disabledState.accountManager.setAccountEnabled(disabledState.account.index, false);
						disabledState.accountManager.saveToDiskDebounced();
					}
					state.sessionAffinityStore?.forgetSession(context.sessionKey);
					exhaustionReason = "deactivated";
					capabilityRejectionIsLatest = false;
					state.status.retries += 1;
					noteRotation();
					continue;
				}

				if (isThreadGoalRequest && isThreadGoalFallbackStatus(upstream.status)) {
					const parsedGoalBody = parseRequestBody(context.body);
					const fallbackKey = context.sessionKey;
					const goal =
						typeof parsedGoalBody?.goal === "string" ? parsedGoalBody.goal : null;
					if (!fallbackKey) {
						if (context.upstreamPath.endsWith("/get")) {
							writeJson(res, HTTP_STATUS.OK, { goal: null });
							await usageRecorder.record({
								outcome: "failure",
								statusCode: upstream.status,
								errorCode: "thread_goal_session_key_required",
								account: refreshed.account,
							});
							return;
						}
						await usageRecorder.record({
							outcome: "failure",
							statusCode: HTTP_STATUS.BAD_REQUEST,
							errorCode: "thread_goal_session_key_required",
							account: refreshed.account,
						});
						writeJson(res, HTTP_STATUS.BAD_REQUEST, {
							error: {
								message:
									"Thread goal fallback requires a thread_id, threadId, or session header.",
								code: "thread_goal_session_key_required",
							},
						});
						return;
					}
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode: "thread_goal_upstream_blocked",
						account: refreshed.account,
					});
					if (context.upstreamPath.endsWith("/set")) {
						setThreadGoalFallback(state.threadGoalFallbacks, fallbackKey, goal);
						writeJson(res, HTTP_STATUS.OK, { ok: true, goal });
						return;
					}
					writeJson(res, HTTP_STATUS.OK, {
						goal: getThreadGoalFallback(state.threadGoalFallbacks, fallbackKey),
					});
					return;
				}

				if (isThreadGoalRequest && context.upstreamPath.endsWith("/get")) {
					writeJson(res, HTTP_STATUS.OK, { goal: null });
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode,
						account: refreshed.account,
					});
					return;
				}
				res.writeHead(upstream.status, responseHeadersForClient(upstream.headers));
				res.end(bodyText);
				await usageRecorder.record({
					outcome: "failure",
					statusCode: upstream.status,
					errorCode,
					account: refreshed.account,
				});
				return;
			}

			if (upstream.status === HTTP_STATUS.UNAUTHORIZED) {
				const bodyText = await readErrorBody(upstream, state.streamStallTimeoutMs);
				refundConsumedPoolToken(refreshed.account);
				const authState = responseAuthStateTarget();
				if (authState && !isTranscribeRequest) {
					authState.accountManager.recordFailure(authState.account, context.family, context.model);
				}
				if (isTokenInvalidationError(bodyText)) {
					// The upstream explicitly revoked this OAuth token. Applying a long
					// cooldown prevents cascade invalidation: rapidly presenting each
					// account's token from the same IP triggers OpenAI's anti-abuse
					// detection and invalidates them in sequence. Return the 401 directly
					// rather than rotating so the client can prompt for re-login.
					if (authState) {
						authState.accountManager.markAuthInvalidated(
							authState.account,
							extractErrorCodeFromBody(bodyText) ?? "token_invalidated",
						);
						applyMonotonicAuthCooldown(
							authState.accountManager,
							authState.account,
							state.tokenInvalidationCooldownMs,
						);
						// The invalidation marker must be durable before returning the 401.
						// A delayed save would allow a proxy restart to reload and route the
						// revoked account again.
						await authState.accountManager.saveToDisk();
					}
					state.sessionAffinityStore?.forgetSession(context.sessionKey);
					// Emit the same machine-readable shape as the refresh-failure path
					// (code: "token_invalidated") instead of forwarding the raw upstream
					// body, so the client contract is consistent across both vectors.
					const clientHeaders = responseHeadersForClient(upstream.headers);
					clientHeaders["content-type"] = "application/json";
					res.writeHead(upstream.status, clientHeaders);
					res.end(buildTokenInvalidationBody(bodyText));
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode: "token_invalidated",
						account: refreshed.account,
					});
					return;
				}
				if (isTranscribeRequest) {
					res.writeHead(upstream.status, responseHeadersForClient(upstream.headers));
					res.end(bodyText);
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode: extractErrorCodeFromBody(bodyText) ?? "transcribe_unauthorized",
						account: refreshed.account,
					});
					return;
				}
				if (authState) {
					applyMonotonicAuthCooldown(
						authState.accountManager,
						authState.account,
						DEFAULT_AUTH_FAILURE_COOLDOWN_MS,
					);
					authState.accountManager.saveToDiskDebounced();
				}
				exhaustionReason = "auth-failure";
				capabilityRejectionIsLatest = false;
				transientAttempts += 1;
				transientExhaustionReason = "auth-failure";
				state.status.retries += 1;
				noteRotation();
				continue;
			}

			// Dictation audio may already have been accepted before any error response.
			// Do not replay it across accounts or let its endpoint-specific status
			// mutate Codex inference health/quota state. Explicit token invalidation
			// and workspace-disable handling above remain account-wide signals.
			if (isTranscribeRequest && upstream.status >= 400) {
				const forwarded = await forwardStreamingResponse(
					upstream, res, state.status, () => undefined, state.streamStallTimeoutMs,
				);
				await usageRecorder.record({
					outcome: "failure", statusCode: upstream.status,
					errorCode: forwarded ? "transcribe_upstream_error" : "stream_forward_failed",
					account: refreshed.account,
				});
				return;
			}

			// Forward image validation/moderation/5xx errors without cross-account replay.
			// Explicit 429 quota and 401 auth handling above still use the existing pool.
			// Web search errors pass through the same way: a search outage is not an
			// inference failure and must not cool down the account for Responses.
			// Realtime eligibility/validation errors are the voice endpoint's answer,
			// not an account-health signal, and a call is not replayed elsewhere.
			if ((isImageRequest || isSearchRequest || isRealtimeCallRequest) && upstream.status >= 400) {
				const forwarded = await forwardStreamingResponse(
					upstream, res, state.status, () => undefined, state.streamStallTimeoutMs,
				);
				const operation = isImageRequest ? "image" : isSearchRequest ? "search" : "realtime";
				await usageRecorder.record({
					outcome: "failure", statusCode: upstream.status,
					errorCode: forwarded ? `${operation}_upstream_error` : "stream_forward_failed",
					account: refreshed.account,
				});
				return;
			}
			if (upstream.status >= 500) {
				const bodyText = await readErrorBody(
					upstream,
					state.streamStallTimeoutMs,
				);
				// A capacity 5xx is upstream load, not a broken account, so it
				// must not cool the account down or count against the pool.
				if (isModelAtCapacityError(upstream.status, bodyText)) {
					const outcome = await waitOutModelCapacity(
						parseRetryAfterHeaderMs(upstream.headers, state.now()),
						refreshed.account,
					);
					if (outcome === "client-gone") {
						await usageRecorder.record({
							outcome: "failure",
							statusCode: upstream.status,
							errorCode: "client_disconnected_during_capacity_wait",
							account: refreshed.account,
						});
						return;
					}
					if (outcome === "retry") continue;
				}
				refundConsumedPoolToken(refreshed.account);
				const serverState = responseStateTarget();
				serverState.accountManager.recordFailure(serverState.account, context.family, context.model);
				serverState.accountManager.markAccountCoolingDown(
					serverState.account,
					state.serverErrorCooldownMs,
					"server-error",
				);
				serverState.accountManager.saveToDiskDebounced();
				exhaustionReason = "server-error";
				capabilityRejectionIsLatest = false;
				transientAttempts += 1;
				transientExhaustionReason = "server-error";
				state.status.retries += 1;
				noteRotation();
				continue;
			}

			if (isThreadGoalRequest && upstream.status >= 400) {
				if (context.upstreamPath.endsWith("/get")) {
					writeJson(res, HTTP_STATUS.OK, { goal: null });
					await usageRecorder.record({
						outcome: "failure",
						statusCode: upstream.status,
						errorCode: "thread_goal_upstream_error",
						account: refreshed.account,
					});
					return;
				}
				const forwarded = await forwardStreamingResponse(
					upstream,
					res,
					state.status,
					() => undefined,
					state.streamStallTimeoutMs,
				);
				await usageRecorder.record({
					outcome: "failure",
					statusCode: upstream.status,
					errorCode: forwarded ? "thread_goal_upstream_error" : "stream_forward_failed",
					account: refreshed.account,
				});
				return;
			}

			// A successful request proves the account is usable, so clear any
			// stale runtime skip reason persisted for it on a prior pool
			// exhaustion. Without this the overlay reason (e.g. "token-exhausted",
			// "rate-limited") lingers on disk until an explicit runtime reset and
			// the forecast keeps reporting this working account as unavailable.
			// No-op when no reason is recorded, so the hot path stays write-free.
			if (!isTranscribeRequest) {
				const quotaDeferral = getQuotaDeferral(refreshed.account, quotaScheduleKey, accountId);
				const nearExhaustionWaitMs =
					(context.model === LUNA_RESERVE_MODEL || (quotaDeferral.accountFloorCrossed !== true && state.nativeOpenai && requestScope && hasFreshOrdinaryUsagePermission(quotaForScope(refreshed.account,requestScope),state.now())))
						? 0
						: quotaDeferral.defer
							? quotaDeferral.waitMs
							: 0;
				if (nearExhaustionWaitMs > 0) {
					const quotaState = responseStateTarget();
					const rejectionScopeId = modelScopeId("oauth", resolveAccountRecordId(quotaState.account), accountId);
					quotaState.accountManager.markRateLimitedWithReason(
						quotaState.account,
						nearExhaustionWaitMs,
						context.family,
						"quota",
						context.model,
						rejectionScopeId,
						{ workspaceId: accountId, ...dispatchedReceipts },
					);
					state.sessionAffinityStore?.forgetSession(context.sessionKey);
					quotaState.accountManager.saveToDiskDebounced();
				} else {
					state.sessionAffinityStore?.remember(
						context.sessionKey,
						refreshed.account.index,
						state.now(),
					);
					if (refreshed.account.index !== state.lastGlobalAccountIndex) {
						state.lastGlobalAccountIndex = refreshed.account.index;
					}
					state.lastGlobalSwitchAt = state.now();
				}
				await persistRuntimeActiveAccount(
					accountManager,
					refreshed.account,
					context.family,
					isPinned && refreshed.account.index === pinnedIndex,
					state.schedulingStrategy,
					state.nativeOpenai,
				);
			}

			// Recover the upstream token counts as the body streams past. Without
			// them every ledger row lands with all-zero tokens and a zero cost, so
			// evaluateBudgetGuard compares `0 >= limit` for maxTokens/maxCostUsd
			// and those caps never fire — `budget set --cost 50` would allow
			// unlimited spend, with only --requests actually enforced.
			// Record the creating account before the answer reaches Codex, which
			// joins the call's sideband socket as soon as it reads the Location.
			if (isRealtimeCallRequest && upstream.ok) {
				const callId = parseRealtimeCallId(upstream.headers.get("location"));
				if (callId) {
					state.realtimeCalls.remember(callId, {
						accessToken: refreshed.accessToken,
						accountId,
						accountIndex: refreshed.account.index,
					});
				}
			}
			const usageScanner = createUsageStreamScanner({
				contentType: upstream.headers.get("content-type"),
				onEvent: (event) => {
					responseOutcome.observe(event);
					if (isTranscribeRequest || context.model === LUNA_RESERVE_MODEL) return;
					const snapshot = readSubscriptionQuotaEvent(event, state.now());
					if (!snapshot) return;
					observeQuota(snapshot, snapshot.planType);
                    const deferral = getQuotaDeferral(refreshed.account, quotaScheduleKey, accountId);
                    const nativeStreamPermission = state.nativeOpenai && requestScope &&
                        hasFreshOrdinaryUsagePermission(quotaForScope(refreshed.account, requestScope), state.now());
                    if (deferral.defer && (!nativeStreamPermission || deferral.accountFloorCrossed === true)) {
                        const target = responseStateTarget();
                        const scopeId = modelScopeId("oauth", resolveAccountRecordId(target.account), accountId);
                        target.accountManager.markRateLimitedWithReason(target.account, deferral.waitMs,
                            context.family, "quota", context.model, scopeId,
                            {workspaceId: accountId, ...dispatchedReceipts});
                        target.accountManager.saveToDiskDebounced();
                    }
					state.status.streamQuotaUpdates = (state.status.streamQuotaUpdates ?? 0) + 1;
					state.status.lastStreamQuotaUpdateAt = snapshot.updatedAt;
				},
			});
			const responseOutcome = new ResponseOutcome(() => isResponsesRequest && usageScanner.isSse());
			let streamErrored = false;
			const forwarded = await forwardStreamingResponse(
				upstream,
				res,
				state.status,
				() => {
					streamErrored = true;
					if (isTranscribeRequest) return;
					// Deliberately NOT the pre-header transport policy above,
					// which skips recordFailure (#677). By this point the
					// upstream accepted the request and began responding, so a
					// broken stream is a signal about THIS account's session
					// (upstream tearing it down) rather than about the shared
					// network path, and it should still credit the breaker.
					const streamState = responseStateTarget();
					streamState.accountManager.recordFailure(
						streamState.account,
						context.family,
						context.model,
					);
					streamState.accountManager.markAccountCoolingDown(
						streamState.account,
						state.networkErrorCooldownMs,
						"network-error",
					);
					state.sessionAffinityStore?.forgetSession(context.sessionKey);
					streamState.accountManager.saveToDiskDebounced();
				},
				responseStreamStallTimeoutMs,
				usageScanner.push,
				{...(budgetAdvisory.level === "soft" ? buildContextBudgetHeaders(budgetAdvisory) : {}),...(state.catalogEtag ? {"x-models-etag":state.catalogEtag} : {})},
				() => {usageScanner.result();return responseOutcome.finish();},
			);
			// The client went away mid-stream: no upstream error, and the response was
			// neither completed nor failed. That says nothing about the account.
			const clientDisconnected = !forwarded && !streamErrored && !res.writableEnded;
			if (forwarded && upstream.ok) {
				if (isTranscribeRequest && refreshed.account.recordId) {
					const until = state.transcriptionRateLimitUntilByRecordId.get(refreshed.account.recordId);
					if (typeof until === "number" && until <= state.now()) {
						state.transcriptionRateLimitUntilByRecordId.delete(refreshed.account.recordId);
					}
				}
				if (!isTranscribeRequest) {
					const successState = responseStateTarget();
					successState.accountManager.recordSuccess(successState.account, context.family, context.model);
					recordRuntimeAccountRecovery(successState.account.index);
				}
			} else if (!clientDisconnected) {
				state.sessionAffinityStore?.forgetSession(context.sessionKey);
				const rejection = classifyCapabilityFailure(400, responseOutcome.rejection);
				if (rejection && context.model) {
					const body = parseRequestBody(context.body);
					const effort = toCatalogReasoningEffort(isRecord(body?.reasoning) && typeof body.reasoning.effort === "string" ? body.reasoning.effort : undefined);
					const tier = typeof body?.service_tier === "string" ? body.service_tier : undefined;
					const scope = workspaceModelScopes(refreshed.account).find(item => item.accountId === accountId);
					(state.capabilityFailures ??= new RuntimeCapabilityFailures(state.now)).record(scope?.id ?? catalogAccountKey(refreshed.account), context.model, rejection, effort, tier);
				}
			}
			// A stream that broke mid-flight still bills for whatever the upstream
			// reported before the break, so record the counts on both outcomes.
			const usageTokens = usageScanner.result();
			// Responses is mostly stateless (store=false): each successful turn's
			// input_tokens reflects the full conversation resent this call, so it
			// doubles as a live read of the session's current context size. Record
			// it even on a broken stream, matching the ledger's own choice above —
			// the tokens upstream billed for were still resent as full context.
			//
			// input + output, NOT total: `usageTokens.totalTokens` is the
			// provider's `total_tokens`, which also counts `reasoning_tokens`.
			// Reasoning is not carried into the next turn's input, so counting
			// it here inflates the measurement by this turn's thinking budget
			// against a deliberately tight threshold. `outputTokens` is already
			// reasoning-stripped (lib/usage/usage-extraction.ts).
			if (!isTranscribeRequest && usageTokens && context.stableSessionKey && context.model) {
				state.contextBudgetGuard.update(context.stableSessionKey, {
					model: context.model,
					contextTokens: usageTokens.inputTokens + usageTokens.outputTokens,
					updatedAt: state.now(),
				});
			}
			await usageRecorder.record({
				outcome: forwarded && upstream.ok ? "success" : clientDisconnected ? "cancelled" : "failure",
				statusCode: upstream.status,
				errorCode: clientDisconnected ? "client_disconnected" : responseOutcome.finish().errorCode ?? (forwarded ? null : "stream_forward_failed"),
				account: refreshed.account,
				...(usageTokens ?? {}),
			});
			return;
            } finally {
                if (!probeDispatched) releaseUnusedProbe?.();
            }
		}

		if (
			isPinned &&
			typeof pinnedIndex === "number" &&
			transientAttempts >= transientAttemptLimit
		) {
			const pinnedAccount = accountManager.getAccountByIndex(pinnedIndex);
			const liveReason = pinnedAccount
				? accountManager.getManagedAccountRuntimeSkipReason(
						pinnedAccount,
						context.family,
						context.model,
					)
				: "missing";
			const finalAttemptReason =
				transientExhaustionReason === "rate-limit"
					? "rate-limited"
					: transientExhaustionReason;
			const finalPinnedReason = liveReason ?? finalAttemptReason;
			if (finalPinnedReason !== null) {
				accountSkipReasons.set(pinnedIndex, finalPinnedReason);
			}
		}

		if (
			transientAttempts >= transientAttemptLimit &&
			(isPinned || attemptedIndexes.size < accountCount)
		) {
			exhaustionReason = "budget";
		} else if (
			exhaustionReason === "deactivated" &&
			transientExhaustionReason
		) {
			exhaustionReason = transientExhaustionReason;
		}

		// When a manual pin is set and the pinned account is unavailable, do
		// NOT silently fall through to rotation. Hard-fail with a 503 so the
		// user is informed the pin cannot be honored. See issue #474.
		//
		// Surface the runtime skip reason in both the human-readable message
		// and a structured `reason` field, mirroring `writePoolExhausted`. A
		// null reason indicates a forecast/runtime state desync (the pinned
		// account was selected but no skip reason was recorded) — see #486.
		if (isPinned) {
			const pinnedAccount =
				pinnedIdentityMissing
					? null
					: typeof pinnedIndex === "number"
						? accountManager.getAccountByIndex(pinnedIndex)
						: null;
			const pinnedSkipReason =
				typeof pinnedIndex === "number"
					? accountSkipReasons.get(pinnedIndex) ?? null
					: null;
			// A permanent blocker (disabled, no enabled workspace, invalidated
			// auth, policy block, out-of-range pin) outlives every timed record,
			// so advertising a record's expiry would invite a retry into another
			// 503.
			//
			// The recorded reason alone is not enough to detect every concurrent
			// state change: it is the most recent selection/attempt verdict, while
			// this request or another one can make the pin permanently unselectable
			// after that verdict was recorded. Re-read the pin's CURRENT runtime
			// state so a permanent blocker cannot hide behind an earlier transient
			// failure; the recorded reason still covers selection-only verdicts
			// ("missing", "policy-blocked") that state cannot express.
			const pinnedCurrentSkipReason =
				pinnedAccount === null
					? null
					: accountManager.getManagedAccountRuntimeSkipReason(
							pinnedAccount,
							context.family,
							context.model,
						);
			const pinnedBlockedPermanently =
				(pinnedSkipReason !== null &&
					PINNED_PERMANENT_SKIP_REASONS.has(pinnedSkipReason)) ||
				(pinnedCurrentSkipReason !== null &&
					PINNED_PERMANENT_SKIP_REASONS.has(pinnedCurrentSkipReason));
			// Otherwise recovery comes from the pinned account's persisted state,
			// not merely the recorded skip token. With several overlapping records
			// the account stays skipped until the LAST one expires, so the latest
			// bound is the one worth advertising.
			//
			// One clock for the whole body. The recovery bound and the
			// rate-limit bound are compared against each other below, so
			// reading state.now() per lookup would let a record expire between
			// them and report a rate-limited pin as bounded by something else.
			const evaluatedAtMs = state.now();
			// Both bounds come from a single pass over the account's records.
			const pinnedRecoveryBounds =
				!isTranscribeRequest && pinnedAccount !== null
					? getAccountRecoveryBoundsForFamily(
							pinnedAccount,
							evaluatedAtMs,
							context.family,
							context.model,
						)
					: null;
			const pinnedStateRecoveryAtMs =
				pinnedRecoveryBounds?.recoveryAtMs ?? null;
			// An open circuit outlives the short failure cooldowns that tripped
			// it; its deadline lives in the breaker, not the account record.
			// Transcription intentionally ignores the inference circuit entirely.
			const pinnedCircuitRecoveryAtMs =
				!isTranscribeRequest && pinnedAccount !== null
					? accountManager.getCircuitRecoveryTime(pinnedAccount, evaluatedAtMs)
					: null;
			const pinnedTranscriptionRateLimitAtMs =
				isTranscribeRequest && pinnedAccount?.recordId
					? state.transcriptionRateLimitUntilByRecordId.get(pinnedAccount.recordId) ?? null
					: null;
			const livePinnedTranscriptionRateLimitAtMs =
				typeof pinnedTranscriptionRateLimitAtMs === "number" &&
				pinnedTranscriptionRateLimitAtMs > evaluatedAtMs
					? pinnedTranscriptionRateLimitAtMs
					: null;
			const pinnedAuthCooldownAtMs =
				isTranscribeRequest &&
				pinnedAccount?.cooldownReason === "auth-failure" &&
				typeof pinnedAccount.coolingDownUntil === "number" &&
				pinnedAccount.coolingDownUntil > evaluatedAtMs
					? pinnedAccount.coolingDownUntil
					: null;
			const pinnedResetAtMs = pinnedBlockedPermanently
				? null
				: isTranscribeRequest
					? livePinnedTranscriptionRateLimitAtMs === null && pinnedAuthCooldownAtMs === null
						? null
						: Math.max(
							livePinnedTranscriptionRateLimitAtMs ?? 0,
							pinnedAuthCooldownAtMs ?? 0,
						)
					: pinnedStateRecoveryAtMs === null && pinnedCircuitRecoveryAtMs === null
						? null
						: Math.max(
							pinnedStateRecoveryAtMs ?? 0,
							pinnedCircuitRecoveryAtMs ?? 0,
						);
			// The message only words the recovery deadline as a rate-limit reset
			// when the rate-limit records are in fact what supplies it - a
			// breaker or cooldown can end later and then bounds it instead.
			const pinnedRateLimitResetAtMs = isTranscribeRequest
				? livePinnedTranscriptionRateLimitAtMs
				: pinnedRecoveryBounds?.rateLimitAtMs ?? null;
			const recoveryBound =
				pinnedResetAtMs !== null &&
				pinnedRateLimitResetAtMs !== null &&
				pinnedRateLimitResetAtMs >= pinnedResetAtMs
					? "rate-limit"
					: "other";
			const errorBody = buildPinnedUnavailableErrorBody(
				pinnedIndex,
				accountSkipReasons,
				{
					// typeof check so a forced index of 0 still reads as forced.
					pinSource:
						typeof state.forcedAccountIndex === "number" ? "forced" : "manual",
					resetAtMs: pinnedResetAtMs,
					recoveryBound,
					// Re-read runtime state for the operator-facing sentence so a
					// concurrent or later blocker can refine the recorded verdict.
					currentSkipReason: pinnedCurrentSkipReason,
					now: evaluatedAtMs,
				},
			);
			if (errorBody.reason === null) {
				state.status.lastError = `pinned-503 missing skip reason (pinnedIndex=${pinnedIndex})`;
			}
			await usageRecorder?.record({
				outcome: "failure",
				statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
				errorCode: "codex_pinned_account_unavailable",
			});
			writeJson(res, HTTP_STATUS.SERVICE_UNAVAILABLE, { error: errorBody });
			return;
		}

		// Forward the upstream capability rejection only when it is what ended the
		// request; a later 429/5xx/transport failure reports itself instead.
		if (lastCapabilityRejection && capabilityRejectionIsLatest && !isThreadGoalRequest) {
			await forwardCapabilityRejection(lastCapabilityRejection);
			return;
		}
		await usageRecorder?.record({
			outcome: "failure",
			statusCode: normalizeExhaustionStatus(exhaustionReason),
			errorCode: isThreadGoalRequest && context.upstreamPath.endsWith("/get") ? "thread_goal_pool_exhausted" : exhaustionReason,
		});
		if (isThreadGoalRequest && context.upstreamPath.endsWith("/get")) {
			writeJson(res, HTTP_STATUS.OK, { goal: null });
		} else {
			const transcriptionRetryAfterMs = isTranscribeRequest
				? (() => {
					const now = state.now();
					let minWaitMs: number | null = null;
					// Read live account state, not only selection skip reasons. The final
					// refresh attempt can install an auth cooldown after the last selection
					// pass, so that blocker may never have been written to accountSkipReasons.
					const backupsReserved = !isPinned && !emergencyBackupsAllowed();
					for (const account of accountManager.getAccountsSnapshot()) {
						if (policyDecision?.blockedAccountIndexes.has(account.index)) continue;
						// Selection never offers a reserved backup, so it is not ready capacity.
						if (backupsReserved && policyDecision?.emergencyAccountIndexes?.has(account.index)) continue;
						if (account.enabled === false) continue;
						if (!accountManager.hasEnabledWorkspaces(account)) continue;
						if (accountManager.isAccountAuthInvalidated(account)) continue;
						const transcriptionUntil = account.recordId
							? state.transcriptionRateLimitUntilByRecordId.get(account.recordId)
							: undefined;
						const authUntil =
							account.cooldownReason === "auth-failure" &&
							typeof account.coolingDownUntil === "number"
								? account.coolingDownUntil
								: undefined;
						const readyAt = Math.max(
							typeof transcriptionUntil === "number" && transcriptionUntil > now
								? transcriptionUntil
								: 0,
							typeof authUntil === "number" && authUntil > now ? authUntil : 0,
						);
						if (readyAt <= now) return 0;
						const waitMs = readyAt - now;
						minWaitMs = minWaitMs === null ? waitMs : Math.min(minWaitMs, waitMs);
					}
					return minWaitMs ?? 0;
				})()
				: undefined;
			const ineligibleAccountIndexes = new Set(policyDecision?.blockedAccountIndexes ?? []);
			if (!isPinned && !emergencyBackupsAllowed()) {
				for (const index of policyDecision?.emergencyAccountIndexes ?? []) ineligibleAccountIndexes.add(index);
			}
			writePoolExhausted({
				res,
				accountManager,
				family: context.family,
				model: context.model,
				reason: exhaustionReason,
				retryAfterMs: transcriptionRetryAfterMs,
				ineligibleAccountIndexes,
				accountSkipReasons: Object.fromEntries(
					[...accountSkipReasons.entries()].map(([index, reason]) => [
						String(index),
						reason,
					]),
				),
			});
		}
	} catch (error) {
		const rawErrorMessage = error instanceof Error ? error.message : String(error);
		// errors-logging-08: redact any email/token material that leaked into a
		// raw upstream or refresh error string before it reaches state.status consumers
		// or the structured log. maskString is a no-op for clean diagnostic text.
		const maskedErrorMessage = maskString(rawErrorMessage);
		state.status.lastError = maskedErrorMessage;
		// errors-logging-01: surface the failure through the structured logger
		// (redaction-safe) with the request trace id, instead of only stashing a
		// last-write-wins status string.
		proxyLog.error("runtime proxy request failed", {
			traceId,
			code: isRuntimeProxyHttpError(error) ? error.code : "codex_runtime_rotation_proxy_error",
			error: maskedErrorMessage,
		});
		if (!res.headersSent) {
			if (isRuntimeProxyHttpError(error)) {
				await usageRecorder?.record({
					outcome: "failure",
					statusCode: error.statusCode,
					errorCode: error.code,
				});
				writeJson(res, error.statusCode, {
					error: {
						message: error.message,
						code: error.code,
					},
				});
				return;
			}
			await usageRecorder?.record({
				outcome: "failure",
				statusCode: 500,
				errorCode: "codex_runtime_rotation_proxy_error",
			});
			writeJson(res, 500, {
				error: {
					message: "Runtime rotation proxy failed before forwarding the request.",
					code: "codex_runtime_rotation_proxy_error",
				},
			});
		} else if (!res.destroyed) {
			res.destroy(error instanceof Error ? error : undefined);
		}
	}
}

async function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
	if (!server.listening) return;
	const closed = new Promise<void>((resolve, reject) => {
		server.close((error) => {
			if (error) {
				reject(error);
				return;
			}
			resolve();
		});
	});
	server.closeIdleConnections?.();
	for (const socket of sockets) {
		socket.destroy();
	}
	await closed;
}
