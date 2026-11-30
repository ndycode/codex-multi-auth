import { isRecord } from "../utils.js";

type Item = Record<string, unknown>;

/** Preserve completed streamed items when the terminal response omits its output. */
export class ResponseOutputHistory {
	private readonly items = new Map<number, {item: Item; complete: boolean; bytes: number}>();
	private bytes = 0;
	private invalid = false;
	constructor(private readonly maxBytes: number) {}

	observe(event: Item): void {
		if (event.type === "response.output_item.interrupted") {
			this.discard(event);
			return;
		}
		if (event.type !== "response.output_item.added" && event.type !== "response.output_item.done") return;
		const index = event.output_index;
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || !isRecord(event.item)) {
			this.invalidate();
			return;
		}
		const complete = event.type === "response.output_item.done";
		if (!complete && this.items.get(index)?.complete) return;
		this.put(index, event.item, complete);
	}

	finish(output: unknown): Item[] | undefined {
		if (this.invalid) return undefined;
		if (Array.isArray(output)) {
			// Match terminal rows in one pass over the streamed history. Scanning
			// the whole map for every output row made continuation of a long stream
			// quadratic; duplicate ids keep first-insertion precedence here exactly
			// as they did in the scan.
			const indexById = new Map<string, number>();
			for (const [index, entry] of this.items) {
				const id = entry.item.id;
				if (typeof id === "string" && !indexById.has(id)) indexById.set(id, index);
			}
			for (const [position, item] of output.entries()) {
				if (!isRecord(item)) { this.invalidate(); break; }
				const match = typeof item.id === "string" ? indexById.get(item.id) : undefined;
				let index = match ?? position;
				const existing = this.items.get(index);
				if (match === undefined && existing && existing.item.id !== item.id) {
					index = Math.max(...this.items.keys()) + 1;
				}
				this.put(index, item, true);
				if (this.invalid) break;
				if (typeof item.id === "string" && !indexById.has(item.id)) {
					indexById.set(item.id, index);
				}
			}
		}
		if (this.invalid || [...this.items.values()].some(entry => !entry.complete)) return undefined;
		return [...this.items].sort(([a], [b]) => a - b).map(([, entry]) => entry.item);
	}

	/**
	 * An interrupt with `discard_partial_items` drops the in-progress item from
	 * the server's history. Drop it here too, or the chain looks incomplete and
	 * the next `previous_response_id` continuation cannot be reconstructed.
	 */
	private discard(event: Item): void {
		const index = event.output_index;
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
			this.invalidate();
			return;
		}
		const entry = this.items.get(index);
		if (!entry) return;
		const itemId = event.item_id;
		// A mismatched id means our view of the stream diverged from upstream.
		if (typeof itemId === "string" && typeof entry.item.id === "string" && entry.item.id !== itemId) {
			this.invalidate();
			return;
		}
		this.bytes -= entry.bytes;
		this.items.delete(index);
	}

	private invalidate(): void {
		this.invalid = true;
		this.items.clear();
		this.bytes = 0;
	}
	private put(index: number, item: Item, complete: boolean): void {
		if (this.invalid) return;
		const bytes = Buffer.byteLength(JSON.stringify(item));
		this.bytes += bytes - (this.items.get(index)?.bytes ?? 0);
		if (this.bytes > this.maxBytes || (!this.items.has(index) && this.items.size >= 4096)) {
			this.invalidate();
			return;
		}
		this.items.set(index, {item, complete, bytes});
	}
}

/** A replay must carry each tool call before its corresponding result. */
export function hasOrphanToolResult(input: unknown): boolean {
	if (!Array.isArray(input)) return false;
	const calls = new Set<string>();
	for (const item of input) {
		if (!isRecord(item)) continue;
		if (item.type === "function_call" || item.type === "custom_tool_call") {
			if (typeof item.call_id === "string") calls.add(`${item.type}:${item.call_id}`);
		} else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
			if (typeof item.call_id !== "string" || !calls.has(`${item.type.slice(0, -7)}:${item.call_id}`)) return true;
		}
	}
	return false;
}
