import { existsSync, readFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
		expect(tomlTemplate).toContain("claude-mem@17.18.1");
		expect(tomlTemplate).toContain(CLAUDE_MEM_HOSTED_MCP_URL);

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
							{ id: 21, project: "other", title: "Filtered out" },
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
		expect(extractTimelineObservationIds("User Prompt #55\nInline #77\n- #88 item")).toEqual([88]);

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
	});

	it("enforces Gate 2 fixes: refusal no-fallback, code-point >=20 length, JSON depth <=64, and bold prompt block filtering", async () => {
		// 4. Multiline bold User Prompt heading must not leak inner Observation #<n>
		const boldPromptTimeline =
			"**User Prompt #12**\nmultiline prompt line mentioning #99 and Observation #77\n\nSee inline prose #123 for details.\n- #21 Verified list item\n| #22 | Table row |\n";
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
});
