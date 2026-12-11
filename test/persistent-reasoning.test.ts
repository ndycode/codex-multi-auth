import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Keep transformer cases off the network: codex mode loads the host prompt.
vi.mock("../lib/prompts/host-codex-prompt.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/prompts/host-codex-prompt.js")>();
	return { ...actual, getHostCodexPrompt: async () => "Synthetic host instructions" };
});
import {
	PERSISTENT_STREAM_STALL_TIMEOUT_MS,
	isPersistentReasoningEffort,
	resolveStreamStallTimeoutMs,
	stripModelEffortSuffix,
	toCatalogReasoningEffort,
} from "../lib/constants.js";
import {
	getModelProfile,
	getNormalizedModel,
	resolveNormalizedModel,
	resolveProbeReasoningEffort,
} from "../lib/request/helpers/model-map.js";
import {
	getModelConfig,
	getReasoningConfig,
	resolveFastSessionInputTrimPlan,
	transformRequestBody,
} from "../lib/request/request-transformer.js";
import { mergeCatalogModels } from "../lib/runtime/catalog-capabilities.js";
import {
	buildVisibleModelUnion,
	modelEntitlements,
	supportsModelSettings,
} from "../lib/model-route-policy.js";
import type { RequestBody } from "../lib/types.js";

process.env.CODEX_MULTI_AUTH_WRAPPER_IMPORT_ONLY = "1";
const wrapper = (await import("../scripts/codex.js")) as {
	normalizeRequestedModel: (model: string) => string;
	coerceReasoningEffortForModel: (model: string, effort: string) => string;
	resolveUnsupportedModelRetryTarget: (
		requestedModel: string | undefined,
		output: string,
		attemptedModels?: string[],
		options?: { reasoningEffort?: string | null },
	) => string | undefined;
	WRAPPER_UNSUPPORTED_MODEL_FALLBACK_CHAIN: Record<string, string[]>;
	readEffectiveCodexConfigValue: (
		rawConfig: string,
		key: string,
		profileOverride?: string | null,
	) => string | null;
};
delete process.env.CODEX_MULTI_AUTH_WRAPPER_IMPORT_ONLY;

const PERSISTENT_TURN_BUDGET = {
	instructions: "Work until the deadline.",
	deadline_template: "Finish by {{ deadline }}.",
	budget_seconds: 3600,
	refresh_interval_seconds: 300,
};

describe("persistent reasoning effort", () => {
	describe("names", () => {
		it("treats both the local and the wire spelling as persistent", () => {
			expect(isPersistentReasoningEffort("persistent")).toBe(true);
			expect(isPersistentReasoningEffort(" Disabled ")).toBe(true);
			expect(isPersistentReasoningEffort("max")).toBe(false);
			expect(isPersistentReasoningEffort(undefined)).toBe(false);
			expect(toCatalogReasoningEffort("disabled")).toBe("persistent");
			expect(toCatalogReasoningEffort("high")).toBe("high");
			expect(toCatalogReasoningEffort(undefined)).toBeUndefined();
		});

		it("strips a -persistent suffix like any other effort", () => {
			expect(stripModelEffortSuffix("gpt-6.3-astra-persistent")).toBe("gpt-6.3-astra");
			expect(getNormalizedModel("gpt-6.3-astra-persistent")).toBe("gpt-6.3-astra");
			expect(resolveNormalizedModel("openai/gpt-6.3-astra-persistent")).toBe("gpt-6.3-astra");
		});
	});

	describe("request reasoning", () => {
		it("is advertised by 6.3 Astra only", () => {
			expect(getModelProfile("gpt-6.3-astra").supportedReasoningEfforts).toContain(
				"persistent",
			);
			expect(getModelProfile("gpt-6.2-astra").supportedReasoningEfforts).not.toContain(
				"persistent",
			);
		});

		it("sends persistent as disabled, matching upstream Codex", () => {
			expect(
				getReasoningConfig("gpt-6.3-astra", { reasoningEffort: "persistent" }).effort,
			).toBe("disabled");
		});

		it("never steps persistent down on a model that does not list it", () => {
			for (const model of ["gpt-6.2-astra", "gpt-6-luna", "gpt-5.6-sol"]) {
				expect(
					getReasoningConfig(model, { reasoningEffort: "persistent" }).effort,
					model,
				).toBe("disabled");
			}
		});

		it("keeps quota probes cheap", () => {
			expect(resolveProbeReasoningEffort("gpt-6.3-astra")).toBe("low");
		});

		it("reads the effort from a -persistent model id", () => {
			expect(getModelConfig("gpt-6.3-astra-persistent").reasoningEffort).toBe(
				"persistent",
			);
		});

		it("keeps the suffix effort when an exact entry sets other options only", () => {
			const config = {
				global: { reasoningEffort: "medium" as const },
				models: { "gpt-6.3-astra-persistent": { options: { textVerbosity: "low" as const } } },
			};
			expect(getModelConfig("gpt-6.3-astra-persistent", config)).toMatchObject({
				reasoningEffort: "persistent",
				textVerbosity: "low",
			});
			// An explicit effort on that entry still wins.
			expect(
				getModelConfig("gpt-6.3-astra-persistent", {
					global: {},
					models: { "gpt-6.3-astra-persistent": { options: { reasoningEffort: "high" } } },
				}).reasoningEffort,
			).toBe("high");
			// A global effort does not override the suffix on the variant path either.
			expect(
				getModelConfig("gpt-6.3-astra-persistent", { global: { reasoningEffort: "low" }, models: {} })
					.reasoningEffort,
			).toBe("persistent");
		});

		it("keeps a body that already carries the wire name", async () => {
			const body: RequestBody = {
				model: "gpt-6.3-astra",
				input: [],
				reasoning: { effort: "disabled" },
			};
			const result = await transformRequestBody(body, "instructions");
			expect(result.reasoning?.effort).toBe("disabled");
		});

		it("turns a persistent config variant into the wire name", async () => {
			const result = await transformRequestBody(
				{ model: "gpt-6.3-astra-persistent", input: [] },
				"instructions",
			);
			expect(result.model).toBe("gpt-6.3-astra");
			expect(result.reasoning?.effort).toBe("disabled");
		});

		it("is not clamped by fast-session mode", async () => {
			const body: RequestBody = {
				model: "gpt-6.3-astra",
				input: [],
				reasoning: { effort: "persistent" },
			};
			expect(resolveFastSessionInputTrimPlan(body, true, "always", 30).shouldApply).toBe(
				false,
			);
			const result = await transformRequestBody(
				body,
				"instructions",
				{ global: {}, models: {} },
				true,
				true,
				"always",
			);
			expect(result.reasoning?.effort).toBe("disabled");

			const ordinary = await transformRequestBody(
				{ model: "gpt-6.3-astra", input: [], reasoning: { effort: "high" } },
				"instructions",
				{ global: {}, models: {} },
				true,
				true,
				"always",
			);
			expect(ordinary.reasoning?.effort).toBe("low");
		});

		it("lets an ordinary body effort win over a persistent provider option", async () => {
			const body: RequestBody = {
				model: "gpt-6.3-astra",
				input: [],
				reasoning: { effort: "high" },
				providerOptions: { openai: { reasoningEffort: "persistent" } },
			};
			expect(resolveFastSessionInputTrimPlan(body, true, "always", 30).shouldApply).toBe(true);
			const result = await transformRequestBody(
				body,
				"instructions",
				{ global: {}, models: {} },
				true,
				true,
				"always",
			);
			expect(result.reasoning?.effort).toBe("low");
			// A body effort also beats the -persistent suffix.
			expect(
				resolveFastSessionInputTrimPlan(
					{ model: "gpt-6.3-astra-persistent", input: [], reasoning: { effort: "high" } },
					true,
					"always",
					30,
				).shouldApply,
			).toBe(true);
		});
	});

	describe("stream stall timeout", () => {
		it("widens to Codex's idle window for persistent turns only", () => {
			expect(PERSISTENT_STREAM_STALL_TIMEOUT_MS).toBe(300_000);
			expect(resolveStreamStallTimeoutMs(45_000, "disabled")).toBe(300_000);
			expect(resolveStreamStallTimeoutMs(45_000, "persistent")).toBe(300_000);
			expect(resolveStreamStallTimeoutMs(900_000, "disabled")).toBe(900_000);
			expect(resolveStreamStallTimeoutMs(45_000, "high")).toBe(45_000);
			expect(resolveStreamStallTimeoutMs(45_000, undefined)).toBe(45_000);
		});
	});

	describe("model catalog", () => {
		const catalogModel = (efforts: string[], extra: Record<string, unknown> = {}) => ({
			slug: "gpt-6.3-astra",
			supported_reasoning_levels: efforts.map((effort) => ({ effort })),
			model_messages: {
				persistent_instructions: "Keep going.",
				persistent_turn_budget: PERSISTENT_TURN_BUDGET,
			},
			...extra,
		});

		it("keeps persistent_turn_budget and the persistent level when merging accounts", () => {
			const merged = mergeCatalogModels([
				catalogModel(["high", "persistent"]),
				catalogModel(["high"]),
			]);
			expect(merged?.model_messages).toEqual({
				persistent_instructions: "Keep going.",
				persistent_turn_budget: PERSISTENT_TURN_BUDGET,
			});
			expect(
				(merged?.supported_reasoning_levels as Array<{ effort: string }>).map(
					(level) => level.effort,
				),
			).toEqual(["high", "persistent"]);
		});

		it("keeps the fields in the picker union", () => {
			const [model] = buildVisibleModelUnion([
				{
					id: "oauth",
					kind: "oauth",
					priority: 0,
					enabled: true,
					visibleModels: null,
					models: [catalogModel(["persistent"])],
				},
			]);
			expect(model?.model_messages).toMatchObject({
				persistent_turn_budget: PERSISTENT_TURN_BUDGET,
			});
		});

		it("matches routing on the catalog name and keeps the probe status", () => {
			const model = catalogModel(["persistent"], {
				capability_probe_status: { "effort:persistent": "verified" },
			});
			expect(supportsModelSettings(model, "persistent")).toBe(true);
			expect(supportsModelSettings(model, toCatalogReasoningEffort("disabled"))).toBe(true);
			expect(modelEntitlements(model).probes).toEqual({
				"effort:persistent": "verified",
			});
		});
	});

	describe("config templates", () => {
		it("offer a persistent variant for 6.3 Astra", () => {
			const modern = JSON.parse(readFileSync("config/codex-modern.json", "utf8"));
			expect(
				modern.provider.openai.models["gpt-6.3-astra"].variants.persistent.reasoningEffort,
			).toBe("persistent");
			const legacy = JSON.parse(readFileSync("config/codex-legacy.json", "utf8"));
			expect(
				legacy.provider.openai.models["gpt-6.3-astra-persistent"].options.reasoningEffort,
			).toBe("persistent");
		});
	});

	describe("codex.js wrapper", () => {
		it("passes persistent through to Codex untouched", () => {
			for (const model of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-luna"]) {
				expect(wrapper.coerceReasoningEffortForModel(model, "persistent"), model).toBe(
					"persistent",
				);
			}
			expect(wrapper.normalizeRequestedModel("gpt-6.3-astra-persistent")).toBe(
				"gpt-6.3-astra",
			);
		});

		const unsupported =
			"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";

		it("still retries an ordinary turn on 6.2 Astra", () => {
			expect(
				wrapper.resolveUnsupportedModelRetryTarget("gpt-6.3-astra", unsupported, [], {
					reasoningEffort: "high",
				}),
			).toBe("gpt-6.2-astra");
			expect(
				wrapper.resolveUnsupportedModelRetryTarget("gpt-6.3-astra", unsupported),
			).toBe("gpt-6.2-astra");
		});

		it("does not retry a persistent turn on a model that cannot run it", () => {
			for (const effort of ["persistent", '"persistent"', "disabled"]) {
				expect(
					wrapper.resolveUnsupportedModelRetryTarget("gpt-6.3-astra", unsupported, [], {
						reasoningEffort: effort,
					}),
					effort,
				).toBeUndefined();
			}
		});

		it("reads the effort Codex actually applies from config.toml", () => {
			const config = [
				'model = "gpt-6.3-astra"',
				"",
				"[profiles.long]",
				'model_reasoning_effort = "persistent"',
				"",
				'[profiles."quick"]',
				"model_reasoning_effort = 'low' # fast",
			].join("\n");
			const read = wrapper.readEffectiveCodexConfigValue;
			// An inactive profile does not count.
			expect(read(config, "model_reasoning_effort")).toBeNull();
			expect(read(config, "model_reasoning_effort", "long")).toBe("persistent");
			expect(read(config, "model_reasoning_effort", "quick")).toBe("low");
			expect(read(`profile = "long"
${config}`, "model_reasoning_effort")).toBe("persistent");
			expect(read(`model_reasoning_effort = "high"
${config}`, "model_reasoning_effort")).toBe(
				"high",
			);
			expect(
				read(`model_reasoning_effort = "high"
${config}`, "model_reasoning_effort", "long"),
			).toBe("persistent");
		});

		it("keeps a persistent turn on a fallback that supports it", () => {
			const chain = wrapper.WRAPPER_UNSUPPORTED_MODEL_FALLBACK_CHAIN;
			const original = chain["gpt-6.2-astra"];
			chain["gpt-6.2-astra"] = ["gpt-6.2-sol", "gpt-6.3-astra"];
			try {
				expect(
					wrapper.resolveUnsupportedModelRetryTarget(
						"gpt-6.2-astra",
						"The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
						[],
						{ reasoningEffort: "persistent" },
					),
				).toBe("gpt-6.3-astra");
			} finally {
				chain["gpt-6.2-astra"] = original ?? [];
			}
		});
	});
});
