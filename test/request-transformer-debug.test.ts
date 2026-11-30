import { afterEach, describe, expect, it, vi } from "vitest";
import type { InputItem } from "../lib/types.js";

const HOST_PROMPT = "HOST CODEX PROMPT FIXTURE TEXT";
vi.mock("../lib/prompts/host-codex-prompt.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/prompts/host-codex-prompt.js")>();
	return {
		...actual,
		getHostCodexPrompt: async () => HOST_PROMPT,
	};
});

interface LogCall {
	level: string;
	message: string;
}

async function loadTransformerWithLogging(env: Record<string, string>) {
	vi.resetModules();
	vi.unstubAllEnvs();
	vi.stubEnv("DEBUG_CODEX_PLUGIN", "0");
	vi.stubEnv("ENABLE_PLUGIN_REQUEST_LOGGING", "0");
	for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
	const logger = await import("../lib/logger.js");
	const calls: LogCall[] = [];
	logger.initLogger({
		app: {
			log: ({ body }) => {
				calls.push({ level: body.level, message: body.message });
			},
		},
	});
	const transformer = await import("../lib/request/request-transformer.js");
	return { calls, transformer };
}

const input: InputItem[] = [
	{ id: "msg_1", type: "message", role: "user", content: "hello" },
	{ id: "rs_2", type: "message", role: "assistant", content: "world" },
];

describe("request transformer input diagnostics", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("keeps output unchanged without emitting disabled diagnostics", async () => {
		const { calls, transformer } = await loadTransformerWithLogging({
			CODEX_PLUGIN_LOG_LEVEL: "debug",
		});
		const result = await transformer.transformRequestBody({ model: "gpt-5", input }, "instructions");
		expect(result.input?.map((item) => item.content)).toEqual(["hello", "world"]);
		expect(result.input?.every((item) => !("id" in item))).toBe(true);
		expect(calls.some((call) => call.message.includes("message IDs"))).toBe(false);
	});

	it("emits input diagnostics when debug logging is enabled", async () => {
		const { calls, transformer } = await loadTransformerWithLogging({
			DEBUG_CODEX_PLUGIN: "1",
			CODEX_PLUGIN_LOG_LEVEL: "debug",
		});
		const result = await transformer.transformRequestBody({ model: "gpt-5", input }, "instructions");
		expect(result.input?.map((item) => item.content)).toEqual(["hello", "world"]);
		expect(calls.some((call) => call.level === "debug" && call.message.includes("Filtering 2 message IDs"))).toBe(true);
		expect(calls.some((call) => call.level === "debug" && call.message.includes("Successfully removed all 2 message IDs"))).toBe(true);
	});

	it("emits input diagnostics when request logging is enabled", async () => {
		const { calls, transformer } = await loadTransformerWithLogging({
			ENABLE_PLUGIN_REQUEST_LOGGING: "1",
			CODEX_PLUGIN_LOG_LEVEL: "debug",
		});
		const result = await transformer.transformRequestBody({ model: "gpt-5", input }, "instructions");
		expect(result.input?.map((item) => item.content)).toEqual(["hello", "world"]);
		expect(calls.some((call) => call.level === "debug" && call.message.includes("Filtering 2 message IDs"))).toBe(true);
	});
});
