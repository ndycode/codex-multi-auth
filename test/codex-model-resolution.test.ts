import { describe, expect, it } from "vitest";
import {
	getModelProfile,
	resolveNormalizedModel,
} from "../lib/request/helpers/model-map.js";
import { getReasoningConfig } from "../lib/request/request-transformer.js";
import { DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN } from "../lib/request/error-classification.js";

// The `codex-multi-auth-codex` wrapper (scripts/codex.js) runs before the
// TypeScript build, so it re-implements the model map instead of importing it.
// That duplication drifted once already (GPT-5.6 landed in lib but not the
// wrapper — issue #626), so this suite pins the wrapper's behaviour AND asserts
// it stays in parity with lib/request/helpers/model-map.ts.
//
// The wrapper normally forwards to the real Codex CLI on import; the import-only
// flag lets us load it for its exported helpers without launching anything.
process.env.CODEX_MULTI_AUTH_WRAPPER_IMPORT_ONLY = "1";
const wrapper = (await import("../scripts/codex.js")) as {
	normalizeRequestedModel: (model: string) => string;
	coerceReasoningEffortForModel: (model: string, effort: string) => string;
	resolveModelFamilyForStatus: (model: string) => string | null;
	canonicalizeRequestedModelName: (model: string) => string;
	resolveUnsupportedModelRetryTarget: (
		requestedModel: string | undefined,
		output: string,
		attemptedModels?: string[],
	) => string | undefined;
	WRAPPER_UNSUPPORTED_MODEL_FALLBACK_CHAIN: Record<string, string[]>;
};
// The wrapper reads the flag once, at import. Clear it immediately so it cannot
// leak into subprocesses that other wrapper tests spawn (which need real main()).
delete process.env.CODEX_MULTI_AUTH_WRAPPER_IMPORT_ONLY;

describe("codex.js wrapper — GPT-5.6 model resolution", () => {
	it("maps each tier to its own canonical id", () => {
		expect(wrapper.normalizeRequestedModel("gpt-5.6-sol")).toBe("gpt-5.6-sol");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-terra")).toBe("gpt-5.6-terra");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-luna")).toBe("gpt-5.6-luna");
	});

	it("treats bare `gpt-5.6` and provider-prefixed ids as flagship Sol", () => {
		expect(wrapper.normalizeRequestedModel("gpt-5.6")).toBe("gpt-5.6-sol");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-high")).toBe("gpt-5.6-sol");
		expect(wrapper.normalizeRequestedModel("openai/gpt-5.6")).toBe("gpt-5.6-sol");
	});

	it("keeps effort aliases on their own tier", () => {
		expect(wrapper.normalizeRequestedModel("gpt-5.6-terra-xhigh")).toBe("gpt-5.6-terra");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-luna-max")).toBe("gpt-5.6-luna");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-sol-ultra")).toBe("gpt-5.6-sol");
	});

	it("resolves unrecognised 5.6 ids to a 5.6 tier, never silently to 5.5", () => {
		expect(wrapper.normalizeRequestedModel("gpt-5.6-terra-fast")).toBe("gpt-5.6-terra");
		expect(wrapper.normalizeRequestedModel("gpt-5.6-sol-2026-06-26")).toBe("gpt-5.6-sol");
	});

	it("keeps the legacy `gpt-5` alias on the living 5.x flagship and routes retired Codex Max to its replacement", () => {
		expect(wrapper.normalizeRequestedModel("gpt-5")).toBe("gpt-5.6-sol");
		expect(wrapper.normalizeRequestedModel("gpt-5.1-codex-max")).toBe("gpt-5.6-sol");
	});

	it("buckets 5.6 into the gpt-5.2 prompt family for status", () => {
		expect(wrapper.resolveModelFamilyForStatus("gpt-5.6-sol")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("gpt-5.6-luna")).toBe("gpt-5.2");
	});

	it("strips 5.6 effort suffixes when canonicalizing", () => {
		expect(wrapper.canonicalizeRequestedModelName("gpt-5.6-sol-max")).toBe("gpt-5.6-sol");
		expect(wrapper.canonicalizeRequestedModelName("gpt-5.6-terra-ultra")).toBe(
			"gpt-5.6-terra",
		);
	});
});

describe("codex.js wrapper — GPT-6 Astra and Daybreak resolution", () => {
	it("maps the flagship to its own id and the retired aeon slug to it", () => {
		expect(wrapper.normalizeRequestedModel("gpt-6-astra")).toBe("gpt-6-astra");
		expect(wrapper.normalizeRequestedModel("gpt-6-astra-aeon")).toBe(
			"gpt-6-astra",
		);
	});

	it("treats bare `gpt-6`, `astra`, and provider-prefixed ids as the flagship", () => {
		expect(wrapper.normalizeRequestedModel("gpt-6")).toBe("gpt-6-astra");
		expect(wrapper.normalizeRequestedModel("astra")).toBe("gpt-6-astra");
		expect(wrapper.normalizeRequestedModel("openai/gpt-6")).toBe("gpt-6-astra");
	});

	it("resolves unrecognised GPT-6 ids to Astra, never silently to the default", () => {
		expect(wrapper.normalizeRequestedModel("gpt-6-astra-pro")).toBe("gpt-6-astra");
		expect(wrapper.normalizeRequestedModel("gpt-6-astra-2026-09-03")).toBe(
			"gpt-6-astra",
		);
		expect(wrapper.normalizeRequestedModel("gpt-6-turbo")).toBe("gpt-6-astra");
	});

	it("resolves Daybreak slugs instead of dropping them onto 5.5", () => {
		expect(wrapper.normalizeRequestedModel("gpt-daybreak-red-latest")).toBe(
			"gpt-daybreak-red-latest",
		);
		expect(wrapper.normalizeRequestedModel("gpt-daybreak-teal")).toBe(
			"gpt-daybreak-blue-latest",
		);
	});

	it("buckets GPT-6 and Daybreak into the gpt-5.2 prompt family for status", () => {
		expect(wrapper.resolveModelFamilyForStatus("gpt-6-astra")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("gpt-6-astra-aeon")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("gpt-6-sol")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("gpt-6-luna")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("gpt-daybreak-red-latest")).toBe(
			"gpt-5.2",
		);
	});

	it("classifies a provider-qualified id, which every branch is a startsWith", () => {
		// `resolveStatusModel` passes the raw `--model` value through, so
		// `openai/gpt-6` arrives intact. Before the prefix was stripped it matched
		// no branch and returned null, dropping status routing back to
		// `activeIndex` instead of the family index. This was never GPT-6 specific.
		expect(wrapper.resolveModelFamilyForStatus("openai/gpt-6")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("openai/gpt-6-astra")).toBe(
			"gpt-5.2",
		);
		expect(wrapper.resolveModelFamilyForStatus("openai/gpt-5.6-sol")).toBe(
			"gpt-5.2",
		);
		// `gpt-5.1` is retired and runs on `gpt-5.6-sol`, so it reports that family.
		expect(wrapper.resolveModelFamilyForStatus("openai/gpt-5.1")).toBe("gpt-5.2");
		expect(wrapper.resolveModelFamilyForStatus("models/gpt-5.3-codex")).toBe(
			"gpt-5.2",
		);
	});

	it("strips GPT-6 effort suffixes when canonicalizing", () => {
		expect(wrapper.canonicalizeRequestedModelName("gpt-6-astra-max")).toBe(
			"gpt-6-astra",
		);
		expect(wrapper.canonicalizeRequestedModelName("gpt-6.1-sol-ultra")).toBe(
			"gpt-6.1-sol",
		);
	});
});

describe("codex.js wrapper — reasoning-effort coercion", () => {
	it("upgrades `none`/`minimal` (rejected by 5.6) to a supported effort", () => {
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-sol", "none")).toBe("low");
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-terra", "minimal")).toBe("low");
	});

	it("never emits `ultra` on the wire — it rewrites to `max`", () => {
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-sol", "ultra")).toBe("max");
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-terra", "ultra")).toBe("max");
		// Luna has no `ultra`; it steps down to `max` too.
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-luna", "ultra")).toBe("max");
	});

	it("passes `max` through where supported", () => {
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-sol", "max")).toBe("max");
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.6-luna", "max")).toBe("max");
	});

	it("gives a retired 5.5-era id its replacement's effort ceiling", () => {
		// `gpt-5.5` topped out at `xhigh`; it now runs on 6 Sol, which accepts
		// `max` natively and `ultra` via the wire rewrite. `gpt-5.5-pro` runs on
		// Astra, which takes the same ladder.
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.5", "max")).toBe("max");
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.5", "ultra")).toBe("max");
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.5-pro", "ultra")).toBe("max");
	});

	it("gives a retired id its replacement's effort ceiling", () => {
		// `gpt-5.1` topped out at `high`; it now runs on 5.6 Sol, which accepts
		// `ultra` and sends it as `max`.
		expect(wrapper.coerceReasoningEffortForModel("gpt-5.1", "ultra")).toBe("max");
	});
});

// The strongest guard: for a matrix of model ids the wrapper must resolve
// exactly what lib does. A future model-map edit that forgets the wrapper fails
// here instead of silently shipping a divergent CLI path.
describe("codex.js wrapper — parity with lib/request/helpers/model-map", () => {
	const MODEL_IDS = [
		"gpt-6",
		"gpt6",
		"gpt-6.3",
		"gpt-6.3-astra",
		"gpt-6.3-astra-max",
		"gpt-6.3-astra-ultra",
		"openai/gpt-6.3-astra-high",
		"gpt6.3-astra",
		"gpt-6.3-sol",
		"gpt-6.2",
		"gpt-6.2-sol",
		"gpt-6.2-sol-max",
		"gpt-6.2-sol-ultra",
		"gpt-6.2-astra",
		"gpt-6.2-astra-ultra",
		"openai/gpt-6.2-astra-high",
		"gpt-6.2-astra-2026-11-17",
		"gpt6.2-sol",
		"gpt-6.1",
		"gpt-6.1-sol",
		"gpt-6.1-sol-low",
		"gpt-6.1-sol-ultra",
		"gpt-6.1-sol-2026-09-29",
		"gpt-6.1-luna",
		"gpt6.1-sol",
		"GPT 6.1 Sol",
		"openai/gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.1-terra-low",
		"gpt-6.1-terra-ultra",
		"gpt-6.1-terra-2026-10-26",
		"gpt6.1-terra",
		"GPT 6.1 Terra",
		"openai/gpt-6.1-terra",
		"gpt-6-astra",
		"gpt-6-astra-aeon",
		"gpt-6-astra-max",
		"gpt-6-astra-ultra",
		"gpt-6-astra-aeon-xhigh",
		"gpt-6-astra-pro",
		"gpt-6-astra-2026-09-03",
		"astra",
		"astra-aeon",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6-sol-ultra",
		"gpt-6-luna-max",
		"gpt-6-sol-2026-09-22",
		"gpt6-luna",
		"GPT 6 Sol",
		"gpt-6-terra",
		"openai/gpt-6-luna",
		"openai/gpt-6",
		"gpt-6-codex",
		"gpt-daybreak-blue-latest",
		"gpt-daybreak-red-latest",
		"daybreak-red",
		"daybreak-blue-high",
		"gpt-daybreak-teal",
		"gpt-5.6",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-5.6-sol-max",
		"gpt-5.6-luna-max",
		"gpt-5.6-terra-fast",
		"openai/gpt-5.6",
		"gpt-5",
		"gpt-5-pro",
		"gpt-5.5",
		"gpt-5.5-pro",
		"gpt-5.5-2026-04-23",
		"gpt-5.5-high",
		"gpt-5.4",
		"gpt-5.4-mini",
		"gpt-5.2",
		"gpt-5.1",
		"gpt-5.3-codex",
		"gpt-5.1-codex-max",
		"codex-max",
	];

	it.each(MODEL_IDS)("normalizes `%s` the same as lib", (id) => {
		expect(wrapper.normalizeRequestedModel(id)).toBe(resolveNormalizedModel(id));
	});

	// Effort coercion parity across the tiers whose supported-effort sets the
	// wrapper mirrors. lib's getReasoningConfig applies the same fallback + the
	// ultra->max wire rewrite, so the two must agree for every known effort.
	const COERCION_MODELS = [
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6-astra",
		"gpt-6-astra-aeon",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-daybreak-blue-latest",
		"gpt-daybreak-red-latest",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-5.5",
		"gpt-5.5-pro",
		"gpt-5.4",
		"gpt-5.1",
		"gpt-5.3-codex",
	];
	const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

	for (const model of COERCION_MODELS) {
		it.each(EFFORTS)(`coerces ${model} + %s the same as lib`, (effort) => {
			expect(wrapper.coerceReasoningEffortForModel(model, effort)).toBe(
				getReasoningConfig(model, { reasoningEffort: effort }).effort,
			);
		});
	}
});

describe("codex.js wrapper — status family for codex ids", () => {
	it("reports the family the proxy keys a codex request under", () => {
		// The proxy builds a /codex/responses context with
		// `family: getModelFamily(model)`, so status must read the same key. This
		// test used to pin `codex` on the belief that /codex/responses buckets
		// there; the proxy never did (it wrote `gpt-5-codex` before the codex
		// models were retired and writes `gpt-5.2` now), so status read a key
		// nothing updated.
		for (const id of ["gpt-6-codex", "gpt-5.3-codex", "codex-max", "gpt-5.1-codex-mini", "codex-mini-latest"]) {
			expect(wrapper.resolveModelFamilyForStatus(id), id).toBe(
				getModelProfile(id).promptFamily,
			);
		}
		// Routing still sends it to the model codex ids run on, same as lib. With
		// every codex model retired that is 5.6 Sol, on the gpt-5.2 prompt family.
		expect(wrapper.normalizeRequestedModel("gpt-6-codex")).toBe(
			resolveNormalizedModel("gpt-6-codex"),
		);
		expect(resolveNormalizedModel("gpt-6-codex")).toBe("gpt-5.6-sol");
		expect(getModelProfile("gpt-6-codex").promptFamily).toBe("gpt-5.2");
	});
});

describe("codex.js wrapper — unsupported-model fallback chain parity", () => {
	// The wrapper keeps its OWN table (WRAPPER_UNSUPPORTED_MODEL_FALLBACK_CHAIN)
	// because it runs before the TypeScript build. It shipped without the GPT-6
	// rows lib got, so `codex-multi-auth-codex --model gpt-6-astra` on an
	// unentitled account exited with the failure code while the plugin-host path
	// retried, and docs advertised the retry for both.
	//
	// The tables share the same explicit rows and spread the same retired map,
	// so they must now be identical outright — not just on the GPT-6 rows.
	it("carries the same fallback table as lib", () => {
		expect(wrapper.WRAPPER_UNSUPPORTED_MODEL_FALLBACK_CHAIN).toEqual(
			DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN,
		);
	});

	it("resolves the bare GPT-6.2 alias before choosing its fallback", () => {
		const unsupported =
			"model is not supported when using codex with a chatgpt account";
		expect(
			wrapper.resolveUnsupportedModelRetryTarget("gpt-6.2", unsupported, [
				"gpt-6.2",
			]),
		).toBe("gpt-6.1-sol");
	});
});
