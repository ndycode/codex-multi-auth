import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { removeWithRetry } from "./helpers/remove-with-retry.js";
import {
	CLAUDE_MEM_HOMEPAGE_URL,
	CLAUDE_MEM_HOSTED_MCP_URL,
	CLAUDE_MEM_LOCAL_STDIO_COMMAND,
	CLAUDE_MEM_OAUTH_REGISTER_URL,
	CLAUDE_MEM_USER_AGENT,
	ClaudeMemClient,
	deriveClaudeMemProject,
	extractTimelineObservationIds,
	formatCodexClaudeMemToml,
	getClaudeMemMcpPresets,
	loadClaudeMemConfigFromEnv,
	redactClaudeMemSecrets,
	scrubPrivateTags,
	validateClaudeMemProject,
	validateClaudeMemWorkerUrl,
} from "../lib/claude-mem.js";

type RecordedRequest = {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: string;
};

async function startTestServer(
	handler: (req: RecordedRequest, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const recorded: RecordedRequest = {
				method: req.method ?? "GET",
				url: req.url ?? "/",
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(recorded);
			handler(recorded, res);
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${addr.port}`,
		requests,
		close: async () =>
			await new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()));
			}),
	};
}

describe("claude-mem companion integration", () => {
	const serversToClose: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (serversToClose.length > 0) {
			const close = serversToClose.pop();
			if (close) await close();
		}
	});

	it("ships companion skill and pinned MCP presets disabled by default", () => {
		const pluginJson = JSON.parse(
			readFileSync(path.join(".codex-plugin", "plugin.json"), "utf8"),
		) as { skills?: string };
		expect(pluginJson.skills).toBe("./skills/");

		const skillPath = path.join("skills", "claude-mem", "SKILL.md");
		const tomlTemplatePath = path.join("skills", "claude-mem", "mcp.claude-mem.toml");
		expect(existsSync(skillPath)).toBe(true);
		expect(existsSync(tomlTemplatePath)).toBe(true);

		const skillText = readFileSync(skillPath, "utf8");
		const tomlTemplate = readFileSync(tomlTemplatePath, "utf8");
		expect(skillText).toContain("npx -y claude-mem@17.18.1 mcp");
		expect(skillText).toContain(CLAUDE_MEM_HOSTED_MCP_URL);
		expect(skillText).toContain(CLAUDE_MEM_OAUTH_REGISTER_URL);
		expect(skillText).toContain(CLAUDE_MEM_HOMEPAGE_URL);
		expect(tomlTemplate).toContain("enabled = false");
		expect(tomlTemplate).toContain("Set enabled = true");
		expect(tomlTemplate).toContain("claude-mem@17.18.1");
		expect(tomlTemplate).toContain(CLAUDE_MEM_HOSTED_MCP_URL);

		const pkgJson = JSON.parse(readFileSync("package.json", "utf8")) as {
			exports?: Record<string, { types?: string; import?: string; default?: string }>;
		};
		expect(pkgJson.exports?.["./claude-mem"]).toEqual({
			types: "./dist/lib/claude-mem.d.ts",
			import: "./dist/lib/claude-mem.js",
			default: "./dist/lib/claude-mem.js",
		});
		expect(skillText).toContain("codex-multi-auth/claude-mem");

		const presets = getClaudeMemMcpPresets({ project: "codex-auth-demo" });
		expect(presets.local.command).toEqual([...CLAUDE_MEM_LOCAL_STDIO_COMMAND]);
		expect(presets.local.env).toEqual({ CLAUDE_MEM_PROJECT: "codex-auth-demo" });
		expect(presets.hosted.url).toBe(CLAUDE_MEM_HOSTED_MCP_URL);

		const toml = formatCodexClaudeMemToml({ mode: "local", project: "codex-auth-demo" });
		expect(toml).toContain("enabled = false");
		expect(toml).toContain('CLAUDE_MEM_PROJECT = "codex-auth-demo"');
		expect(formatCodexClaudeMemToml({ mode: "hosted" })).toContain(CLAUDE_MEM_HOSTED_MCP_URL);

		const defaultEnvCfg = loadClaudeMemConfigFromEnv({});
		expect(defaultEnvCfg.enabled).toBe(false);
		expect(defaultEnvCfg.allowSave).toBe(false);
		expect(defaultEnvCfg.allowRemote).toBe(false);
		expect(defaultEnvCfg.project).toBeUndefined();
	});

	it("performs zero HTTP requests when disabled or project is missing/invalid", async () => {
		const srv = await startTestServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		serversToClose.push(srv.close);

		const disabled = new ClaudeMemClient({ workerUrl: srv.url, project: "p1" });
		expect(disabled.isEnabled()).toBe(false);
		expect((await disabled.health()).ok).toBe(false);
		expect((await disabled.search({ query: "hello" })).ok).toBe(false);
		expect((await disabled.semanticContext({ query: "x".repeat(25) })).ok).toBe(false);
		expect((await disabled.timeline({ query: "hello" })).ok).toBe(false);
		expect((await disabled.getObservationsBatch({ ids: [1] })).ok).toBe(false);
		expect((await disabled.saveMemory({ text: "hello" })).ok).toBe(false);
		expect(srv.requests).toHaveLength(0);

		const missingProject = new ClaudeMemClient({
			enabled: true,
			allowSave: true,
			workerUrl: srv.url,
			project: "   ",
		});
		expect((await missingProject.search({ query: "hello" })).ok).toBe(false);
		expect((await missingProject.saveMemory({ text: "note" })).ok).toBe(false);
		expect((await missingProject.search({ query: "hello", project: "bad\nproj" })).ok).toBe(false);
		expect(srv.requests).toHaveLength(0);

		expect(validateClaudeMemProject("valid-proj")).toBe("valid-proj");
		expect(validateClaudeMemProject("bad\rproj")).toBeNull();
		expect(deriveClaudeMemProject("/tmp/codex-multi-auth")).toMatch(
			/^codex-multi-auth-[0-9a-f]{8}$/,
		);
	});

	it("enforces verified :37777 routes, headers, semantic >=20 threshold, timeline parsing, and project isolation", async () => {
		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ status: "ok" }));
				return;
			}
			if (req.url.startsWith("/api/search")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						observations: [
							{ id: 10, project: "proj-a", obs_type: "decision", type: "note", title: "Keep OAuth untouched" },
							{ id: 11, project: "proj-b", obs_type: "bugfix", type: "note", title: "Cross-project leak" },
							{ id: 12, project: null, title: "Missing project row" },
						],
					}),
				);
				return;
			}
			if (req.url === "/api/context/semantic") {
				const parsed = JSON.parse(req.body) as { q?: string };
				if (parsed.q?.includes("trigger-fallback")) {
					res.writeHead(503, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "unavailable" }));
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						context: "Semantic summary",
						count: 1,
						observations: [
							{ id: 20, project: "proj-a", title: "Matched" },
						],
					}),
				);
				return;
			}
			if (req.url.startsWith("/api/timeline")) {
				if (req.url.includes("query=errcase")) {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ isError: true, text: "- #999 should be ignored" }));
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						text: [
							"### User Prompt #9001",
							"See issue #42 and PR #77 in prose.",
							"### Observations",
							"| ID | Title |",
							"| --- | --- |",
							"| #101 | Table row |",
							"- #102 List item",
							"Observation #103 explicit",
						].join("\n"),
						observations: [
							{ id: 101, project: "proj-a", title: "Table row" },
							{ id: 104, project: "proj-b", title: "Other project" },
						],
					}),
				);
				return;
			}
			if (req.url === "/api/observations/batch") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						observations: [
							{ id: 101, project: "proj-a", text: "Batch A" },
							{ id: 104, project: "proj-b", text: "Batch B" },
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		let liveToken = "tok-v1";
		const client = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			workerUrl: srv.url,
			getToken: () => liveToken,
		});

		// 1. /api/health sends ZERO auth headers even when token is configured
		const healthRes = await client.health();
		expect(healthRes.ok).toBe(true);
		const healthReq = srv.requests[0];
		expect(healthReq?.headers["user-agent"]).toBe(CLAUDE_MEM_USER_AGENT);
		expect(healthReq?.headers.origin).toBeUndefined();
		expect(healthReq?.headers.referer).toBeUndefined();
		expect(healthReq?.headers["x-claude-mem-token"]).toBeUndefined();
		expect(healthReq?.headers.authorization).toBeUndefined();

		// 2. /api/search preserves obs_type vs type and filters project
		const searchRes = await client.search({ query: "oauth", project: "proj-a" });
		expect(searchRes.ok).toBe(true);
		if (searchRes.ok) {
			expect(searchRes.data.observations).toHaveLength(1);
			expect(searchRes.data.observations[0]?.obs_type).toBe("decision");
			expect(searchRes.data.observations[0]?.type).toBe("note");
		}
		expect(srv.requests[1]?.headers["x-claude-mem-token"]).toBe("tok-v1");
		expect(srv.requests[1]?.headers.authorization).toBe("Bearer tok-v1");

		// Cross-project override rejected locally
		expect((await client.search({ query: "oauth", project: "proj-b" })).ok).toBe(false);

		// 3. Semantic query rules: blank -> 0 HTTP, <20 -> /api/search, >=20 -> POST /api/context/semantic
		const countBeforeBlank = srv.requests.length;
		const blankRes = await client.semanticContext({ query: "   " });
		expect(blankRes.ok).toBe(true);
		expect(srv.requests.length).toBe(countBeforeBlank);

		const shortRes = await client.semanticContext({ query: "short query 19 ch" });
		expect(shortRes.ok).toBe(true);
		if (shortRes.ok) expect(shortRes.data.mode).toBe("search-fallback");
		expect(srv.requests.at(-1)?.url.startsWith("/api/search")).toBe(true);

		liveToken = "tok-v2";
		const longRes = await client.semanticContext({
			query: "twenty plus characters query for semantic",
		});
		expect(longRes.ok).toBe(true);
		if (longRes.ok) {
			expect(longRes.data.mode).toBe("semantic");
			expect(longRes.data.context).toBe("Semantic summary");
			expect(longRes.data.count).toBe(1);
			expect(longRes.data.observations).toHaveLength(1);
		}
		expect(srv.requests.at(-1)?.headers["x-claude-mem-token"]).toBe("tok-v2");

		const fallbackRes = await client.semanticContext({
			query: "long query that will trigger-fallback on 503",
		});
		expect(fallbackRes.ok).toBe(true);
		if (fallbackRes.ok) expect(fallbackRes.data.mode).toBe("search-fallback");

		// 4. Timeline anchor XOR query, isError check, structural IDs only
		expect((await client.timeline({})).ok).toBe(false);
		expect((await client.timeline({ anchor: 1, query: "both" })).ok).toBe(false);
		expect((await client.timeline({ query: "errcase" })).ok).toBe(false);

		const tlRes = await client.timeline({ anchor: 101 });
		expect(tlRes.ok).toBe(true);
		if (tlRes.ok) {
			expect(tlRes.data.ids).toEqual([101, 102, 103]);
			expect(tlRes.data.observations).toHaveLength(1);
		}
		expect(
			extractTimelineObservationIds(
				"User Prompt #55\nInline #77\n- #99 prompt bullet\n### Observations\n- #88 item",
			),
		).toEqual([88]);

		// 5. Batch endpoint sends countAccess: false and filters project
		const batchRes = await client.getObservationsBatch({ ids: [101, 104] });
		expect(batchRes.ok).toBe(true);
		if (batchRes.ok) {
			expect(batchRes.data.observations).toHaveLength(1);
			expect(batchRes.data.observations[0]?.id).toBe(101);
		}
		const batchPayload = JSON.parse(srv.requests.at(-1)?.body ?? "{}") as { countAccess?: boolean };
		expect(batchPayload.countAccess).toBe(false);
	});

	it("scrubs <private> (with reconstructed closer guard + un-monkeypatched scan caps) and redacts secrets on saveMemory", async () => {
		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/memory/save") {
				const parsed = JSON.parse(req.body) as { text?: string };
				if (parsed.text?.includes("refuse-2xx")) {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ success: false, saved: false }));
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ saved: true, id: 500 }));
			}
		});
		serversToClose.push(srv.close);

		const readOnlyClient = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			workerUrl: srv.url,
		});
		const blockedSave = await readOnlyClient.saveMemory({ text: "hello" });
		expect(blockedSave.ok).toBe(false);
		expect(srv.requests).toHaveLength(0);

		const writeClient = new ClaudeMemClient({
			enabled: true,
			allowSave: true,
			project: "proj-a",
			workerUrl: srv.url,
			token: "write-token",
		});

		// Un-monkeypatched oversized inputs refused locally with 0 HTTP calls
		expect((await writeClient.saveMemory({ text: "x".repeat(600_000) })).ok).toBe(false);
		expect(
			(await writeClient.saveMemory({ title: "t".repeat(250_000), text: "ok" })).ok,
		).toBe(false);
		expect(
			(await writeClient.saveMemory({ text: "ok", metadata: { m: "z".repeat(250_000) } })).ok,
		).toBe(false);
		expect(
			(
				await writeClient.saveMemory({
					text: "ok",
					metadata: { samples: Array<number>(100_001).fill(0) },
				})
			).ok,
		).toBe(false);
		// Shared-reference DAG of small arrays must also trip the aggregate budget.
		let dagNode: unknown[] = [0, 1, 2, 3, 4, 5, 6, 7];
		for (let level = 0; level < 16; level += 1) {
			dagNode = [dagNode, dagNode];
		}
		expect(
			(await writeClient.saveMemory({ text: "ok", metadata: { dag: dagNode } })).ok,
		).toBe(false);
		// Nested </private inside unfinished opener header must be refused with 0 HTTP calls.
		expect(
			(
				await writeClient.saveMemory({
					text: "KEEP <private </private>>SECRET</private> END",
				})
			).ok,
		).toBe(false);
		expect(srv.requests).toHaveLength(0);

		// Reconstructed closer guard & empty post-redaction refusal
		expect(scrubPrivateTags("<private>secret1 </pri<private>x</private>vate> leak")).toEqual({
			ok: true,
			value: "",
			strippedSpans: 1,
		});
		expect(
			scrubPrivateTags('<private note="</private>">hidden</private>kept'),
		).toEqual({ ok: true, value: "kept", strippedSpans: 1 });
		const makeLayer = (inner: string, body: string) => `<pri${inner}vate>${body}</pri${inner}vate>`;
		let fiveLayerNested = "<private>x</private>";
		for (const label of ["a", "b", "c", "s"]) {
			fiveLayerNested = makeLayer(fiveLayerNested, label);
		}
		expect(scrubPrivateTags(fiveLayerNested, { maxPasses: 3 })).toEqual({
			ok: false,
			reason: "pass_exhausted",
		});
		expect((await writeClient.saveMemory({ text: "<private>only secret</private>" })).ok).toBe(false);
		expect(srv.requests).toHaveLength(0);

		// Secret redaction across text, title, metadata keys & values
		const saveOk = await writeClient.saveMemory({
			title: "Auth bearer secret_tok_999999",
			text: "Note <private>omit</private> key sk-proj-abcdefghijklmnopqrstuvwxyz1234",
			metadata: {
				ghp_1234567890abcdef1234567890abcdef:
					"-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----",
			},
		});
		expect(saveOk).toEqual({ ok: true, data: { saved: true, id: 500 } });
		const sentBody = JSON.parse(srv.requests[0]?.body ?? "{}") as {
			title?: string;
			text?: string;
			metadata?: Record<string, string>;
		};
		expect(sentBody.title).toBe("Auth bearer [REDACTED]");
		expect(sentBody.text).toBe("Note  key [REDACTED_KEY]");
		expect(sentBody.metadata).toEqual({ "[REDACTED_KEY]": "[REDACTED_PRIVATE_KEY]" });
		expect(redactClaudeMemSecrets("AKIAIOSFODNN7EXAMPLE")).toBe("[REDACTED_KEY]");

		// 2xx refusal check
		const refused2xx = await writeClient.saveMemory({ text: "refuse-2xx payload" });
		expect(refused2xx.ok).toBe(false);
	});

	it("validates workerUrl per request, rejects redirects/oversized/truncated streams, and degrades gracefully offline", async () => {
		expect(validateClaudeMemWorkerUrl("http://127.0.0.1:37777").ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://localhost:37777").ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://[::1]:37777").ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://[::ffff:127.0.0.1]:37777").ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://example.com:37777").ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("http://example.com:37777", true).ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("https://cmem.ai", true).ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://user:pass@127.0.0.1:37777").ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("http://127.0.0.1:37777?foo=bar").ok).toBe(false);

		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(302, { Location: "http://127.0.0.1:1/evil" });
				res.end();
				return;
			}
			if (req.url.startsWith("/api/search")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ observations: [{ id: 1, project: "p", title: "x".repeat(500) }] }));
			}
		});
		serversToClose.push(srv.close);

		const client = new ClaudeMemClient({
			enabled: true,
			project: "p",
			workerUrl: srv.url,
			maxResponseBytes: 128,
		});
		const redirectRes = await client.health();
		expect(redirectRes.ok).toBe(false);

		const cappedRes = await client.search({ query: "oversize" });
		expect(cappedRes.ok).toBe(false);

		// Offline worker degrades gracefully
		const offlineClient = new ClaudeMemClient({
			enabled: true,
			project: "p",
			workerUrl: "http://127.0.0.1:1",
			timeoutMs: 500,
		});
		const offlineRes = await offlineClient.health();
		expect(offlineRes.ok).toBe(false);
		if (!offlineRes.ok) expect(offlineRes.offline).toBe(true);
	});

	it("covers dynamic env/url/project getters, Content-Length/JSON/500 errors, and edge <private> forms", async () => {
		const envCfg = loadClaudeMemConfigFromEnv({
			CLAUDE_MEM_ENABLED: "true",
			CLAUDE_MEM_PROJECT: "env-proj",
			CLAUDE_MEM_WORKER_URL: "http://127.0.0.1:37777",
			CLAUDE_MEM_TOKEN: "env-tok",
			CLAUDE_MEM_ALLOW_SAVE: "yes",
			CLAUDE_MEM_ALLOW_REMOTE: "1",
		});
		expect(envCfg).toEqual({
			enabled: true,
			project: "env-proj",
			workerUrl: "http://127.0.0.1:37777",
			token: "env-tok",
			allowSave: true,
			allowRemote: true,
		});

		expect(() => getClaudeMemMcpPresets({ project: "  " })).toThrow();
		expect(() => formatCodexClaudeMemToml({ mode: "local", project: "" })).toThrow();
		expect(validateClaudeMemWorkerUrl("   ").ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("not-a-url").ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("ftp://127.0.0.1:37777").ok).toBe(false);
		expect(validateClaudeMemWorkerUrl("http://[::ffff:7f00:1]:37777").ok).toBe(true);
		expect(validateClaudeMemWorkerUrl("http://127.0.0.1:37777\n").ok).toBe(false);

		expect(scrubPrivateTags("<private />ok </private>keep <private>eof")).toEqual({
			ok: true,
			value: "ok keep ",
			strippedSpans: 3,
		});
		expect(scrubPrivateTags("a<private>b</private>c", { maxOps: 2 })).toEqual({
			ok: false,
			reason: "scan_cap_exceeded",
		});
		expect(scrubPrivateTags("x".repeat(10), { maxChars: 5 })).toEqual({
			ok: false,
			reason: "scan_cap_exceeded",
		});

		let mode: "cl-cap" | "bad-json" | "500" | "tl-content" | "batch-empty" | "cl-mismatch" =
			"cl-cap";
		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/health" && mode === "cl-cap") {
				res.writeHead(200, { "Content-Length": "9999999" });
				res.end("{}");
				return;
			}
			if (req.url === "/api/health" && mode === "bad-json") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end("{not-json");
				return;
			}
			if (req.url === "/api/health" && mode === "500") {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ err: true }));
				return;
			}
			if (req.url === "/api/health" && mode === "cl-mismatch") {
				res.writeHead(200, { "Content-Length": "50" });
				res.end("{}");
				return;
			}
			if (req.url.startsWith("/api/timeline")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						content: [{ type: "text", text: "Observation #301\nobs_id: 302" }],
					}),
				);
				return;
			}
			if (req.url === "/api/memory/save") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ saved: true, id: 501 }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("[]");
		});
		serversToClose.push(srv.close);

		const client = new ClaudeMemClient({
			enabled: true,
			allowSave: true,
			getProject: () => "dyn-proj",
			getWorkerUrl: () => srv.url,
			maxResponseBytes: 1024,
		});

		mode = "cl-cap";
		expect((await client.health()).ok).toBe(false);
		mode = "bad-json";
		expect((await client.health()).ok).toBe(false);
		mode = "500";
		expect((await client.health()).ok).toBe(false);
		mode = "cl-mismatch";
		expect((await client.health()).ok).toBe(false);

		mode = "tl-content";
		const tl = await client.timeline({
			query: "find",
			depthBefore: 2,
			depthAfter: 3,
		});
		expect(tl.ok).toBe(true);
		if (tl.ok) expect(tl.data.ids).toEqual([301, 302]);

		expect((await client.getObservationsBatch({ ids: [] })).ok).toBe(true);
		expect((await client.search({ query: "  " })).ok).toBe(true);
		expect(
			(
				await client.search({
					query: "test",
					obsType: "decision",
					limit: 5,
				})
			).ok,
		).toBe(true);
		expect(
			(
				await client.saveMemory({
					text: "ok",
					metadata: { n: 1, b: true, nil: null, obj: { k: "sk-proj-1234567890abcdef" } },
				})
			).ok,
		).toBe(true);
		const nestedSaveBody = JSON.parse(srv.requests.at(-1)?.body ?? "{}") as {
			metadata?: { obj?: { k?: string } };
		};
		expect(nestedSaveBody.metadata?.obj?.k).toBe("[REDACTED_KEY]");
	});

	it("enforces Gate 2 fixes: refusal no-fallback, code-point >=20 length, JSON depth <=64, and bold prompt block filtering", async () => {
		// 4. Multiline User Prompt block must not leak inner Observation #<n>, bullets, or tables
		const boldPromptTimeline =
			"**User Prompt #12**\nmultiline prompt line mentioning #99 and Observation #77\nObservation #777\n- #888 prompt bullet\n| #889 | prompt table |\n### Observations\n- #21 Verified list item\n| #22 | Table row |\n";
		expect(extractTimelineObservationIds(boldPromptTimeline)).toEqual([21, 22]);

		let semanticBehavior: "redirect" | "oversize" | "deep-json" | "ok" = "redirect";
		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/context/semantic") {
				if (semanticBehavior === "redirect") {
					res.writeHead(302, { Location: "http://127.0.0.1:1/evil" });
					res.end();
					return;
				}
				if (semanticBehavior === "oversize") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ context: "x".repeat(2048), count: 1 }));
					return;
				}
				if (semanticBehavior === "deep-json") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(`${"[".repeat(10_000)}0${"]".repeat(10_000)}`);
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						context: `brackets-in-string-${"[".repeat(80)}`,
						count: 1,
						observations: [{ id: 1, project: "g2-proj", title: "Ok" }],
					}),
				);
				return;
			}
			if (req.url.startsWith("/api/search")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						observations: [{ id: 9, project: "g2-proj", title: "Fallback" }],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const client = new ClaudeMemClient({
			enabled: true,
			project: "g2-proj",
			workerUrl: srv.url,
			maxResponseBytes: 1024,
		});

		// 1a. Security refusal on 302 redirect MUST NOT fall back to /api/search
		semanticBehavior = "redirect";
		const redirectSemantic = await client.semanticContext({ query: "long enough semantic query" });
		expect(redirectSemantic.ok).toBe(false);
		expect(redirectSemantic.ok ? false : redirectSemantic.refused).toBe(true);
		expect(srv.requests).toHaveLength(1);

		// 1b. Security refusal on >cap response MUST NOT fall back to /api/search
		semanticBehavior = "oversize";
		const oversizeSemantic = await client.semanticContext({ query: "long enough semantic query" });
		expect(oversizeSemantic.ok).toBe(false);
		expect(oversizeSemantic.ok ? false : oversizeSemantic.refused).toBe(true);
		expect(srv.requests).toHaveLength(2);

		// 3. 10,000-deep JSON array fails safely (maxDepth <= 64) with zero fallback
		const deepClient = new ClaudeMemClient({
			enabled: true,
			project: "g2-proj",
			workerUrl: srv.url,
			maxResponseBytes: 65_536,
		});
		semanticBehavior = "deep-json";
		const deepRes = await deepClient.semanticContext({ query: "long enough semantic query" });
		expect(deepRes.ok).toBe(false);
		expect(deepRes.ok ? false : deepRes.refused).toBe(true);
		expect(srv.requests).toHaveLength(3);

		// 2. Code-point length check: 19 astral emoji (38 UTF-16 units) -> /api/search fallback
		semanticBehavior = "ok";
		const nineteenEmoji = "😀".repeat(19);
		expect(nineteenEmoji.length).toBe(38);
		expect([...nineteenEmoji].length).toBe(19);
		const emojiFallback = await deepClient.semanticContext({ query: nineteenEmoji });
		expect(emojiFallback.ok).toBe(true);
		if (emojiFallback.ok) expect(emojiFallback.data.mode).toBe("search-fallback");
		expect(srv.requests.at(-1)?.url.startsWith("/api/search")).toBe(true);

		// 20 astral emoji -> hits POST /api/context/semantic; string with 80 '[' inside value succeeds
		const twentyEmoji = "😀".repeat(20);
		const emojiSemantic = await deepClient.semanticContext({ query: twentyEmoji });
		expect(emojiSemantic.ok).toBe(true);
		if (emojiSemantic.ok) expect(emojiSemantic.data.mode).toBe("semantic");
		expect(srv.requests.at(-1)?.url).toBe("/api/context/semantic");
	});

	it("addresses review findings: worktree identity, repo token redaction, nested/bad metadata, stream destroy, 401/403 non-JSON, project context leak, and save confirmation", async () => {
		// 1. Linked Git worktree resolves to shared repository identity
		const sandbox = mkdtempSync(path.join(tmpdir(), "cma-wt-"));
		try {
			const mainRepo = path.join(sandbox, "main-repo");
			const wtDir = path.join(sandbox, "feature-wt");
			mkdirSync(path.join(mainRepo, ".git", "worktrees", "feature-wt"), { recursive: true });
			writeFileSync(path.join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
			writeFileSync(path.join(mainRepo, ".git", "worktrees", "feature-wt", "commondir"), "../..\n");
			writeFileSync(
				path.join(mainRepo, ".git", "worktrees", "feature-wt", "gitdir"),
				path.join(wtDir, ".git"),
			);
			mkdirSync(wtDir, { recursive: true });
			writeFileSync(
				path.join(wtDir, ".git"),
				`gitdir: ${path.join(mainRepo, ".git", "worktrees", "feature-wt")}\n`,
			);
			expect(deriveClaudeMemProject(wtDir)).toBe(deriveClaudeMemProject(mainRepo));
			if (process.platform === "win32") {
				expect(deriveClaudeMemProject(mainRepo.replace(/\\/g, "/"))).toBe(
					deriveClaudeMemProject(wtDir),
				);
			}
			expect(deriveClaudeMemProject("C:/Users/dev/repo")).toBe(
				deriveClaudeMemProject("C:\\Users\\dev\\repo"),
			);
			expect(deriveClaudeMemProject("\\\\server\\share\\repo")).not.toBe(
				deriveClaudeMemProject("\\server\\share\\repo"),
			);
		} finally {
			await removeWithRetry(sandbox, { recursive: true, force: true });
		}

		// 2. Repo tokens (cma_local_*, RT_ch_*, JWT) + nested newline sk- + non-serializable metadata
		const fakeCma = "cma_local_AbCdEfGhIjKlMnOpQrStUvWx";
		const fakeRt = "RT_ch_AbCdEfGhIjKlMnOpQrStUvWx";
		const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123456";
		const fakeSk = "\nsk-proj-NestedSecretKey1234567890";

		let mode:
			| "save-ok"
			| "save-empty-obj"
			| "save-error-obj"
			| "save-arr"
			| "save-empty-body"
			| "sem-cross-only"
			| "sem-403-html"
			| "sem-401-text"
			| "tl-cross-only"
			| "tl-mixed-idless-foreign"
			| "redirect-stream" = "save-ok";
		let redirectSocketClosed = false;
		let resolveRedirectClosed: (() => void) | null = null;
		const redirectClosedPromise = new Promise<void>((resolve) => {
			resolveRedirectClosed = resolve;
		});

		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/health" && mode === "redirect-stream") {
				res.writeHead(302, { Location: "http://127.0.0.1:1/evil" });
				res.write("chunk-1");
				const timer = setInterval(() => {
					if (!res.destroyed && !res.writableEnded) {
						res.write("trickle");
					} else {
						clearInterval(timer);
					}
				}, 20);
				res.on("close", () => {
					redirectSocketClosed = true;
					clearInterval(timer);
					resolveRedirectClosed?.();
				});
				return;
			}
			if (req.url === "/api/memory/save") {
				if (mode === "save-empty-obj") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end("{}");
					return;
				}
				if (mode === "save-error-obj") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "quota exceeded" }));
					return;
				}
				if (mode === "save-arr") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end("[]");
					return;
				}
				if (mode === "save-empty-body") {
					res.writeHead(200);
					res.end();
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ saved: true, id: 777 }));
				return;
			}
			if (req.url === "/api/context/semantic") {
				if (mode === "sem-403-html") {
					res.writeHead(403, { "Content-Type": "text/html" });
					res.end("<html><body>Forbidden</body></html>");
					return;
				}
				if (mode === "sem-401-text") {
					res.writeHead(401, { "Content-Type": "text/plain" });
					res.end("Unauthorized");
					return;
				}
				if (mode === "sem-cross-only") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							context: "Project B secret summary",
							count: 1,
							observations: [{ id: 88, project: "proj-b", title: "Secret B" }],
						}),
					);
					return;
				}
			}
			if (req.url.startsWith("/api/timeline") && mode === "tl-cross-only") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						text: "- #88 Secret B timeline",
						observations: [{ id: 88, project: "proj-b", title: "Secret B" }],
					}),
				);
				return;
			}
			if (req.url.startsWith("/api/timeline") && mode === "tl-mixed-idless-foreign") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						text: "- #101 Local A\n- #999 FOREIGN_SECRET",
						observations: [
							{ id: 101, project: "proj-a", title: "Local A" },
							{ project: "proj-b", title: "FOREIGN_SECRET" },
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const client = new ClaudeMemClient({
			enabled: true,
			allowSave: true,
			project: "proj-a",
			workerUrl: srv.url,
			timeoutMs: 1000,
		});

		// Verify synthetic token redaction across text, title, metadata keys & nested values
		const saveRes = await client.saveMemory({
			title: `Title ${fakeCma} ${fakeRt}`,
			text: `Body ${fakeCma} ${fakeRt} ${fakeJwt}`,
			metadata: {
				[`key_${fakeCma}`]: fakeRt,
				access_token: "raw-access-value",
				details: { key: fakeSk, jwt: fakeJwt },
				optional: undefined,
			},
		});
		expect(saveRes).toEqual({ ok: true, data: { saved: true, id: 777 } });
		const rawSaved = srv.requests.at(-1)?.body ?? "";
		expect(rawSaved).not.toContain(fakeCma);
		expect(rawSaved).not.toContain(fakeRt);
		expect(rawSaved).not.toContain(fakeJwt);
		expect(rawSaved).not.toContain("NestedSecretKey");
		expect(rawSaved).not.toContain("raw-access-value");

		// BigInt and circular metadata fail closed locally with zero HTTP requests
		const countBeforeBadMeta = srv.requests.length;
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const bigRes = await client.saveMemory({
			text: "ok",
			metadata: { big: BigInt(42) as unknown },
		});
		const circRes = await client.saveMemory({ text: "ok", metadata: circular });
		expect(bigRes.ok).toBe(false);
		expect(circRes.ok).toBe(false);
		expect(srv.requests.length).toBe(countBeforeBadMeta);

		// Save confirmation checks: {}, {"error": ...}, [], empty body must be refused
		for (const m of ["save-empty-obj", "save-error-obj", "save-arr", "save-empty-body"] as const) {
			mode = m;
			const unconfirmed = await client.saveMemory({ text: "note" });
			expect(unconfirmed.ok).toBe(false);
			expect(unconfirmed.ok ? false : unconfirmed.refused).toBe(true);
		}

		// Non-JSON 403 HTML and 401 text return refused=true with ZERO fallback /api/search calls
		const before403 = srv.requests.length;
		mode = "sem-403-html";
		const res403 = await client.semanticContext({ query: "long semantic query 403 html" });
		expect(res403.ok).toBe(false);
		expect(res403.ok ? false : res403.refused).toBe(true);
		expect(srv.requests.length).toBe(before403 + 1);

		mode = "sem-401-text";
		const res401 = await client.semanticContext({ query: "long semantic query 401 text" });
		expect(res401.ok).toBe(false);
		expect(res401.ok ? false : res401.refused).toBe(true);
		expect(srv.requests.length).toBe(before403 + 2);

		// Cross-project semantic & timeline responses cannot leak foreign text
		mode = "sem-cross-only";
		const crossSem = await client.semanticContext({ query: "long semantic cross project" });
		expect(crossSem.ok).toBe(false);
		expect(crossSem.ok ? false : crossSem.refused).toBe(true);

		mode = "tl-cross-only";
		const crossTl = await client.timeline({ anchor: 88 });
		expect(crossTl.ok).toBe(true);
		if (crossTl.ok) {
			expect(crossTl.data.observations).toEqual([]);
			expect(crossTl.data.ids).toEqual([]);
			expect(crossTl.data.rawText).toBeUndefined();
		}

		mode = "tl-mixed-idless-foreign";
		const mixedTl = await client.timeline({ anchor: 101 });
		expect(mixedTl.ok).toBe(true);
		if (mixedTl.ok) {
			expect(mixedTl.data.observations.map((obs) => obs.id)).toEqual([101]);
			expect(mixedTl.data.ids).toEqual([101]);
			expect(mixedTl.data.rawText).toBeUndefined();
		}

		// Streaming 302 redirect destroys the response socket immediately
		mode = "redirect-stream";
		const streamRedir = await client.health();
		expect(streamRedir.ok).toBe(false);
		let redirectTimeout: ReturnType<typeof setTimeout> | null = null;
		try {
			await Promise.race([
				redirectClosedPromise,
				new Promise<never>((_, reject) => {
					redirectTimeout = setTimeout(
						() => reject(new Error("Timed out waiting for redirect socket close")),
						2000,
					);
				}),
			]);
		} finally {
			if (redirectTimeout !== null) clearTimeout(redirectTimeout);
		}
		expect(redirectSocketClosed).toBe(true);

		// Trickling 2xx response must still hit the end-to-end wall-clock deadline
		const trickleTimers: Array<ReturnType<typeof setInterval>> = [];
		const trickleSrv = await startTestServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.write('{"status":"ok"');
			const timer = setInterval(() => {
				if (!res.destroyed && !res.writableEnded) {
					res.write(" ");
				} else {
					clearInterval(timer);
				}
			}, 10);
			trickleTimers.push(timer);
			res.on("close", () => clearInterval(timer));
		});
		serversToClose.push(trickleSrv.close);
		try {
			const fastTimeoutClient = new ClaudeMemClient({
				enabled: true,
				project: "proj-a",
				workerUrl: trickleSrv.url,
				timeoutMs: 60,
			});
			const startedAt = Date.now();
			const trickleRes = await fastTimeoutClient.health();
			expect(trickleRes.ok).toBe(false);
			expect(Date.now() - startedAt).toBeLessThan(500);
		} finally {
			for (const timer of trickleTimers) clearInterval(timer);
		}
	});

	it("enforces Gate 2 R2 invariants: token masking, health/batch isError, timeline anchor<=0, and nested <private header scrubbing", async () => {
		// 1. Token is never exposed in JSON.stringify(client) or util.inspect(client)
		const secretClient = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			token: "super-secret-client-token-99",
			workerUrl: "http://alice:super-secret-url-pass@127.0.0.1:37777",
		});
		expect(JSON.stringify(secretClient)).not.toContain("super-secret-client-token-99");
		expect(inspect(secretClient)).not.toContain("super-secret-client-token-99");
		expect(JSON.stringify(secretClient)).not.toContain("super-secret-url-pass");
		expect(inspect(secretClient)).not.toContain("super-secret-url-pass");
		expect(JSON.stringify(secretClient)).not.toContain("alice:");
		expect(inspect(secretClient)).not.toContain("alice:");

		const querySecretClient = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			workerUrl: "http://127.0.0.1:37777/?token=query-secret-99#frag-secret",
		});
		expect(JSON.stringify(querySecretClient)).not.toContain("query-secret-99");
		expect(inspect(querySecretClient)).not.toContain("query-secret-99");
		expect(JSON.stringify(querySecretClient)).not.toContain("frag-secret");

		const schemelessCredClient = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			workerUrl: "alice:schemeless-pass-99@127.0.0.1:37777",
		});
		expect(JSON.stringify(schemelessCredClient)).not.toContain("schemeless-pass-99");
		expect(inspect(schemelessCredClient)).not.toContain("schemeless-pass-99");
		expect(schemelessCredClient.toJSON().workerUrl).toBe("[REDACTED]");

		// 5. Nested <private inside unclosed opener header MUST NOT leak SECRET
		expect(
			scrubPrivateTags("KEEP <private <private>inner</private>>SECRET</private> END"),
		).toEqual({
			ok: true,
			value: "KEEP  END",
			strippedSpans: 1,
		});
		expect(
			scrubPrivateTags("<private x='1'<private>2</private>>SECRET</private>ok"),
		).toEqual({
			ok: true,
			value: "ok",
			strippedSpans: 1,
		});
		// Nested </private inside unfinished opener header must be refused, never leaking SECRET
		expect(
			scrubPrivateTags("KEEP <private </private>>SECRET</private> END"),
		).toEqual({
			ok: false,
			reason: "malformed_private_tag",
		});

		let healthMode: "isError" | "array" | "ok" = "isError";
		let batchMode: "isError" | "missing-id" = "isError";
		const srv = await startTestServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "Content-Type": "application/json" });
				if (healthMode === "isError") {
					res.end(JSON.stringify({ isError: true }));
				} else if (healthMode === "array") {
					res.end("[]");
				} else {
					res.end(JSON.stringify({ status: "ok" }));
				}
				return;
			}
			if (req.url === "/api/observations/batch") {
				res.writeHead(200, { "Content-Type": "application/json" });
				if (batchMode === "isError") {
					res.end(JSON.stringify({ isError: true }));
				} else {
					res.end(
						JSON.stringify({
							observations: [
								{ id: 10, project: "proj-a", text: "valid" },
								{ project: "proj-a", text: "missing id" },
								{ id: "", project: "proj-a", text: "empty id" },
							],
						}),
					);
				}
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("{}");
		});
		serversToClose.push(srv.close);

		const client = new ClaudeMemClient({
			enabled: true,
			project: "proj-a",
			workerUrl: srv.url,
			token: "tok-999",
		});

		// 2. /api/health rejects 200 OK {"isError": true} and []
		healthMode = "isError";
		expect((await client.health()).ok).toBe(false);
		healthMode = "array";
		expect((await client.health()).ok).toBe(false);
		healthMode = "ok";
		expect((await client.health()).ok).toBe(true);

		// 3. /api/timeline rejects anchor <= 0 (e.g. anchor: 0) locally with 0 HTTP calls
		const beforeTl = srv.requests.length;
		expect((await client.timeline({ anchor: 0 })).ok).toBe(false);
		expect((await client.timeline({ anchor: -5 })).ok).toBe(false);
		expect((await client.timeline({ anchor: 1.5 })).ok).toBe(false);
		expect(srv.requests.length).toBe(beforeTl);

		// 4. /api/observations/batch rejects 200 OK {"isError": true} and drops missing-id rows
		batchMode = "isError";
		expect((await client.getObservationsBatch({ ids: [10] })).ok).toBe(false);
		batchMode = "missing-id";
		const batchClean = await client.getObservationsBatch({ ids: [10] });
		expect(batchClean.ok).toBe(true);
		if (batchClean.ok) {
			expect(batchClean.data.observations).toHaveLength(1);
			expect(batchClean.data.observations[0]?.id).toBe(10);
		}
	});
});
