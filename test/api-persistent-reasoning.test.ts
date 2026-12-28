import { expect, it } from "vitest";
import type { ApiRouteCredential } from "../lib/api-route-store.js";
import { buildVisibleModelUnion } from "../lib/model-route-policy.js";
import { ApiModelRuntime } from "../lib/runtime/api-model-runtime.js";
import { PersistentTurns } from "../lib/runtime/api-persistent-reasoning.js";

const route: ApiRouteCredential = {
	id: "private", label: "Fixture", kind: "zdr", priority: 1,
	enabled: true, apiKey: "fixture", visibleModels: ["example", "other"],
	modelReasoningLevels: { example: ["medium", "max", "persistent"] },
};
const native = {
	reasoning: { effort: "disabled", summary: "auto" },
	client_metadata: {
		"x-codex-turn-metadata": JSON.stringify({ reasoning_effort: "persistent" }),
	},
};

function fixture() {
	const sent: { body: Record<string, unknown>; auth: string | null }[] = [];
	const runtime = new ApiModelRuntime(async (url, init) => {
		if (String(url).endsWith("/models"))
			return Response.json({ data: [{ id: "example" }, { id: "other" }] });
		sent.push({
			body: JSON.parse(String(init?.body)),
			auth: new Headers(init?.headers).get("authorization"),
		});
		return Response.json({ output: [] });
	});
	return { runtime, sent };
}

it("translates a native Persistent selection only on the advertising ZDR credential", async () => {
	const { runtime, sent } = fixture();
	const unknown = { ...route, id: "unknown", priority: 0, apiKey: "unknown", modelReasoningLevels: undefined };
	const routes = [unknown, route];
	const picker = buildVisibleModelUnion(await runtime.catalogs(routes));
	expect(picker.find(m => m.slug === "zdr/example")?.supported_reasoning_levels)
		.toContainEqual(expect.objectContaining({ effort: "persistent" }));
	const tool = { type: "function", name: "lookup" };
	const body = { ...native, tools: [tool], include: ["message.output_text.logprobs"], store: true };
	const attempts: number[] = [];
	const res = await runtime.request("zdr/example", body, routes, undefined, index => attempts.push(index));
	expect(res.status).toBe(200);
	expect(attempts).toEqual([1]);
	expect(sent).toEqual([{
		auth: "Bearer fixture",
		body: {
			model: "example", store: false,
			reasoning: { summary: "auto", experimental: { persistent: { deadline: "24h" } } },
			tools: [tool, { type: "clock" }],
			include: ["message.output_text.logprobs", "reasoning.encrypted_content"],
		},
	}]);
	expect(body.tools).toEqual([tool]);
	expect(body.reasoning.effort).toBe("disabled");
});

it("resumes a restored Persistent continuation without enabling it twice", async () => {
	const { runtime, sent } = fixture();
	const input = [{ type: "reasoning_deadline", deadline: "2030-01-01T00:00:00Z" }];
	const include = ["reasoning.encrypted_content"];
	await runtime.request("zdr/example", {
		...native, reasoning: { ...native.reasoning, experimental: { trace: true } }, tools: [], input, include,
	}, [route]);
	expect(sent[0]?.body).toEqual({
		model: "example", store: false, tools: [{ type: "clock" }], input, include,
		reasoning: { summary: "auto", experimental: { trace: true } },
	});
});

it("recovers a compacted Persistent continuation when restart state is unavailable", async () => {
	const sent: Record<string, unknown>[] = [];
	const runtime = new ApiModelRuntime(async (url, init) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		const body = JSON.parse(String(init?.body));
		sent.push(body);
		if (sent.length === 1) return Response.json({ error: {
			code: "invalid_value", type: "invalid_request_error", param: "reasoning.experimental.persistent",
		} }, { status: 400 });
		return Response.json({ status: "completed", output: [] });
	});
	const compact = { type: "compaction", encrypted_content: "opaque" };
	const result = await runtime.request("zdr/example", {
		...native, reasoning: { ...native.reasoning, experimental: { trace: true } },
		tools: [], input: [compact, { role: "user", content: "continue" }],
	}, [route]);
	expect(result.status).toBe(200);
	expect(sent).toHaveLength(2);
	expect(sent[0]).toMatchObject({
		reasoning: { summary: "auto", experimental: { persistent: { deadline: "24h" }, trace: true } },
		tools: [{ type: "clock" }],
	});
	expect(sent[1]).toMatchObject({
		reasoning: { summary: "auto", experimental: { trace: true } },
		tools: [{ type: "clock" }],
	});
});

it("does not infer long-running work from disabled alone, an old hint, or invalid metadata", async () => {
	const { runtime, sent } = fixture();
	for (const body of [
		{ reasoning: { effort: "disabled" } },
		{ ...native, reasoning: { effort: "max" } },
		{ ...native, client_metadata: { "x-codex-turn-metadata": "{" } },
	]) {
		await runtime.request("zdr/example", body, [route]);
	}
	expect(sent.map(s => s.body.reasoning)).toEqual([
		{ effort: "disabled" }, { effort: "max" }, native.reasoning,
	]);
	expect(sent.every(s => !s.body.tools && !s.body.client_metadata)).toBe(true);
});

it("does not send a native Persistent turn on an unconfirmed model or a different pool", async () => {
	const { runtime, sent } = fixture();
	const otherPool = { ...route, id: "separate", kind: "psp" as const };
	const unavailable = { ...route, modelReasoningLevels: undefined };
	for (const model of ["example", "other"]) {
		const result = await runtime.request(`zdr/${model}`, native, [unavailable, otherPool]);
		expect(result.status).toBe(503);
	}
	expect(sent).toHaveLength(0);
});

it("starts Persistent in an existing conversation with one joint tool and reasoning update", async () => {
	const { runtime, sent } = fixture();
	const input = [{ role: "assistant", content: "earlier" }, { role: "user", content: "continue" }];
	await runtime.request("zdr/example", { ...native, input }, [route]);
	const body = sent[0]?.body;
	expect(body?.input).toEqual([...input, {
		type: "configuration_update",
		reasoning: { experimental: { persistent: { deadline: "24h" } } },
		tools: { add: [{ definition: { type: "clock" } }] },
	}]);
	expect(body?.reasoning).toEqual({ summary: "auto" });
	expect(body?.tools).toBeUndefined();
});

it("preserves local clock tools and the original deadline across native tool calls", async () => {
	const sent: Record<string, unknown>[] = [];
	const deadline = { type: "reasoning_deadline", id: "rd_1", deadline: "2030-01-01T00:00:00Z", reason: "activated" };
	const reminder = { type: "current_time_reminder", id: "ctr_1", current_time: "2029-12-31T00:00:00Z" };
	const call = { type: "function_call", name: "sleep", call_id: "one", namespace: "codex_clock", arguments: "{}" };
	const runtime = new ApiModelRuntime(async (url, init) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		sent.push(JSON.parse(String(init?.body)));
		const events = [deadline, reminder, call].map((item, output_index) => ({
			type: "response.output_item.done", output_index, item,
		}));
		const data = [...events, { type: "response.completed", response: { output: [deadline, reminder, call] } }]
			.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join("");
		return new Response(new ReadableStream({
			start(controller) {
				for (const byte of new TextEncoder().encode(data)) controller.enqueue(Uint8Array.of(byte));
				controller.close();
			},
		}), { headers: { "content-type": "text/event-stream" } });
	});
	const input = [{ role: "user", content: "wait" }];
	const local = { type: "namespace", name: "clock", tools: [{ type: "function", name: "sleep" }] };
	const body = { ...native, input, stream: true, tools: [local], client_metadata: {
		"x-codex-turn-metadata": JSON.stringify({ reasoning_effort: "persistent", thread_id: "thread", turn_id: "turn" }),
	} };
	const first = await runtime.request("zdr/example", body, [route]);
	const text = await first.text();
	runtime.completeRequest(first, true);
	expect(sent[0]?.tools).toEqual([{ ...local, name: "codex_clock" }, { type: "clock" }]);
	expect(text.match(/"namespace":"clock"/g)).toHaveLength(2);
	const result = { type: "function_call_output", call_id: "one", output: "done" };
	const followUp = { ...body, input: [...input, { ...call, namespace: "clock" }, result] };
	const second = await runtime.request("zdr/example", followUp, [route]);
	await second.text();
	runtime.completeRequest(second, true);
	expect(sent[1]?.input).toEqual([...input, deadline, reminder, call, result]);
	const other = await runtime.request("zdr/example", { ...followUp, client_metadata: native.client_metadata }, [route]);
	await other.text();
	expect(JSON.stringify(sent[2])).not.toContain("rd_1");
});

it("only restores timing for the completed turn on the same credential and input prefix", async () => {
	const turns = new PersistentTurns(Date.now);
	const selection = { thread_id: "one", turn_id: "first" };
	const input = [{ role: "user", content: "start" }];
	const body = { model: "example", input, reasoning: native.reasoning };
	const timing = { type: "reasoning_deadline", id: "rd_private", deadline: "2030-01-01T12:00:00Z" };
	const tool = { type: "function_call", call_id: "test" };
	const next = { ...body, input: [...input, tool, { type: "function_call_output", call_id: "test" }] };
	for (const status of ["incomplete", "completed"]) {
		const turn = turns.prepare(body, selection, "first-key");
		const stream = turn.response(Response.json({ status, output: [timing, tool] }));
		await new Response(stream).text();
		const follow = turns.prepare(next, selection, "first-key");
		expect(JSON.stringify(follow.payload).includes("rd_private")).toBe(status === "completed");
	}
	for (const other of [
		turns.prepare(next, selection, "second-key"),
		turns.prepare(next, { ...selection, thread_id: "two" }, "first-key"),
		turns.prepare(next, { ...selection, turn_id: "second" }, "first-key"),
		turns.prepare({ ...next, input: [{ role: "user", content: "different" }] }, selection, "first-key"),
	]) expect(JSON.stringify(other.payload)).not.toContain("rd_private");
});

it("keeps a caller's existing namespace independent of the native clock alias", async () => {
	const { runtime, sent } = fixture();
	const existing = { type: "namespace", name: "codex_clock", tools: [] };
	const local = { type: "namespace", name: "clock", tools: [] };
	await runtime.request("zdr/example", { ...native, tools: [existing, local] }, [route]);
	expect(sent[0]?.body.tools).toEqual([existing, { ...local, name: "codex_clock_2" }, { type: "clock" }]);
});

it("keeps indexed API rejection paths without forwarding provider text or malformed fields", async () => {
	for (const param of ["input[5].tools", "input[42].tools.add[0].definition", "input[secret]", "input[1]\nprivate", "input[" + "1".repeat(90) + "]"]) {
		const runtime = new ApiModelRuntime(async (_url, init) => init?.method === "POST"
			? Response.json({ error: { code: "unsupported_value", type: "invalid_request_error", param, message: "private" } }, { status: 400 })
			: Response.json({ data: [{ id: "example" }] }));
		const result = await runtime.request("zdr/example", native, [route]);
		const error = (await result.json()).error;
		expect(result.status).toBe(400);
		expect(error.code).toBe("unsupported_value");
		expect(error.message).not.toContain("private");
		expect(error.param).toBe(param.endsWith("tools") || param.endsWith("definition") ? param : undefined);
	}
});

it("reserves the hosted clock when a restored chat introduced local tools incrementally", async () => {
	const { runtime, sent } = fixture();
	const local = { type: "namespace", name: "clock", tools: [] };
	const original = { type: "additional_tools", role: "developer", tools: [local] };
	const call = { type: "function_call", namespace: "clock", name: "sleep" };
	await runtime.request("zdr/example", {
		...native, tools: [{ type: "namespace", name: "codex_clock", tools: [] }],
		input: [original, call, { role: "user", content: "continue" }],
	}, [route]);
	expect(sent[0]?.body.input).toMatchObject([
		{ tools: [{ name: "codex_clock_2" }] }, { namespace: "codex_clock_2" },
		{ role: "user" }, { type: "configuration_update", tools: { add: [{ definition: { type: "clock" } }] } },
	]);
	expect(local.name).toBe("clock");
});

it("refreshes a compacted prefix once before Persistent and keeps the new user turn and tool continuation", async () => {
	const compact = { type: "compaction", encrypted_content: "old" };
	const prefix = [compact, { type: "function_call", call_id: "old" }, { type: "function_call_output", call_id: "old" },
		{ role: "assistant", content: "finished" }];
	const current = [{ role: "developer", content: "new" }, { role: "user", content: "start" }];
	const window = [{ role: "user", content: "retained" }, { ...compact, encrypted_content: "fresh" }];
	const timing = { type: "reasoning_deadline", id: "rd_fixture" };
	const call = { type: "function_call", call_id: "new" };
	const sent: Record<string, unknown>[] = [];
	const runtime = new ApiModelRuntime(async (url, init) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
		const body = JSON.parse(String(init?.body));
		if (String(url).endsWith("/compact")) {
			expect(String(url)).toBe("https://us.api.openai.com/v1/responses/compact");
			expect(body.input).toEqual(prefix);
			sent.push(body);
			return Response.json({ output: window });
		}
		sent.push(body);
		return Response.json({ status: "completed", output: [timing, call] });
	});
	const input = [...prefix, ...current];
	const request = { ...native, input, client_metadata: {
		"x-codex-turn-metadata": JSON.stringify({ reasoning_effort: "persistent", thread_id: "chat", turn_id: "one" }),
	} };
	const routes = [{ ...route, region: "us" as const }];
	const first = await runtime.request("zdr/example", request, routes);
	await first.text();
	runtime.completeRequest(first, true);
	const result = { type: "function_call_output", call_id: "new", output: "OK" };
	const next = await runtime.request("zdr/example", { ...request, input: [...input, call, result] }, routes);
	await next.text();
	expect(sent).toHaveLength(3);
	expect(sent[1]).toMatchObject({ store: false, tools: [{ type: "clock" }], reasoning: { experimental: { persistent: { deadline: "24h" } } } });
	expect(sent[1]?.input).toEqual([...window, ...current]);
	expect(sent[2]?.input).toEqual([...window, ...current, timing, call, result]);
});

it("never generates on an invalid compact response or silently discards the original history", async () => {
	const paths: string[] = [];
	const runtime = new ApiModelRuntime(async (url) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		paths.push(new URL(String(url)).pathname);
		return Response.json({ output: [] });
	});
	const res = await runtime.request("zdr/example", { ...native, input: [
		{ type: "compaction", encrypted_content: "old" }, { role: "assistant" }, { role: "user" },
	] }, [route]);
	expect(paths).toEqual(["/v1/responses/compact"]);
	expect(res.status).toBe(502);
});

it("starts directly after fresh compaction and skips prewarm and unfinished turns", () => {
	const turns = new PersistentTurns(Date.now);
	const compact = { type: "compaction", encrypted_content: "opaque" };
	const user = { role: "user", content: "next" };
	const fresh = turns.prepare({ ...native, input: [compact, user] }, {}, "key");
	expect(fresh.compactInput).toBeUndefined();
	expect(fresh.payload.input).toEqual([compact, user]);
	expect(fresh.payload.tools).toEqual([{ type: "clock" }]);
	const input = [compact, { role: "assistant" }, user];
	expect(turns.prepare({ ...native, input, generate: false }, {}, "key").compactInput).toBeUndefined();
	expect(turns.prepare({ ...native, input: input.slice(0, 2) }, {}, "key").compactInput).toBeUndefined();
});

it("does not compact fixed effort requests or generate after a failed summary", async () => {
	const paths: string[] = [];
	const runtime = new ApiModelRuntime(async (url) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		paths.push(new URL(String(url)).pathname);
		return String(url).endsWith("/compact")
			? new Response(null, { status: 429, headers: { "retry-after": "120" } })
			: Response.json({});
	});
	const input = [{ type: "compaction" }, { role: "assistant" }, { role: "user" }];
	const fixed = await runtime.request("zdr/example", { input, reasoning: { effort: "max" } }, [route]);
	runtime.completeRequest(fixed, true);
	const result = await runtime.request("zdr/example", { input, ...native }, [route]);
	expect(result.status).toBe(429);
	expect(paths).toEqual(["/v1/responses", "/v1/responses/compact"]);
});

it("recovers completed tool results after restart without a new user message or rerunning tools", () => {
	const turns = new PersistentTurns(Date.now);
	const prefix = [
		{ type: "compaction", encrypted_content: "opaque" },
		{ role: "user", content: "task" },
		{ type: "function_call", call_id: "a" },
		{ type: "function_call", call_id: "b" },
		{ type: "function_call_output", call_id: "b", output: "done" },
	];
	const incomplete = turns.prepare({ ...native, input: prefix }, {}, "key");
	expect(incomplete.compactInput).toBeUndefined();
	const result = { type: "function_call_output", call_id: "a", output: "done" };
	const note = { role: "developer", content: "next" };
	const recovered = turns.prepare({ ...native, input: [...prefix, result, note] }, {}, "key");
	expect(recovered.compactInput).toEqual([...prefix, result]);
	const window = [{ type: "compaction", encrypted_content: "updated" }];
	recovered.applyWindow(window);
	expect(recovered.payload.input).toEqual([...window, note]);
	expect(recovered.payload.tools).toEqual([{ type: "clock" }]);
});

it("fails over to a healthy backup credential on compact auth failure and maps exhausted auth failures to 503", async () => {
	const backup: ApiRouteCredential = { ...route, id: "backup", label: "backup", apiKey: "backup-key", priority: 2 };
	const seenKeys: string[] = [];
	const runtime = new ApiModelRuntime(async (url, init) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		seenKeys.push(`${auth}:${new URL(String(url)).pathname}`);
		if (String(url).endsWith("/compact") && auth === `Bearer ${route.apiKey}`) {
			return new Response(JSON.stringify({ error: { code: "invalid_api_key" } }), { status: 401 });
		}
		if (String(url).endsWith("/compact")) {
			return Response.json({
				output: [{ type: "compaction", encrypted_content: "window-ok" }],
				usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
			});
		}
		return Response.json({ status: "completed", output: [] });
	});
	const input = [{ type: "compaction" }, { role: "assistant" }, { role: "user" }];
	const auxUsages: Array<{ inputTokens: number | null; outputTokens: number | null; statusCode: number }> = [];
	const ok = await runtime.request("zdr/example", { input, ...native }, [route, backup], undefined, undefined, (usage, statusCode) => {
		auxUsages.push({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, statusCode });
	});
	expect(ok.status).toBe(200);
	runtime.completeRequest(ok, true);
	expect(seenKeys).toEqual([
		`Bearer ${route.apiKey}:/v1/responses/compact`,
		"Bearer backup-key:/v1/responses/compact",
		"Bearer backup-key:/v1/responses",
	]);
	expect(auxUsages).toEqual([{ inputTokens: 120, outputTokens: 30, statusCode: 200 }]);

	const exhaustedRuntime = new ApiModelRuntime(async (url) => {
		if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "example" }] });
		return new Response(JSON.stringify({ error: { code: "invalid_api_key" } }), { status: 401 });
	});
	const exhausted = await exhaustedRuntime.request("zdr/example", { input, ...native }, [route]);
	expect(exhausted.status).toBe(503);
});

it("preserves timing item offsets across non-SSE JSON outputs containing reasoning and tool calls", async () => {
	const turns = new PersistentTurns(Date.now);
	const firstInput = [{ type: "message", role: "user", content: "start" }];
	const firstTurn = turns.prepare(
		{ ...native, model: "example", prompt_cache_key: "thread-json", input: firstInput },
		{ thread_id: "thread-json", turn_id: "turn-1" },
		"key",
	);
	const jsonResponse = Response.json({
		status: "completed",
		output: [
			{ type: "reasoning", id: "rs_1" },
			{ type: "clock_call", id: "ck_1" },
			{ type: "clock_call_output", id: "cko_1" },
			{ type: "function_call", id: "fc_1", call_id: "c1", name: "lookup" },
			{ type: "clock_call", id: "ck_2" },
		],
	});
	const stream = firstTurn.response(jsonResponse);
	expect(stream).not.toBeNull();
	await new Response(stream).text();

	const continuationInput = [
		...firstInput,
		{ type: "reasoning", id: "rs_1" },
		{ type: "function_call", id: "fc_1", call_id: "c1", name: "lookup" },
		{ type: "function_call_output", call_id: "c1", output: "ok" },
	];
	const secondTurn = turns.prepare(
		{ ...native, model: "example", prompt_cache_key: "thread-json", input: continuationInput },
		{ thread_id: "thread-json", turn_id: "turn-1" },
		"key",
	);
	expect((secondTurn.payload.input as Array<{ type?: string; id?: string }>).map(i => i.id ?? i.type)).toEqual([
		"message",
		"rs_1",
		"ck_1",
		"cko_1",
		"fc_1",
		"ck_2",
		"function_call_output",
	]);
});
