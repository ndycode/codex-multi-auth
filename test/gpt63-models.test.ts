import { describe, expect, it } from "vitest";
import {
	DEFAULT_MODEL,
	getModelCapabilities,
	getModelProfile,
	getNormalizedModel,
	isKnownModel,
	resolveNormalizedModel,
	resolveProbeReasoningEffort,
} from "../lib/request/helpers/model-map.js";
import { getReasoningConfig } from "../lib/request/request-transformer.js";
import {
	UNESTIMATED_ROUTABLE_MODELS,
	getEffectiveContextWindow,
} from "../lib/context-budget/model-context-windows.js";
import {
	CHATGPT_CODEX_UNSUPPORTED_MODEL_CODE,
	getUnsupportedCodexModelInfo,
	isEntitlementError,
	isModelAtCapacityError,
	isUnsupportedCodexModelForChatGpt,
	isWorkspaceDisabledError,
	resolveUnsupportedCodexFallbackModel,
} from "../lib/request/error-classification.js";
import { handleErrorResponse } from "../lib/request/fetch-helpers.js";
import { classifyCapabilityFailure } from "../lib/runtime/runtime-capability-failures.js";
import {
	UNPRICED_ROUTABLE_MODELS,
	estimateUsageCostUsd,
	getUsageModelPricing,
} from "../lib/usage/pricing.js";

const GPT_63_EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
	"persistent",
] as const;

// The body the ChatGPT-account Codex backend returned on 2026-12-12 for a
// gpt-6.3-astra request: HTTP 400, code model_not_found, subreason
// model_not_in_accessible_catalog.
const CATALOG_MISS_BODY = {
	error: {
		message:
			"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.",
		type: "invalid_request_error",
		code: "model_not_found",
		subreason: "model_not_in_accessible_catalog",
	},
};
const CATALOG_MISS_TEXT = JSON.stringify(CATALOG_MISS_BODY);

describe("GPT-6.3 Astra", () => {
	describe("model resolution", () => {
		it("registers the canonical id", () => {
			expect(getNormalizedModel("gpt-6.3-astra")).toBe("gpt-6.3-astra");
			expect(isKnownModel("gpt-6.3-astra")).toBe(true);
		});

		it("routes every 6.3 spelling to 6.3 Astra, not the 6.0 flagship", () => {
			const ids = [
				"gpt-6.3-astra",
				"gpt-6.3",
				"gpt-6.3-high",
				"gpt-6.3-astra-max",
				"gpt-6.3-astra-ultra",
				"openai/gpt-6.3-astra",
				"gpt6.3-astra",
				"GPT 6.3 Astra",
				"gpt-6.3-astra-2026-12-11",
				// Astra is the only 6.3 tier.
				"gpt-6.3-sol",
			];
			for (const id of ids) {
				expect(resolveNormalizedModel(id), id).toBe("gpt-6.3-astra");
			}
		});

		it("keeps 6.2 and older Astra ids on their own models", () => {
			expect(resolveNormalizedModel("gpt-6.2-astra")).toBe("gpt-6.2-astra");
			expect(resolveNormalizedModel("gpt-6.2")).toBe("gpt-6.2-sol");
			expect(resolveNormalizedModel("gpt-6-astra")).toBe("gpt-6-astra");
			expect(resolveNormalizedModel("astra")).toBe("gpt-6-astra");
		});

		it("does not become the default", () => {
			expect(DEFAULT_MODEL).toBe("gpt-6.1-sol");
			expect(resolveNormalizedModel(undefined)).toBe(DEFAULT_MODEL);
		});
	});

	describe("reasoning and profile metadata", () => {
		it("keeps the 6.2 Astra ladder, adds persistent, and keeps its capabilities", () => {
			const profile = getModelProfile("gpt-6.3-astra");
			expect(profile.supportedReasoningEfforts).toEqual(GPT_63_EFFORTS);
			expect(profile.defaultReasoningEffort).toBe("medium");
			expect(profile.promptFamily).toBe("gpt-5.2");
			expect(getModelCapabilities("gpt-6.3-astra")).toEqual(
				getModelCapabilities("gpt-6.2-astra"),
			);
		});

		it("coerces none up to low and sends ultra as max", () => {
			expect(getReasoningConfig("gpt-6.3-astra", {}).effort).toBe("medium");
			expect(
				getReasoningConfig("gpt-6.3-astra", { reasoningEffort: "none" }).effort,
			).toBe("low");
			expect(
				getReasoningConfig("gpt-6.3-astra", { reasoningEffort: "ultra" }).effort,
			).toBe("max");
			expect(resolveProbeReasoningEffort("gpt-6.3-astra")).toBe("low");
		});
	});

	describe("pricing and context budget", () => {
		it("reports cost as unknown because no 6.3 rate is published", () => {
			expect(UNPRICED_ROUTABLE_MODELS).toContain("gpt-6.3-astra");
			expect(getUsageModelPricing("gpt-6.3-astra")).toBeNull();
			expect(
				estimateUsageCostUsd("gpt-6.3-astra", {
					inputTokens: 1_000,
					cachedInputTokens: 0,
					outputTokens: 1_000,
					reasoningTokens: 0,
				}),
			).toBeNull();
		});

		it("stays unestimated unless the user sets an override", () => {
			expect(UNESTIMATED_ROUTABLE_MODELS).toContain("gpt-6.3-astra");
			expect(getEffectiveContextWindow("gpt-6.3-astra", undefined)).toBeNull();
			expect(
				getEffectiveContextWindow("gpt-6.3-astra-ultra", {
					"gpt-6.3-astra": 1_050_000,
				}),
			).toEqual({ tokens: 1_050_000, source: "override" });
		});
	});

	describe("ChatGPT-account catalog miss", () => {
		it("is an unsupported model, not quota, capacity, entitlement or a dead workspace", () => {
			expect(isUnsupportedCodexModelForChatGpt(400, CATALOG_MISS_TEXT)).toBe(true);
			expect(getUnsupportedCodexModelInfo(CATALOG_MISS_BODY)).toMatchObject({
				isUnsupported: true,
				unsupportedModel: "gpt-6.3-astra",
			});
			expect(isEntitlementError("model_not_found", CATALOG_MISS_TEXT)).toBe(false);
			expect(isModelAtCapacityError(400, CATALOG_MISS_TEXT)).toBe(false);
			expect(isWorkspaceDisabledError(400, "model_not_found", CATALOG_MISS_TEXT)).toBe(
				false,
			);
			expect(classifyCapabilityFailure(400, CATALOG_MISS_BODY)).toBe("model");
		});

		it("normalizes to the unsupported-model payload without a rate-limit signal", async () => {
			const { response, rateLimit, errorBody } = await handleErrorResponse(
				new Response(CATALOG_MISS_TEXT, { status: 400 }),
			);
			expect(response.status).toBe(400);
			expect(rateLimit).toBeUndefined();
			expect(errorBody).toMatchObject({
				error: {
					code: CHATGPT_CODEX_UNSUPPORTED_MODEL_CODE,
					unsupported_model: "gpt-6.3-astra",
				},
			});
			expect(getUnsupportedCodexModelInfo(errorBody).isUnsupported).toBe(true);
		});

		it("falls back to 6.2 Astra first when fallback is opted in", () => {
			const attempted = new Set(["gpt-6.3-astra"]);
			const options = {
				errorBody: CATALOG_MISS_BODY,
				attemptedModels: attempted,
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: true,
			};
			expect(
				resolveUnsupportedCodexFallbackModel({
					...options,
					requestedModel: "gpt-6.3-astra",
				}),
			).toBe("gpt-6.2-astra");
			attempted.add("gpt-6.2-astra");
			expect(
				resolveUnsupportedCodexFallbackModel({
					...options,
					requestedModel: "gpt-6.2-astra",
				}),
			).toBe("gpt-6.2-sol");
		});

		it("does not fall back when fallback is off", () => {
			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: "gpt-6.3-astra",
					errorBody: CATALOG_MISS_BODY,
					attemptedModels: new Set(["gpt-6.3-astra"]),
					fallbackOnUnsupportedCodexModel: false,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBeUndefined();
		});
	});
});
