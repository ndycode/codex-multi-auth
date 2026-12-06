import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeWithRetry } from "./helpers/remove-with-retry.js";
import {
	DEFAULT_PLUGIN_CONFIG,
	getRuntimeProxyMaxRequestBodyMiB,
} from "../lib/config.js";
import { PluginConfigSchema } from "../lib/schemas.js";

const ENV = "CODEX_AUTH_RUNTIME_PROXY_MAX_REQUEST_BODY_MIB";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("runtime proxy request-body limit configuration", () => {
	it("keeps the existing default of 64 MiB", () => {
		vi.stubEnv(ENV, undefined);
		expect(DEFAULT_PLUGIN_CONFIG.runtimeProxyMaxRequestBodyMiB).toBe(64);
		expect(getRuntimeProxyMaxRequestBodyMiB({})).toBe(64);
	});

	it("accepts 512 MiB in the configuration schema", () => {
		vi.stubEnv(ENV, undefined);
		const config = PluginConfigSchema.parse({ runtimeProxyMaxRequestBodyMiB: 512 });
		expect(getRuntimeProxyMaxRequestBodyMiB(config)).toBe(512);
	});

	it("loads the configured limit from a real unified settings.json", async () => {
		const tempDir = await fs.mkdtemp(join(tmpdir(), "codex-proxy-body-limit-"));
		try {
			vi.stubEnv("CODEX_HOME", undefined);
			vi.stubEnv("CODEX_MULTI_AUTH_DIR", tempDir);
			vi.stubEnv("CODEX_MULTI_AUTH_CONFIG_PATH", undefined);
			vi.stubEnv(ENV, undefined);
			vi.resetModules();
			await fs.writeFile(
				join(tempDir, "settings.json"),
				JSON.stringify({
					version: 1,
					pluginConfig: { runtimeProxyMaxRequestBodyMiB: 512 },
				}),
				"utf8",
			);
			const { loadPluginConfig, getRuntimeProxyMaxRequestBodyMiB: getLimit } =
				await import("../lib/config.js");
			const config = loadPluginConfig();
			expect(config.runtimeProxyMaxRequestBodyMiB).toBe(512);
			expect(getLimit(config)).toBe(512);
			vi.stubEnv(ENV, "256");
			expect(getLimit(loadPluginConfig())).toBe(256);
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
			await removeWithRetry(tempDir, { recursive: true, force: true });
		}
	});

	it("prefers an environment override over persisted settings", () => {
		vi.stubEnv(ENV, "256");
		expect(getRuntimeProxyMaxRequestBodyMiB({ runtimeProxyMaxRequestBodyMiB: 128 })).toBe(256);
	});

	it.each(["", "invalid", "Infinity"])("falls back to the file when env is %j", (value) => {
		vi.stubEnv(ENV, value);
		expect(getRuntimeProxyMaxRequestBodyMiB({ runtimeProxyMaxRequestBodyMiB: 128 })).toBe(128);
	});

	it.each([["0", 1], ["-10", 1], ["9999", 512], ["2.9", 2]] as const)(
		"bounds and normalizes env value %s to %d MiB",
		(value, expected) => {
			vi.stubEnv(ENV, value);
			expect(getRuntimeProxyMaxRequestBodyMiB({})).toBe(expected);
		},
	);

	it.each([0, -1, 513, 1.5, "512"])("rejects invalid persisted value %j", (value) => {
		expect(PluginConfigSchema.safeParse({ runtimeProxyMaxRequestBodyMiB: value }).success).toBe(false);
	});
});
