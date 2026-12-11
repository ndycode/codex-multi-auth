import { DEBUG_ENABLED, logDebug, logWarn } from "../logger.js";
import { TOOL_REMAP_MESSAGE } from "../prompts/codex.js";
import { CODEX_HOST_BRIDGE } from "../prompts/codex-host-bridge.js";
import { getHostCodexPrompt } from "../prompts/host-codex-prompt.js";
import {
	PERSISTENT_REASONING_EFFORT,
	PERSISTENT_WIRE_REASONING_EFFORT,
	REASONING_EFFORTS,
	isPersistentReasoningEffort,
	type ModelReasoningEffort,
	type WireReasoningEffort,
} from "../constants.js";
import {
	getModelCapabilities,
	getModelProfile,
	resolveNormalizedModel,
} from "./helpers/model-map.js";
import {
	filterHostSystemPromptsWithCachedPrompt,
	normalizeAndInjectToolOutputs,
} from "./helpers/input-utils.js";
import { cleanupToolDefinitions } from "./helpers/tool-utils.js";
import type {
	ConfigOptions,
	InputItem,
	ReasoningConfig,
	RequestBody,
	RequestToolDefinition,
	UserConfig,
} from "../types.js";

type CollaborationMode = "plan" | "default" | "unknown";
type FastSessionStrategy = "hybrid" | "always";
type SupportedReasoningSummary = "auto" | "concise" | "detailed";
type ToolCapabilityRemovalCounts = {
	toolSearch: number;
	computerUse: number;
};

export interface TransformRequestBodyParams {
	body: RequestBody;
	codexInstructions: string;
	userConfig?: UserConfig;
	codexMode?: boolean;
	fastSession?: boolean;
	fastSessionStrategy?: FastSessionStrategy;
	fastSessionMaxInputItems?: number;
	deferFastSessionInputTrimming?: boolean;
	allowBackgroundResponses?: boolean;
}

const PLAN_MODE_ONLY_TOOLS = new Set(["request_user_input"]);

export {
	isHostSystemPrompt,
	filterHostSystemPromptsWithCachedPrompt,
} from "./helpers/input-utils.js";

/**
 * Normalize model name to Codex-supported variants
 *
 * Uses the shared model catalog so request routing, prompt selection, and CLI
 * diagnostics all agree on the same effective model.
 *
 * @param model - Original model name (e.g., "gpt-6.2-sol-high", "gpt-5-codex-low", "openai/gpt-5.3-codex")
 * @returns Normalized model name (e.g., "gpt-6.2-sol", "gpt-5.6-sol", "gpt-6.1-sol", "gpt-6-astra")
 */
export function normalizeModel(model: string | undefined): string {
	return resolveNormalizedModel(model);
}

/**
 * Matches a trailing reasoning-effort suffix on a model id.
 *
 * The alternation is derived from `REASONING_EFFORTS` so a new tier cannot be
 * added to the union and silently forgotten here.
 *
 * `max` is split into its own alternative because it needs a lookbehind:
 * `gpt-5.1-codex-max` is a model id that ends in `-max`, not Codex at `max`
 * effort, and stripping it would reroute the request. The guard cannot wrap the
 * whole group -- `gpt-5-codex-low` must still parse `low`.
 */
const VARIANT_SUFFIX_PATTERN = new RegExp(
	`(?:-(${REASONING_EFFORTS.filter((effort) => effort !== "max").join("|")})|(?<!codex)-(max))$`,
	"i",
);

/**
 * Extract configuration for a specific model
 * Merges global options with model-specific options (model-specific takes precedence)
 * @param modelName - Model name (e.g., "gpt-5-codex")
 * @param userConfig - Full user configuration object
 * @returns Merged configuration for this model
 */
export function getModelConfig(
	modelName: string,
	userConfig: UserConfig = { global: {}, models: {} },
): ConfigOptions {
	const globalOptions = userConfig.global ?? {};
	const modelMap = userConfig.models ?? {};

	const stripProviderPrefix = (name: string): string =>
		name.includes("/") ? (name.split("/").pop() ?? name) : name;

	const getVariantFromModelName = (
		name: string,
	): ConfigOptions["reasoningEffort"] | undefined => {
		const stripped = stripProviderPrefix(name).toLowerCase();
		const match = stripped.match(VARIANT_SUFFIX_PATTERN);
		if (!match) return undefined;
		const variant = match[1] ?? match[2];
		return REASONING_EFFORTS.find((effort) => effort === variant);
	};

	const removeVariantSuffix = (name: string): string =>
		stripProviderPrefix(name).replace(VARIANT_SUFFIX_PATTERN, "");

	const findModelEntry = (
		candidates: string[],
	):
		| {
				key: string;
				entry: UserConfig["models"][string];
		  }
		| undefined => {
		for (const key of candidates) {
			const entry = modelMap[key];
			if (entry) return { key, entry };
		}
		return undefined;
	};

	const strippedModelName = stripProviderPrefix(modelName);
	const normalizedModelName = normalizeModel(strippedModelName);
	const normalizedBaseModelName = normalizeModel(removeVariantSuffix(strippedModelName));
	const baseModelName = removeVariantSuffix(strippedModelName);
	const requestedVariant = getVariantFromModelName(strippedModelName);

	// Other effort suffixes only pick configured options. A `-persistent` id
	// whose own options name no effort would otherwise run at the global or
	// default effort, a silent downgrade of a long-running turn, so the suffix
	// itself counts unless an entry for this id sets an effort explicitly.
	const withSuffixEffort = (
		merged: ConfigOptions,
		explicit: ConfigOptions,
	): ConfigOptions =>
		requestedVariant === PERSISTENT_REASONING_EFFORT && !explicit.reasoningEffort
			? { ...merged, reasoningEffort: PERSISTENT_REASONING_EFFORT }
			: merged;

	// 1) Honor exact per-model keys first (including variant-specific keys)
	const directMatch = findModelEntry([modelName, strippedModelName]);
	if (directMatch?.entry?.options) {
		return withSuffixEffort(
			{ ...globalOptions, ...directMatch.entry.options },
			directMatch.entry.options,
		);
	}

	// 2) Resolve to base model config (supports provider-prefixed names + aliases)
	const baseMatch = findModelEntry([
		baseModelName,
		normalizedBaseModelName,
		normalizedModelName,
	]);
	const baseOptions = baseMatch?.entry?.options ?? {};

	// 3) If model requested a variant, merge variant options from base model config
	const variantConfig =
		requestedVariant && baseMatch?.entry?.variants
			? baseMatch.entry.variants[requestedVariant]
			: undefined;
	let variantOptions: ConfigOptions = {};
	if (variantConfig) {
		const { disabled: _disabled, ...rest } = variantConfig;
		void _disabled;
		variantOptions = rest;
	}

	// Model-specific options override global options
	return withSuffixEffort(
		{ ...globalOptions, ...baseOptions, ...variantOptions },
		variantOptions,
	);
}

/**
 * Apply fast-session defaults to reduce latency/cost for interactive sessions.
 * Explicit user/model overrides still take precedence.
 */
export function applyFastSessionDefaults(
	userConfig: UserConfig = { global: {}, models: {} },
): UserConfig {
	const global = userConfig.global ?? {};
	return {
		...userConfig,
		global: {
			...global,
			reasoningEffort: global.reasoningEffort ?? "low",
			textVerbosity: global.textVerbosity ?? "low",
		},
	};
}

function resolveReasoningConfig(
	modelName: string,
	modelConfig: ConfigOptions,
	body: RequestBody,
): ReasoningConfig {
	const providerOpenAI = body.providerOptions?.openai;
	// A body that already carries the wire name `disabled` is a persistent
	// turn; read it back as `persistent` so it is not coerced to the default.
	const rawExistingEffort =
		body.reasoning?.effort ?? providerOpenAI?.reasoningEffort;
	const existingEffort: ModelReasoningEffort | undefined =
		rawExistingEffort === PERSISTENT_WIRE_REASONING_EFFORT
			? PERSISTENT_REASONING_EFFORT
			: rawExistingEffort;
	const existingSummary =
		body.reasoning?.summary ?? providerOpenAI?.reasoningSummary;

	const mergedConfig: ConfigOptions = {
		...modelConfig,
		...(existingEffort ? { reasoningEffort: existingEffort } : {}),
		...(existingSummary ? { reasoningSummary: existingSummary } : {}),
	};

	return getReasoningConfig(modelName, mergedConfig);
}

function resolveTextVerbosity(
	modelConfig: ConfigOptions,
	body: RequestBody,
): "low" | "medium" | "high" {
	const providerOpenAI = body.providerOptions?.openai;
	return (
		body.text?.verbosity ??
		providerOpenAI?.textVerbosity ??
		modelConfig.textVerbosity ??
		"medium"
	);
}

function resolvePromptCacheRetention(
	modelConfig: ConfigOptions,
	body: RequestBody,
): RequestBody["prompt_cache_retention"] {
	const providerOpenAI = body.providerOptions?.openai;
	return (
		body.prompt_cache_retention ??
		providerOpenAI?.promptCacheRetention ??
		modelConfig.promptCacheRetention
	);
}

function resolveInclude(modelConfig: ConfigOptions, body: RequestBody): string[] {
	const providerOpenAI = body.providerOptions?.openai;
	const base =
		body.include ??
		providerOpenAI?.include ??
		modelConfig.include ??
		["reasoning.encrypted_content"];
	const include = Array.from(new Set(base.filter(Boolean)));
	if (!include.includes("reasoning.encrypted_content")) {
		include.push("reasoning.encrypted_content");
	}
	return include;
}

function isBackgroundModeRequested(body: RequestBody): boolean {
	return body.background === true;
}

function assertBackgroundModeCompatibility(
	body: RequestBody,
	allowBackgroundResponses: boolean,
): boolean {
	if (!isBackgroundModeRequested(body)) {
		return false;
	}
	if (!allowBackgroundResponses) {
		throw new Error(
			"Responses background mode is disabled. Enable pluginConfig.backgroundResponses or CODEX_AUTH_BACKGROUND_RESPONSES=1 to opt in.",
		);
	}
	if (body.store === false || body.providerOptions?.openai?.store === false) {
		throw new Error(
			"Responses background mode requires store=true and cannot be combined with stateless store=false routing.",
		);
	}
	return true;
}

function parseCollaborationMode(value: string | undefined): CollaborationMode | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "plan") return "plan";
	if (normalized === "default") return "default";
	return undefined;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((item) => {
			if (typeof item === "string") return item;
			if (!item || typeof item !== "object") return "";
			const typedItem = item as { text?: unknown };
			return typeof typedItem.text === "string" ? typedItem.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

function detectCollaborationMode(body: RequestBody): CollaborationMode {
	const envMode = parseCollaborationMode(process.env.CODEX_COLLABORATION_MODE);
	if (envMode) return envMode;
	if (!Array.isArray(body.input)) return "unknown";

	let sawPlan = false;
	let sawDefault = false;

	for (const item of body.input) {
		if (!item || typeof item !== "object") continue;
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "developer" && role !== "system") continue;

		const text = extractMessageText(item.content);
		if (!text) continue;
		if (/collaboration mode:\s*plan/i.test(text) || /in Plan mode/i.test(text)) {
			sawPlan = true;
		}
		if (/collaboration mode:\s*default/i.test(text) || /in Default mode/i.test(text)) {
			sawDefault = true;
		}
	}

	if (sawPlan && !sawDefault) return "plan";
	if (sawDefault) return "default";
	return "unknown";
}

function sanitizePlanOnlyTools(
	tools: RequestToolDefinition[] | undefined,
	mode: CollaborationMode,
): RequestToolDefinition[] | undefined {
	if (!Array.isArray(tools) || mode === "plan") return tools;

	let removed = 0;
	const filtered = tools
		.map((entry) => sanitizePlanOnlyToolEntry(entry, mode, () => removed++))
		.filter((entry) => entry !== null);

	if (removed > 0) {
		logWarn(
			`Removed ${removed} plan-mode-only tool definition(s) because collaboration mode is ${mode}`,
		);
	}
	return filtered;
}

function sanitizePlanOnlyToolEntry(
	entry: RequestToolDefinition,
	mode: CollaborationMode,
	onRemoved: () => void,
): RequestToolDefinition | null {
	if (!entry || typeof entry !== "object" || mode === "plan") {
		return entry;
	}

	const record = entry as Record<string, unknown>;
	if (record.type === "namespace" && Array.isArray(record.tools)) {
		const namespaceTools = record.tools as RequestToolDefinition[];
		const nestedTools = namespaceTools
			.map((nestedTool) => sanitizePlanOnlyToolEntry(nestedTool, mode, onRemoved))
			.filter((nestedTool) => nestedTool !== null);
		const changed =
			nestedTools.length !== namespaceTools.length ||
			nestedTools.some((nestedTool, index) => nestedTool !== namespaceTools[index]);
		if (nestedTools.length === 0) {
			return null;
		}
		if (!changed) {
			return entry;
		}
		return {
			...record,
			tools: nestedTools,
		};
	}

	const functionDef = (entry as { function?: unknown }).function;
	if (!functionDef || typeof functionDef !== "object") {
		return entry;
	}
	const name = (functionDef as { name?: unknown }).name;
	if (typeof name !== "string" || !PLAN_MODE_ONLY_TOOLS.has(name)) {
		return entry;
	}
	onRemoved();
	return null;
}

const COMPUTER_TOOL_TYPES = new Set(["computer", "computer_use_preview"]);

function sanitizeModelIncompatibleTools(
	tools: RequestToolDefinition[] | undefined,
	model: string | undefined,
): RequestToolDefinition[] | undefined {
	if (!Array.isArray(tools)) return tools;

	const capabilities = getModelCapabilities(model);
	const removed: ToolCapabilityRemovalCounts = {
		toolSearch: 0,
		computerUse: 0,
	};
	const filtered = tools
		.map((tool) => sanitizeModelIncompatibleToolEntry(tool, capabilities, removed))
		.filter((tool) => tool !== null);

	if (removed.toolSearch > 0) {
		logWarn(
			`Removed ${removed.toolSearch} tool_search definition(s) because ${model ?? "the selected model"} does not support tool search`,
		);
	}
	if (removed.computerUse > 0) {
		logWarn(
			`Removed ${removed.computerUse} computer tool definition(s) because ${model ?? "the selected model"} does not support computer use`,
		);
	}

	return filtered;
}

function sanitizeModelIncompatibleToolEntry(
	tool: RequestToolDefinition,
	capabilities: ReturnType<typeof getModelCapabilities>,
	removed: ToolCapabilityRemovalCounts,
): RequestToolDefinition | null {
	if (!tool || typeof tool !== "object") {
		return tool;
	}

	const record = tool as Record<string, unknown>;
	const type = typeof record.type === "string" ? record.type : "";
	if (type === "tool_search" && !capabilities.toolSearch) {
		removed.toolSearch += 1;
		return null;
	}
	if (COMPUTER_TOOL_TYPES.has(type) && !capabilities.computerUse) {
		removed.computerUse += 1;
		return null;
	}
	if (type === "namespace" && Array.isArray(record.tools)) {
		const namespaceTools = record.tools as RequestToolDefinition[];
		const nestedTools = namespaceTools
			.map((nestedTool) => sanitizeModelIncompatibleToolEntry(nestedTool, capabilities, removed))
			.filter((nestedTool) => nestedTool !== null);
		const changed =
			nestedTools.length !== namespaceTools.length ||
			nestedTools.some((nestedTool, index) => nestedTool !== namespaceTools[index]);
		if (nestedTools.length === 0) {
			return null;
		}
		if (!changed) {
			return tool;
		}
		return {
			...record,
			tools: nestedTools,
		};
	}
	return tool;
}

/**
 * Configure reasoning parameters based on model variant and user config
 *
 * NOTE: This plugin follows Codex CLI defaults instead of host defaults because:
 * - We're accessing the ChatGPT backend API (not OpenAI Platform API)
 * - host defaults may exclude gpt-5-codex from automatic reasoning configuration
 * - Codex CLI has been thoroughly tested against this backend
 *
 * @param originalModel - Original model name before normalization
 * @param userConfig - User configuration object
 * @returns Reasoning configuration
 */
export function getReasoningConfig(
	modelName: string | undefined,
	userConfig: ConfigOptions = {},
): ReasoningConfig {
	const profile = getModelProfile(modelName);
	const defaultEffort = profile.defaultReasoningEffort;
	const requestedEffort = userConfig.reasoningEffort ?? defaultEffort;
	const summary = sanitizeReasoningSummary(userConfig.reasoningSummary);

	// A persistent turn is never stepped down to another effort: a silent
	// downgrade would run a long-horizon task as an ordinary turn. It goes out
	// under its wire name even when this model does not list it, so an upstream
	// rejection reaches the caller instead of being hidden here.
	if (isPersistentReasoningEffort(requestedEffort)) {
		if (!profile.supportedReasoningEfforts.includes(PERSISTENT_REASONING_EFFORT)) {
			logWarn("Sending persistent reasoning to a model that does not list it", {
				model: profile.normalizedModel,
				requestedEffort: PERSISTENT_REASONING_EFFORT,
			});
		}
		return { effort: PERSISTENT_WIRE_REASONING_EFFORT, summary };
	}

	const coercedEffort = coerceReasoningEffort(
		profile.normalizedModel,
		requestedEffort,
		profile.supportedReasoningEfforts,
		defaultEffort,
	);

	// `ultra` is a client-side tier: upstream Codex rewrites Ultra -> Max in
	// `reasoning_effort_for_request` before the request leaves the client, so the
	// API never sees it. Mirror that here rather than sending a value it rejects.
	const effort: WireReasoningEffort =
		coercedEffort === "ultra"
			? "max"
			: coercedEffort === PERSISTENT_REASONING_EFFORT
				? PERSISTENT_WIRE_REASONING_EFFORT
				: coercedEffort;

	return {
		effort,
		summary,
	};
}

const REASONING_FALLBACKS: Record<
	ModelReasoningEffort,
	readonly ModelReasoningEffort[]
> = {
	none: ["none", "low", "minimal", "medium", "high", "xhigh"],
	minimal: ["minimal", "low", "none", "medium", "high", "xhigh"],
	low: ["low", "minimal", "none", "medium", "high", "xhigh"],
	medium: ["medium", "low", "high", "minimal", "none", "xhigh"],
	high: ["high", "medium", "xhigh", "low", "minimal", "none"],
	xhigh: ["xhigh", "high", "medium", "low", "minimal", "none"],
	// `max` and `ultra` only exist on GPT-5.6. Step down one rung at a time so a
	// request against a pre-5.6 model lands on that model's strongest tier.
	max: ["max", "xhigh", "high", "medium", "low", "minimal", "none"],
	ultra: ["ultra", "max", "xhigh", "high", "medium", "low", "minimal", "none"],
	// Never consulted: getReasoningConfig returns before coercion for persistent.
	persistent: ["persistent"],
} as const;

function coerceReasoningEffort(
	modelName: string,
	effort: ModelReasoningEffort,
	supportedEfforts: readonly ModelReasoningEffort[],
	defaultEffort: ModelReasoningEffort,
): ModelReasoningEffort {
	if (supportedEfforts.includes(effort)) {
		return effort;
	}

	const fallbackOrder = REASONING_FALLBACKS[effort] ?? [defaultEffort];
	for (const candidate of fallbackOrder) {
		if (supportedEfforts.includes(candidate)) {
			logWarn("Coercing unsupported reasoning effort for model", {
				model: modelName,
				requestedEffort: effort,
				effectiveEffort: candidate,
			});
			return candidate;
		}
	}

	logWarn("Falling back to default reasoning effort for model", {
		model: modelName,
		requestedEffort: effort,
		effectiveEffort: defaultEffort,
	});
	return defaultEffort;
}

function sanitizeReasoningSummary(
	summary: ConfigOptions["reasoningSummary"],
): SupportedReasoningSummary {
	if (!summary) return "auto";
	const normalized = summary.toLowerCase();
	if (normalized === "concise" || normalized === "detailed" || normalized === "auto") {
		return normalized;
	}
	return "auto";
}

/**
 * Filter input array for stateless Codex API (store: false)
 *
 * Two transformations needed:
 * 1. Remove AI SDK-specific items (not supported by Codex API)
 * 2. Strip IDs from all remaining items (stateless mode)
 *
 * AI SDK constructs to REMOVE (not in OpenAI Responses API spec):
 * - type: "item_reference" - AI SDK uses this for server-side state lookup
 *
 * Items to KEEP (strip IDs):
 * - type: "message" - Conversation messages (provides context to LLM)
 * - type: "function_call" - Tool calls from conversation
 * - type: "function_call_output" - Tool results from conversation
 *
 * Context is maintained through:
 * - Full message history (without IDs)
 * - reasoning.encrypted_content (for reasoning continuity)
 *
 * @param input - Original input array from host/AI SDK
 * @returns Filtered input array compatible with Codex API
 */
export function filterInput(
	input: InputItem[] | undefined,
	options?: { stripIds?: boolean },
): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;
	const stripIds = options?.stripIds ?? true;
	// Copy-on-write: items pass through by reference until the first drop or
	// ID strip, so inputs with no ids never allocate a clone per item.
	let filtered: InputItem[] | null = null;
	for (let i = 0; i < input.length; i++) {
		const item = input[i];
		if (!item || typeof item !== "object" || item.type === "item_reference") {
			// Drop AI SDK constructs not supported by Codex API (and holes).
			if (filtered === null) {
				filtered = input.slice(0, i);
			}
			continue;
		}
		// Strip IDs from all items (Codex API stateless mode).
		if (stripIds && "id" in item) {
			const { id: _omit, ...itemWithoutId } = item;
			void _omit;
			if (filtered === null) {
				filtered = input.slice(0, i);
			}
			filtered.push(itemWithoutId as InputItem);
			continue;
		}
		if (filtered !== null) {
			filtered.push(item);
		}
	}
	return filtered ?? input;
}

/**
 * Trim long stateless histories for low-latency sessions.
 * Keeps a small leading developer/system context plus the most recent items.
 */
export function trimInputForFastSession(
	input: InputItem[] | undefined,
	maxItems: number,
	options?: { preferLatestUserOnly?: boolean },
): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;
	const MAX_HEAD_INSTRUCTION_CHARS = 1200;
	const MAX_HEAD_INSTRUCTION_CHARS_TRIVIAL = 400;

	if (options?.preferLatestUserOnly) {
		const keepIndexes = new Set<number>();

		for (let i = 0; i < input.length; i++) {
			const item = input[i];
			if (!item || typeof item !== "object") continue;
			const role = typeof item?.role === "string" ? item.role : "";
			if (role === "developer" || role === "system") {
				const headText = extractMessageText(item.content);
				if (headText.length <= MAX_HEAD_INSTRUCTION_CHARS_TRIVIAL) {
					keepIndexes.add(i);
				}
				break;
			}
		}

		for (let i = input.length - 1; i >= 0; i--) {
			const item = input[i];
			const role = typeof item?.role === "string" ? item.role.toLowerCase() : "";
			if (role === "user") {
				keepIndexes.add(i);
				break;
			}
		}

		const compacted = input.filter((_item, index) => keepIndexes.has(index));
		if (compacted.length > 0) return compacted;
	}

	const safeMax = Math.max(8, Math.floor(maxItems));
	const keepIndexes = new Set<number>();
	const excludedHeadIndexes = new Set<number>();

	let keptHead = 0;
	for (let i = 0; i < input.length && keptHead < 2; i++) {
		const item = input[i];
		if (!item || typeof item !== "object") break;
		const role = typeof item?.role === "string" ? item.role : "";
		if (role === "developer" || role === "system") {
			const headText = extractMessageText(item.content);
			if (headText.length <= MAX_HEAD_INSTRUCTION_CHARS) {
				keepIndexes.add(i);
				keptHead++;
			} else {
				excludedHeadIndexes.add(i);
			}
			continue;
		}
		break;
	}

	const tailStart = Math.max(0, input.length - safeMax);
	for (let i = tailStart; i < input.length; i++) {
		if (excludedHeadIndexes.has(i)) continue;
		keepIndexes.add(i);
	}

	const trimmed = input.filter((_item, index) => keepIndexes.has(index));
	if (trimmed.length === 0) return input;
	if (input.length <= maxItems && excludedHeadIndexes.size === 0) return input;
	if (trimmed.length <= safeMax) return trimmed;

	// Kept head items are always the LOWEST kept indexes, so they occupy the first
	// `keptHead` entries of `trimmed`. Reserve budget for exactly that many.
	// Recounting the kept indexes below `tailStart` instead would miss a head
	// instruction that ALSO falls inside the tail window (input.length only just
	// over safeMax), and the tail slice would then drop it. The two slices cannot
	// overlap here: keptHead + tailBudget === safeMax < trimmed.length.
	const tailBudget = Math.max(1, safeMax - keptHead);
	return [
		...trimmed.slice(0, keptHead),
		...trimmed.slice(trimmed.length - tailBudget),
	];
}

export interface FastSessionInputTrimPlan {
	shouldApply: boolean;
	isTrivialTurn: boolean;
	trim?: {
		maxItems: number;
		preferLatestUserOnly: boolean;
	};
}

// `[^\S\n]` is every whitespace except newline: `\s` between the anchor and the
// marker could span blank lines, and on whitespace-heavy multi-MB payloads the
// `^|\n` + `\s*` combination backtracked per position (a >20s stall observed on
// an all-whitespace body). Confining the run to a single line keeps the scan
// linear while matching the same "line starts with a list marker" shapes.
const MARKDOWN_LIST_ITEM_PATTERN =
	/(^|\n)[^\S\n]*(?:[-*]|\d+\.)[^\S\n]+\S/;

function hasMarkdownListItem(text: string): boolean {
	return MARKDOWN_LIST_ITEM_PATTERN.test(text);
}

function isTrivialLatestPrompt(text: string): boolean {
	const normalized = text.trim();
	if (!normalized) return false;
	if (normalized.length > 220) return false;
	if (normalized.includes("\n")) return false;
	if (normalized.includes("```")) return false;
	if (hasMarkdownListItem(normalized)) return false;
	if (/https?:\/\//i.test(normalized)) return false;
	if (/\|.+\|/.test(normalized)) return false;

	return true;
}

function isStructurallyComplexPrompt(text: string): boolean {
	const normalized = text.trim();
	if (!normalized) return false;
	if (normalized.includes("```")) return true;

	const lineCount = normalized.split(/\r?\n/).filter(Boolean).length;
	if (lineCount >= 3) return true;
	if (hasMarkdownListItem(normalized)) return true;
	if (/\|.+\|/.test(normalized)) return true;
	return false;
}

function isComplexFastSessionRequest(
	body: RequestBody,
	maxItems: number,
): boolean {
	const input = Array.isArray(body.input) ? body.input : [];
	const lookbackWindow = Math.max(12, Math.floor(maxItems / 2));
	const recentItems = input.slice(-lookbackWindow);

	const userTexts: string[] = [];
	for (const item of recentItems) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "function_call" || item.type === "function_call_output") {
			return true;
		}
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "user") continue;
		const text = extractMessageText(item.content);
		if (!text) continue;
		userTexts.push(text);
	}

	if (userTexts.length === 0) return false;

	const latestUserText = userTexts[userTexts.length - 1];
	if (latestUserText && isTrivialLatestPrompt(latestUserText)) {
		return false;
	}

	const recentUserTexts = userTexts.slice(-3);
	if (recentUserTexts.some(isStructurallyComplexPrompt)) return true;
	return false;
}

export function resolveFastSessionInputTrimPlan(
	body: RequestBody,
	fastSession: boolean,
	fastSessionStrategy: FastSessionStrategy,
	fastSessionMaxInputItems: number,
): FastSessionInputTrimPlan {
	// Fast-session tuning clamps effort to the minimum and trims input. A
	// persistent turn asked for the opposite, so it is left alone.
	const shouldApplyFastSessionTuning =
		fastSession &&
		!isPersistentRequestBody(body) &&
		(fastSessionStrategy === "always" ||
			!isComplexFastSessionRequest(body, fastSessionMaxInputItems));
	const latestUserText = getLatestUserText(body.input);
	const isTrivialTurn = isTrivialLatestPrompt(latestUserText ?? "");
	const shouldPreferLatestUserOnly =
		shouldApplyFastSessionTuning && isTrivialTurn;

	return {
		shouldApply: shouldApplyFastSessionTuning,
		isTrivialTurn,
		trim: shouldApplyFastSessionTuning
			? {
					maxItems: fastSessionMaxInputItems,
					preferLatestUserOnly: shouldPreferLatestUserOnly,
				}
			: undefined,
	};
}

// Same precedence as resolveReasoningConfig: body, then provider options,
// then the model id suffix. Config is checked later, in transformRequestBody.
function isPersistentRequestBody(body: RequestBody): boolean {
	const effort = body.reasoning?.effort ?? body.providerOptions?.openai?.reasoningEffort;
	if (effort !== undefined) return isPersistentReasoningEffort(effort);
	return typeof body.model === "string" && /-persistent$/i.test(body.model.trim());
}

function getLatestUserText(input: InputItem[] | undefined): string | undefined {
	if (!Array.isArray(input)) return undefined;
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (!item || typeof item !== "object") continue;
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "user") continue;
		const text = extractMessageText(item.content);
		if (text) return text;
	}
	return undefined;
}

function compactInstructionsForFastSession(
	instructions: string,
	isTrivialTurn = false,
): string {
	const normalized = instructions.trim();
	if (!normalized) return instructions;

	const MAX_FAST_INSTRUCTION_CHARS = isTrivialTurn ? 320 : 900;
	if (normalized.length <= MAX_FAST_INSTRUCTION_CHARS) {
		return instructions;
	}

	const splitIndex = normalized.lastIndexOf("\n", MAX_FAST_INSTRUCTION_CHARS);
	const safeCutoff = splitIndex >= 180 ? splitIndex : MAX_FAST_INSTRUCTION_CHARS;
	const compacted = normalized.slice(0, safeCutoff).trimEnd();
	return `${compacted}\n\n[Fast session mode: keep answers concise, direct, and action-oriented. Do not output internal planning labels such as "Thinking:".]`;
}

/**
 * Filter out host system prompts from input
 * Used in CODEX_MODE to replace host prompts with Codex bridge guidance
 * @param input - Input array
 * @returns Input array without host system prompts
 */
export async function filterHostSystemPrompts(
	input: InputItem[] | undefined,
): Promise<InputItem[] | undefined> {
	if (!Array.isArray(input)) return input;

	// Fetch cached host prompt for verification
	let cachedPrompt: string | null = null;
	try {
		cachedPrompt = await getHostCodexPrompt();
	} catch {
		// If fetch fails, fallback to text-based detection only
		// This is safe because we still have the "starts with" check
	}

	return filterHostSystemPromptsWithCachedPrompt(input, cachedPrompt);
}

/**
 * Add Codex bridge message to input if tools are present
 * @param input - Input array
 * @param hasTools - Whether tools are present in request
 * @returns Input array with bridge message prepended if needed
 */
export function addCodexBridgeMessage(
	input: InputItem[] | undefined,
	hasTools: boolean,
): InputItem[] | undefined {
	if (!hasTools || !Array.isArray(input)) return input;

	const bridgeMessage: InputItem = {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: CODEX_HOST_BRIDGE,
			},
		],
	};

	return [bridgeMessage, ...input];
}

/**
 * Add tool remapping message to input if tools are present
 * @param input - Input array
 * @param hasTools - Whether tools are present in request
 * @returns Input array with tool remap message prepended if needed
 */
export function addToolRemapMessage(
	input: InputItem[] | undefined,
	hasTools: boolean,
): InputItem[] | undefined {
	if (!hasTools || !Array.isArray(input)) return input;

	const toolRemapMessage: InputItem = {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: TOOL_REMAP_MESSAGE,
			},
		],
	};

	return [toolRemapMessage, ...input];
}

/**
 * Transform request body for Codex API
 *
 * NOTE: Configuration follows Codex CLI patterns instead of host defaults:
 * - host may set textVerbosity="low" for gpt-5, but Codex CLI uses "medium"
 * - host may exclude gpt-5-codex from reasoning configuration
 * - This plugin defaults to store=false (stateless), with an explicit opt-in for background mode
 *
 * @param body - Original request body
 * @param codexInstructions - Codex system instructions
 * @param userConfig - User configuration from loader
 * @param codexMode - Enable CODEX_MODE (bridge prompt instead of tool remap) - defaults to true
 * @param fastSession - Force low-latency output settings for faster responses
 * @returns Transformed request body
 */
export async function transformRequestBody(
	params: TransformRequestBodyParams,
): Promise<RequestBody>;
export async function transformRequestBody(
	body: RequestBody,
	codexInstructions: string,
	userConfig?: UserConfig,
	codexMode?: boolean,
	fastSession?: boolean,
	fastSessionStrategy?: FastSessionStrategy,
	fastSessionMaxInputItems?: number,
	deferFastSessionInputTrimming?: boolean,
	allowBackgroundResponses?: boolean,
): Promise<RequestBody>;
export async function transformRequestBody(
	bodyOrParams: RequestBody | TransformRequestBodyParams,
	codexInstructions?: string,
	userConfig: UserConfig = { global: {}, models: {} },
	codexMode = true,
	fastSession = false,
	fastSessionStrategy: FastSessionStrategy = "hybrid",
	fastSessionMaxInputItems = 30,
	deferFastSessionInputTrimming = false,
	allowBackgroundResponses = false,
): Promise<RequestBody> {
	const useNamedParams =
		typeof codexInstructions === "undefined" &&
		typeof bodyOrParams === "object" &&
		bodyOrParams !== null &&
		"body" in bodyOrParams &&
		"codexInstructions" in bodyOrParams;
	let body: RequestBody;
	let resolvedCodexInstructions: string | undefined;
	let resolvedUserConfig: UserConfig;
	let resolvedCodexMode: boolean;
	let resolvedFastSession: boolean;
	let resolvedFastSessionStrategy: FastSessionStrategy;
	let resolvedFastSessionMaxInputItems: number;
	let resolvedDeferFastSessionInputTrimming: boolean;
	let resolvedAllowBackgroundResponses: boolean;

	if (useNamedParams) {
		const namedParams = bodyOrParams as TransformRequestBodyParams;
		body = namedParams.body;
		resolvedCodexInstructions = namedParams.codexInstructions;
		resolvedUserConfig = namedParams.userConfig ?? { global: {}, models: {} };
		resolvedCodexMode = namedParams.codexMode ?? true;
		resolvedFastSession = namedParams.fastSession ?? false;
		resolvedFastSessionStrategy = namedParams.fastSessionStrategy ?? "hybrid";
		resolvedFastSessionMaxInputItems = namedParams.fastSessionMaxInputItems ?? 30;
		resolvedDeferFastSessionInputTrimming =
			namedParams.deferFastSessionInputTrimming ?? false;
		resolvedAllowBackgroundResponses =
			namedParams.allowBackgroundResponses ?? false;
	} else {
		body = bodyOrParams as RequestBody;
		resolvedCodexInstructions = codexInstructions;
		resolvedUserConfig = userConfig;
		resolvedCodexMode = codexMode;
		resolvedFastSession = fastSession;
		resolvedFastSessionStrategy = fastSessionStrategy;
		resolvedFastSessionMaxInputItems = fastSessionMaxInputItems;
		resolvedDeferFastSessionInputTrimming = deferFastSessionInputTrimming;
		resolvedAllowBackgroundResponses = allowBackgroundResponses;
	}

	if (!body || typeof body !== "object") {
		throw new TypeError("transformRequestBody requires body");
	}
	if (typeof resolvedCodexInstructions !== "string") {
		throw new TypeError("transformRequestBody requires codexInstructions");
	}

	const originalModel = body.model;
	const normalizedModel = normalizeModel(body.model);

	// Get model-specific configuration using ORIGINAL model name (config key)
	// This allows per-model options like "gpt-5-codex-low" to work correctly
	const lookupModel = originalModel || normalizedModel;
	const modelConfig = getModelConfig(lookupModel, resolvedUserConfig);
	const normalizedProfile = getModelProfile(normalizedModel);

	// Debug: Log which config was resolved
	logDebug(
			`Model config lookup: "${lookupModel}" → normalized to "${normalizedModel}" for API`,
		{
			hasModelSpecificConfig: !!resolvedUserConfig.models?.[lookupModel],
			resolvedConfig: modelConfig,
		},
	);

	// Normalize model name for API call
	body.model = normalizedModel;
	const shouldUseNormalizedReasoningModel =
		normalizedProfile.promptFamily === "gpt-5-codex" &&
		lookupModel.toLowerCase().includes("codex");
	const reasoningModel = shouldUseNormalizedReasoningModel
		? normalizedModel
		: lookupModel;
	const backgroundModeRequested = assertBackgroundModeCompatibility(
		body,
		resolvedAllowBackgroundResponses,
	);
	const fastSessionInputTrimPlan = resolveFastSessionInputTrimPlan(
		body,
		resolvedFastSession,
		resolvedFastSessionStrategy,
		resolvedFastSessionMaxInputItems,
	);
	// Same precedence resolveReasoningConfig uses: body, then provider
	// options, then config. Only a persistent turn that actually goes out as
	// one skips tuning; an explicit ordinary effort in the body still wins.
	const requestedEffort =
		body.reasoning?.effort ??
		body.providerOptions?.openai?.reasoningEffort ??
		modelConfig.reasoningEffort;
	const shouldApplyFastSessionTuning =
		!backgroundModeRequested &&
		!isPersistentReasoningEffort(requestedEffort) &&
		fastSessionInputTrimPlan.shouldApply;
	const isTrivialTurn = fastSessionInputTrimPlan.isTrivialTurn;
	const shouldDisableToolsForTrivialTurn =
		shouldApplyFastSessionTuning &&
		isTrivialTurn;

	// Codex required fields
	// ChatGPT backend normally requires store=false (confirmed via testing).
	// Background mode is an explicit opt-in compatibility path that preserves stateful storage.
	body.store = backgroundModeRequested ? true : false;
	// Always set stream=true for API - response handling detects original intent
	body.stream = true;

	// Clean up tool definitions (implement strict "require" logic)
	// Filters invalid required fields and ensures empty objects have placeholders
	const collaborationMode = detectCollaborationMode(body);
	if (body.tools) {
		if (shouldDisableToolsForTrivialTurn) {
			body.tools = undefined;
		}
	}
	if (body.tools) {
		body.tools = cleanupToolDefinitions(body.tools);
		body.tools = sanitizePlanOnlyTools(body.tools, collaborationMode);
		body.tools = sanitizeModelIncompatibleTools(body.tools, body.model);
		if (Array.isArray(body.tools) && body.tools.length === 0) {
			body.tools = undefined;
		}
	}

	body.instructions = shouldApplyFastSessionTuning
		? compactInstructionsForFastSession(resolvedCodexInstructions, isTrivialTurn)
		: resolvedCodexInstructions;

	// Prompt caching relies on the host providing a stable prompt_cache_key
	// Host passes its session identifier. We no longer synthesize one here.

	// Filter and transform input
	if (body.input && Array.isArray(body.input)) {
		let inputItems: InputItem[] = body.input;

			if (shouldApplyFastSessionTuning && !resolvedDeferFastSessionInputTrimming) {
				inputItems =
						trimInputForFastSession(inputItems, resolvedFastSessionMaxInputItems, {
							preferLatestUserOnly:
								fastSessionInputTrimPlan.trim?.preferLatestUserOnly ?? false,
						}) ?? inputItems;
			}

		// Debug logging is disabled on the hot path, so only pay for these
		// diagnostic scans when they can actually emit.
		const originalIds: Array<InputItem["id"]> = [];
		if (DEBUG_ENABLED) {
			for (const item of inputItems) {
				if (item?.id) originalIds.push(item.id);
			}
			if (originalIds.length > 0) {
				logDebug(
					`Filtering ${originalIds.length} message IDs from input:`,
					originalIds,
				);
			}
		}

		inputItems = filterInput(inputItems, {
			stripIds: !backgroundModeRequested,
		}) ?? inputItems;
		body.input = inputItems;

		// IDs surviving the filter are always a subset of the originals, so the
		// second scan only runs when an ID was present beforehand. In stateless
		// mode filterInput removes every ID, so the warn branch stays defensive.
		if (DEBUG_ENABLED && originalIds.length > 0) {
			const remainingIds: Array<InputItem["id"]> = [];
			for (const item of body.input) {
				if (item?.id) remainingIds.push(item.id);
			}
			// istanbul ignore next -- filterInput always removes IDs in stateless mode; this is defensive debug code
			if (remainingIds.length > 0 && !backgroundModeRequested) {
				logWarn(
					`WARNING: ${remainingIds.length} IDs still present after filtering:`,
					remainingIds,
				);
			} else {
				logDebug(`Successfully removed all ${originalIds.length} message IDs`);
			}
		}

		if (resolvedCodexMode) {
			// CODEX_MODE: Remove host system prompt, add bridge prompt
			body.input = await filterHostSystemPrompts(body.input);
			body.input = addCodexBridgeMessage(body.input, !!body.tools);
		} else {
			// DEFAULT MODE: Keep original behavior with tool remap message
			body.input = addToolRemapMessage(body.input, !!body.tools);
		}

		// Handle orphaned function_call_output items (where function_call was an item_reference that got filtered)
		// Instead of removing orphans (which causes infinite loops as LLM loses tool results),
		// convert them to messages to preserve context while avoiding API errors
		if (body.input) {
			body.input = normalizeAndInjectToolOutputs(body.input);
		}
	}

	// Configure reasoning (prefer existing body/provider options, then config defaults)
	const reasoningConfig = resolveReasoningConfig(
		reasoningModel,
		modelConfig,
		body,
	);
	body.reasoning = {
		...body.reasoning,
		...reasoningConfig,
	};

	// Configure text verbosity (support user config)
	// Default: "medium" (matches Codex CLI default for all GPT-5 models)
	// Preserve any structured-output `text.format` contract from the host.
	body.text = {
		...body.text,
		verbosity: resolveTextVerbosity(modelConfig, body),
	};

	const promptCacheRetention = resolvePromptCacheRetention(modelConfig, body);
	if (promptCacheRetention !== undefined) {
		body.prompt_cache_retention = promptCacheRetention;
	}

	if (shouldApplyFastSessionTuning) {
		// In fast-session mode, prioritize speed by clamping to minimum reasoning + verbosity.
		// getReasoningConfig normalizes unsupported values per model family.
		const fastReasoning = getReasoningConfig(reasoningModel, {
			reasoningEffort: "none",
			reasoningSummary: "auto",
		});
		body.reasoning = {
			...body.reasoning,
			...fastReasoning,
		};
		body.text = {
			...body.text,
			verbosity: "low",
		};
	}

	// Add include for encrypted reasoning content
	// Default: ["reasoning.encrypted_content"] (required for stateless operation with store=false)
	// This allows reasoning context to persist across turns without server-side storage
	body.include = backgroundModeRequested
		? body.include ??
			body.providerOptions?.openai?.include ??
			modelConfig.include
		: resolveInclude(modelConfig, body);

	// Remove unsupported parameters
	body.max_output_tokens = undefined;
	body.max_completion_tokens = undefined;

	return body;
}



