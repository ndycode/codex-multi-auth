import { createHash } from "node:crypto";
import type { ApiRouteCredential } from "../api-route-store.js";
import { PERSISTENT_REASONING_EFFORT, PERSISTENT_WIRE_REASONING_EFFORT } from "../constants.js";
import { isRecord } from "../utils.js";

type Item = Record<string, unknown>;
const timingTypes = ["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"] as const;
const maxTimingItems = 1024;
const maxTimingBytes = 256 * 1024;

function isTimingItem(item: Item): boolean {
	return timingTypes.some(type => type === item.type);
}

/** A bare "disabled" from a non-Codex caller must not start a long-running job. */
export function persistentSelection(body: Item): Item | undefined {
	if (!isRecord(body.reasoning)) return;
	if (body.reasoning.effort === PERSISTENT_REASONING_EFFORT) return {};
	if (body.reasoning.effort !== PERSISTENT_WIRE_REASONING_EFFORT || !isRecord(body.client_metadata)) return;
	const metadata = body.client_metadata["x-codex-turn-metadata"];
	if (typeof metadata !== "string") return;
	try {
		const turn: unknown = JSON.parse(metadata);
		if (isRecord(turn) && turn.reasoning_effort === PERSISTENT_REASONING_EFFORT) return turn;
	} catch {
		// Ignore malformed optional metadata.
	}
	return undefined;
}

/** Unknown effort lists normally allow forwarding. Persistent needs an explicit declaration. */
export function declaresPersistentMode(route: ApiRouteCredential, model: string): boolean {
	const levels = route.modelReasoningLevels?.[model];
	if (Array.isArray(levels)) return levels.includes(PERSISTENT_REASONING_EFFORT);
	const profile = route.modelProfiles?.[model]?.supported_reasoning_levels;
	return Array.isArray(profile) && profile.some(level =>
		isRecord(level) && level.effort === PERSISTENT_REASONING_EFFORT);
}

function mapCall(item: unknown, from: string, to: string): unknown {
	if (!isRecord(item) || item.namespace !== from ||
		(item.type !== "function_call" && item.type !== "function_call_output")) return item;
	return { ...item, namespace: to };
}

/** The API reserves "clock". Keep Codex's local sleep and time functions callable. */
function aliasClock(payload: Item): string | undefined {
	const tools: unknown[] = Array.isArray(payload.tools) ? payload.tools : [];
	const input: unknown[] = Array.isArray(payload.input) ? payload.input : [];
	const incremental = (item: unknown): item is Item & { tools: unknown[] } =>
		isRecord(item) && item.type === "additional_tools" && Array.isArray(item.tools);
	const definitions = [...tools, ...input.filter(incremental).flatMap(item => item.tools)].filter(isRecord);
	const local = (tool: Item) => tool.type === "namespace" && tool.name === "clock";
	if (!definitions.some(local)) return;
	const names = new Set(definitions.map(t => t.name));
	let alias = "codex_clock";
	for (let n = 2; names.has(alias); n++) alias = "codex_clock_" + n;
	const rename = (tool: unknown) => isRecord(tool) && local(tool) ? { ...tool, name: alias } : tool;
	if (Array.isArray(payload.tools)) payload.tools = tools.map(rename);
	if (Array.isArray(payload.input))
		payload.input = input.map(item => incremental(item)
			? { ...item, tools: item.tools.map(rename) }
			: mapCall(item, "clock", alias));
	return alias;
}

interface TimingHistory {
	// Offsets count the original native items, excluding the API-only items.
	at: number;
	item: Item;
}

interface WindowReplacement {
	bytes: number;
	end: number;
	output: Item[];
}

interface Turn {
	window?: WindowReplacement;
	expires: number;
	inputLength: number;
	prefix: string;
	updateAt?: number;
	history: TimingHistory[];
}

function fingerprint(items: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

/** Native clients can drop timing items before sending tool results. Keep only those
 * items and any refreshed compact window in memory, scoped to one provider credential, model, thread and turn. */
export class PersistentTurns {
	private readonly turns = new Map<string, Turn>();

	// Bound retained compact windows across all active turns, including user
	// messages returned alongside the encrypted summary.
	private trimWindows() {
		let bytes = 0;
		for (const [key, turn] of [...this.turns.entries()].reverse()) {
			if (turn.window && (bytes += turn.window.bytes) > 32 * 1024 * 1024) this.turns.delete(key);
		}
	}

	constructor(private readonly now: () => number) {}

	prepare(body: Item, selection: Item, credential: string) {
		const payload = { ...body };
		const alias = aliasClock(payload);
		const key = typeof selection.thread_id === "string" && selection.thread_id &&
			typeof selection.turn_id === "string" && selection.turn_id
			? fingerprint([credential, body.model, selection.thread_id, selection.turn_id]) : undefined;
		const now = this.now();
		for (const [id, turn] of this.turns) if (turn.expires <= now) this.turns.delete(id);
		const input: unknown[] = Array.isArray(payload.input) ? payload.input : [];
		const saved = key ? this.turns.get(key) : undefined;
		// After a fork, compaction or history rewrite, offsets no longer describe
		// this input. Never splice old timing into an unrelated sequence.
		const prior = saved && input.length > saved.inputLength &&
			fingerprint(input.slice(0, saved.inputLength)) === saved.prefix ? saved : undefined;
		const hasDeadline = input.some(item => isRecord(item) && item.type === "reasoning_deadline");
		const history = hasDeadline ? [] : prior?.history ?? [];
		// When switching an existing chat, the clock and Persistent must be
		// activated together after the old outputs, never retroactively.
		let compactAt = -1;
		let lastOutput = -1;
		const pendingCalls = new Set<string>();
		for (const [index, item] of input.entries()) {
			if (!isRecord(item)) continue;
			if (item.type === "compaction") {
				compactAt = index;
				pendingCalls.clear();
			}
			if (compactAt >= 0 && typeof item.call_id === "string") {
				if (item.type === "function_call" || item.type === "custom_tool_call") pendingCalls.add(item.call_id);
				if (item.type === "function_call_output" || item.type === "custom_tool_call_output") pendingCalls.delete(item.call_id);
			}
			if (item.role === "assistant" || item.type === "reasoning" || item.type === "function_call" ||
				item.type === "custom_tool_call" || item.type === "web_search_call" ||
				item.type === "function_call_output" || item.type === "custom_tool_call_output") lastOutput = index;
		}
		const switching = !prior && !hasDeadline && compactAt < 0 && lastOutput >= 0;
		// Tool updates require full tool history. A compacted chat must start with
		// the hosted clock at request level. Refresh completed output only, never
		// compact the new user request or a pending tool continuation.
		let window = prior?.window;
		const end = lastOutput + 1;
		const tail = input[lastOutput];
		const toolReturn = isRecord(tail) && (tail.type === "function_call_output" || tail.type === "custom_tool_call_output");
		const compactInput = !prior && !hasDeadline && compactAt >= 0 && lastOutput > compactAt &&
			pendingCalls.size === 0 && (toolReturn || input.slice(end).some(item => isRecord(item) && item.role === "user")) &&
			body.generate !== false
			? input.slice(0, end).filter(item => !isRecord(item) || item.type !== "configuration_update")
			: undefined;
		const updateAt = switching ? input.length : prior?.updateAt;
		const reasoning = isRecord(payload.reasoning) ? { ...payload.reasoning } : {};
		delete reasoning.effort;
		const experimental = isRecord(reasoning.experimental) ? reasoning.experimental : {};
		const settings = { experimental: { persistent: { deadline: "24h" }, ...experimental } };
		const clock = { type: "clock" };
		const tools = payload.tools ?? [];
		if (hasDeadline) {
			// The deadline is the durable activation record. After a router restart the
			// in-memory turn cache is empty, but enabling Persistent again makes the API
			// reject an otherwise valid continuation as a duplicate configuration.
			const continuationExperimental = { ...experimental };
			delete continuationExperimental.persistent;
			if (Object.keys(continuationExperimental).length) reasoning.experimental = continuationExperimental;
			else delete reasoning.experimental;
			if (Object.keys(reasoning).length) payload.reasoning = reasoning;
			else delete payload.reasoning;
			if (Array.isArray(tools) && !tools.some(t => isRecord(t) && t.type === "clock"))
				payload.tools = [...tools, clock];
		} else if (updateAt === undefined) {
			payload.reasoning = { ...reasoning, ...settings };
			if (Array.isArray(tools) && !tools.some(t => isRecord(t) && t.type === "clock"))
				payload.tools = [...tools, clock];
		} else {
			delete reasoning.experimental;
			if (Object.keys(reasoning).length) payload.reasoning = reasoning;
			else delete payload.reasoning;
			if (Array.isArray(tools) && tools.some(t => isRecord(t) && t.type === "clock"))
				payload.tools = tools.filter(t => !isRecord(t) || t.type !== "clock");
		}
		if (history.length || updateAt !== undefined) {
			const additions = [...history];
			if (updateAt !== undefined) additions.unshift({ at: updateAt, item: {
				type: "configuration_update", reasoning: settings, tools: { add: [{ definition: clock }] },
			} });
			const restored: unknown[] = [];
			let index = 0;
			for (const entry of additions) {
				while (index < entry.at && index < input.length) restored.push(input[index++]);
				restored.push(entry.item);
			}
			while (index < input.length) restored.push(input[index++]);
			payload.input = restored;
		}
		// Timing offsets are in native input coordinates. Apply the replacement last.
		if (window && Array.isArray(payload.input))
			payload.input = [...window.output, ...payload.input.slice(window.end)];
		const applyWindow = (output: Item[]) => {
			window = { end, output, bytes: Buffer.byteLength(JSON.stringify(output)) };
			payload.input = [...output, ...input.slice(end)];
		};
		const include = payload.include ?? [];
		if (Array.isArray(include) && !include.includes("reasoning.encrypted_content"))
			payload.include = [...include, "reasoning.encrypted_content"];
		const prefix = key ? fingerprint(input) : undefined;
		const inputLength = input.length;
		const prewarm = body.generate === false;
		let resumedAfterDuplicate = false;
		const resumeAfterDuplicateActivation = () => {
			if (resumedAfterDuplicate || prior || hasDeadline || compactAt < 0) return false;
			const currentReasoning = isRecord(payload.reasoning) ? { ...payload.reasoning } : {};
			const currentExperimental = isRecord(currentReasoning.experimental)
				? { ...currentReasoning.experimental } : {};
			if (!Object.hasOwn(currentExperimental, "persistent")) return false;
			delete currentExperimental.persistent;
			if (Object.keys(currentExperimental).length) currentReasoning.experimental = currentExperimental;
			else delete currentReasoning.experimental;
			if (Object.keys(currentReasoning).length) payload.reasoning = currentReasoning;
			else delete payload.reasoning;
			const currentTools = payload.tools ?? [];
			if (Array.isArray(currentTools) && !currentTools.some(t => isRecord(t) && t.type === "clock"))
				payload.tools = [...currentTools, clock];
			resumedAfterDuplicate = true;
			return true;
		};
		const remember = (added: TimingHistory[]) => {
			if (!key || !prefix || !added.length || hasDeadline || prewarm) return;
			const next = [...history, ...added];
			if (next.length > maxTimingItems || Buffer.byteLength(JSON.stringify(next)) > maxTimingBytes) return;
			if (this.turns.size >= 128 && !this.turns.has(key)) this.turns.delete(this.turns.keys().next().value ?? "");
			this.turns.set(key, { inputLength, prefix, updateAt, window, history: next, expires: prior?.expires ?? now + 86_400_000 });
			if (window) this.trimWindows();
		};
		return {
			payload, compactInput, applyWindow, resumeAfterDuplicateActivation,
			response: (res: Response) => nativeResponse(res, alias, inputLength, remember),
		};
	}
}

/** Rewrite only tool-call namespace fields, never arguments or assistant text.
 * HTTP and the WebSocket gateway both deliver one JSON event per SSE data line. */
function nativeResponse(
	res: Response, alias: string | undefined, offset: number, remember: (history: TimingHistory[]) => void,
): ReadableStream<Uint8Array> | null {
	if (!res.body) return null;
	const type = res.headers.get("content-type")?.toLowerCase() ?? "";
	const sse = type.includes("text/event-stream");
	if (!sse && !type.includes("application/json")) return res.body;
	const added: TimingHistory[] = [];
	const seen = new Set<string>();
	let size = 0;
	const observe = (item: unknown) => {
		if (!isRecord(item) || !isTimingItem(item)) return;
		if (typeof item.id === "string" && seen.has(item.id)) return;
		if (added.length >= maxTimingItems || (size += Buffer.byteLength(JSON.stringify(item))) > maxTimingBytes) return;
		if (typeof item.id === "string") seen.add(item.id);
		added.push({ at: offset, item });
	};
	const restore = (item: unknown) => alias ? mapCall(item, alias, "clock") : item;
	const line = (raw: string) => {
		if (sse && !raw.startsWith("data:")) return raw;
		let event: unknown;
		try { event = JSON.parse(sse ? raw.slice(5) : raw); } catch { return raw; }
		if (!isRecord(event)) return raw;
		let changed = false;
		if (isRecord(event.item)) {
			if (event.type === "response.output_item.done") {
				observe(event.item);
				if (!isTimingItem(event.item)) offset++;
			}
			const mapped = restore(event.item);
			changed = mapped !== event.item;
			event.item = mapped;
		}
		const response = sse ? event.response : event;
		if (isRecord(response) && (event.type === "response.completed" || (!sse && response.status === "completed"))) {
			if (Array.isArray(response.output)) {
				response.output = response.output.map(item => {
					observe(item);
					if (!sse && isRecord(item) && !isTimingItem(item)) offset++;
					const mapped = restore(item);
					if (mapped !== item) changed = true;
					return mapped;
				});
			}
			remember(added);
		}
		return changed ? (sse ? "data: " : "") + JSON.stringify(event) + (raw.endsWith("\r") ? "\r" : "") : raw;
	};
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let pending = "";
	return res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			pending += decoder.decode(chunk, { stream: true });
			if (sse) {
				const lines = pending.split("\n");
				pending = lines.pop() ?? "";
				if (lines.length) controller.enqueue(encoder.encode(lines.map(line).join("\n") + "\n"));
			}
			if (pending.length > 16 * 1024 * 1024) throw Error("Persistent response item too large");
		},
		flush(controller) {
			pending += decoder.decode();
			if (pending) controller.enqueue(encoder.encode(line(pending)));
		},
	}));
}
