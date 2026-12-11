/**
 * Constants used throughout the plugin
 * Centralized for easy maintenance and configuration
 */

/** Plugin identifier for logging and error messages */
export const PLUGIN_NAME = "codex-multi-auth";

/** Base URL for ChatGPT backend API */
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

/** Backend model used for the separately metered Luna Reserve allowance. */
export const LUNA_RESERVE_MODEL = "gpt-reserve" as const;

/** Dummy API key used for OpenAI SDK (actual auth via OAuth) */
export const DUMMY_API_KEY = "chatgpt-oauth";

/** Provider ID for UI display - shows under "OpenAI" in auth dropdown */
export const PROVIDER_ID = "openai";

/**
 * Upper bound for any rate-limit / retry-after window we will honor. A single
 * hostile or buggy upstream value (seconds-vs-ms confusion, anti-abuse misfire)
 * must never be able to wedge an account unavailable for longer than this.
 */
export const MAX_RATE_LIMIT_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/** HTTP Status Codes */
export const HTTP_STATUS = {
	BAD_REQUEST: 400,
	OK: 200,
	PAYLOAD_TOO_LARGE: 413,
	FORBIDDEN: 403,
	UNAUTHORIZED: 401,
	NOT_FOUND: 404,
	TOO_MANY_REQUESTS: 429,
	BAD_GATEWAY: 502,
	SERVICE_UNAVAILABLE: 503,
} as const;

/** OpenAI-specific headers */
export const OPENAI_HEADERS = {
	BETA: "OpenAI-Beta",
	ACCOUNT_ID: "chatgpt-account-id",
	ORIGINATOR: "originator",
	SESSION_ID: "session_id",
	CONVERSATION_ID: "conversation_id",
} as const;

/** OpenAI-specific header values */
export const OPENAI_HEADER_VALUES = {
	BETA_RESPONSES: "responses=experimental",
	ORIGINATOR_CODEX: "codex_cli_rs",
} as const;

/** URL path segments */
export const URL_PATHS = {
	MODELS: "/models",
	RESPONSES: "/responses",
	CODEX_RESPONSES: "/codex/responses",
	TRANSCRIBE: "/transcribe",
} as const;

/** JWT claim path for ChatGPT account ID */
export const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;

/** Error messages */
export const ERROR_MESSAGES = {
	NO_ACCOUNT_ID: "Failed to extract accountId from token",
	TOKEN_REFRESH_FAILED: "Failed to refresh token, authentication required",
	REQUEST_PARSE_ERROR: "Error parsing request",
} as const;

/** Log stages for request logging */
export const LOG_STAGES = {
	BEFORE_TRANSFORM: "before-transform",
	AFTER_TRANSFORM: "after-transform",
	RESPONSE: "response",
	ERROR_RESPONSE: "error-response",
} as const;

/** Platform-specific browser opener commands */
export const PLATFORM_OPENERS = {
	darwin: "open",
	win32: "start",
	linux: "xdg-open",
} as const;

/** OAuth authorization labels */
export const AUTH_LABELS = {
	OAUTH: "ChatGPT Plus/Pro MULTI (Codex Subscription)",
	OAUTH_MANUAL: "ChatGPT Plus/Pro MULTI (Manual URL Paste)",
	API_KEY: "Manually enter API Key MULTI",
	INSTRUCTIONS:
		"A browser window should open. If it doesn't, copy the URL and open it manually.",
	INSTRUCTIONS_MANUAL:
		"After logging in, copy the full redirect URL and paste it here.",
} as const;

/** Multi-account configuration */
export const ACCOUNT_LIMITS = {
	/** Maximum number of OAuth accounts that can be registered */
	MAX_ACCOUNTS: 20,
	/** Cooldown period (ms) after auth failure before retrying account */
	AUTH_FAILURE_COOLDOWN_MS: 30_000,
	/** Number of consecutive auth failures before auto-removing account */
	MAX_AUTH_FAILURES_BEFORE_REMOVAL: 3,
} as const;

/**
 * Every reasoning-effort level, weakest first.
 *
 * Single source of truth: the effort union and the model-id suffix pattern in
 * `lib/request/request-transformer.ts` are both derived from this, so a new
 * tier cannot be added to one and forgotten in the other.
 *
 * `max` and `ultra` arrived with GPT-5.6.
 */
export const REASONING_EFFORTS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
	"persistent",
] as const;

/**
 * `ultra` is selectable but never reaches the wire: Codex rewrites it to `max`
 * before the request is sent (see `reasoning_effort_for_request` in
 * codex-rs/core/src/client.rs). It denotes automatic subagent delegation on the
 * client, not a distinct backend effort level.
 */
export type ModelReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * `persistent` is GPT-6.3 Astra's long-running mode. Like `ultra` it is a
 * local name: upstream Codex keeps "persistent" in settings and sends
 * `reasoning.effort: "disabled"` on the wire (`resolve_reasoning_effort` in
 * codex-rs/protocol/src/openai_models/reasoning_effort.rs). Unlike `ultra` it
 * is never stepped down to another effort.
 */
export const PERSISTENT_REASONING_EFFORT = "persistent";
export const PERSISTENT_WIRE_REASONING_EFFORT = "disabled";

/** Effort levels the Responses API actually accepts. */
export type WireReasoningEffort =
	| Exclude<ModelReasoningEffort, "ultra" | "persistent">
	| typeof PERSISTENT_WIRE_REASONING_EFFORT;

/**
 * True for an effort value that means a persistent turn, in either its local
 * spelling or its wire spelling. Case and surrounding space are ignored.
 */
export function isPersistentReasoningEffort(effort: unknown): boolean {
	if (typeof effort !== "string") return false;
	const normalized = effort.trim().toLowerCase();
	return (
		normalized === PERSISTENT_REASONING_EFFORT ||
		normalized === PERSISTENT_WIRE_REASONING_EFFORT
	);
}

/**
 * Idle window for a persistent turn's response stream. It matches Codex's own
 * `DEFAULT_STREAM_IDLE_TIMEOUT_MS` (codex-rs/model-provider-info). The usual
 * 45s stall timeout is tuned for ordinary turns; a long-running turn can go
 * quiet for longer, and cutting it off would also cool the account down as a
 * network failure.
 */
export const PERSISTENT_STREAM_STALL_TIMEOUT_MS = 300_000;

/** Stream stall timeout for a request, widened for persistent turns only. */
export function resolveStreamStallTimeoutMs(baseMs: number, effort: unknown): number {
	return isPersistentReasoningEffort(effort)
		? Math.max(baseMs, PERSISTENT_STREAM_STALL_TIMEOUT_MS)
		: baseMs;
}

/**
 * Map a wire effort back to the name model catalogs advertise. Catalogs list
 * `persistent`, while a Codex request body carries `disabled`, so routing has
 * to compare the catalog name or it would treat every persistent turn as
 * unsupported.
 */
export function toCatalogReasoningEffort(effort: string): string;
export function toCatalogReasoningEffort(effort: string | undefined): string | undefined;
export function toCatalogReasoningEffort(effort: string | undefined): string | undefined {
	return effort === PERSISTENT_WIRE_REASONING_EFFORT ? PERSISTENT_REASONING_EFFORT : effort;
}

/**
 * Model ids whose final segment is an effort word but is part of the NAME.
 *
 * `codex-max` and `gpt-5.1-codex-max` are models. Stripping their trailing
 * `-max` as if it were an effort suffix renames them to `codex` and
 * `gpt-5.1-codex`, which silently retargets the unsupported-model fallback
 * chain and splits their cache keys. This is the reason the strippers below
 * omitted `max` and `ultra` for so long; naming the exception is what lets them
 * be added.
 */
const EFFORT_SUFFIX_EXEMPT_PATTERN = /codex-max$/i;

/**
 * Trailing `-<effort>` on a model id, derived from REASONING_EFFORTS so a new
 * tier cannot be added to the union and missed here.
 */
const EFFORT_SUFFIX_PATTERN = new RegExp(
	`-(${REASONING_EFFORTS.join("|")})$`,
	"i",
);

/**
 * Strip a trailing reasoning-effort suffix from a model id.
 *
 * Callers use this to collapse `gpt-5.6-sol-max` and `gpt-6-astra-ultra` onto
 * the model they actually route to, so cache keys, policy keys and fallback
 * chain lookups all agree on one id per model. Ids exempted above are returned
 * untouched.
 */
export function stripModelEffortSuffix(modelId: string): string {
	if (EFFORT_SUFFIX_EXEMPT_PATTERN.test(modelId)) return modelId;
	return modelId.replace(EFFORT_SUFFIX_PATTERN, "");
}

/** Maximum lifetime of a local quota rejection before upstream revalidation. */
export const RATE_LIMIT_CACHE_TTL_MS = 60 * 60_000;
