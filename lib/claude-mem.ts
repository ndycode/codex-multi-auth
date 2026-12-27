import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { basename } from "node:path";
import { resolveProjectStorageIdentityRoot } from "./storage/paths.js";

export const CLAUDE_MEM_HOMEPAGE_URL = "https://github.com/thedotmack/claude-mem";
export const CLAUDE_MEM_LOCAL_STDIO_COMMAND = [
	"npx",
	"-y",
	"claude-mem@17.18.1",
	"mcp",
] as const;
export const CLAUDE_MEM_HOSTED_MCP_URL = "https://cmem.ai/api/mcp";
export const CLAUDE_MEM_OAUTH_REGISTER_URL = "https://cmem.ai/oauth/register";
export const CLAUDE_MEM_DEFAULT_WORKER_URL = "http://127.0.0.1:37777";
export const CLAUDE_MEM_USER_AGENT = "claude-mem-codex-multi-auth/0.1.0";

export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const CLAUDE_MEM_MAX_JSON_DEPTH = 64;
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 5_000;
export const CLAUDE_MEM_SEMANTIC_MIN_QUERY_LEN = 20;

export const CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS = 200_000;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS = 400_000;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES = 4;

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export interface ClaudeMemClientConfig {
	enabled?: boolean;
	project?: string;
	workerUrl?: string;
	token?: string;
	allowSave?: boolean;
	allowRemote?: boolean;
	timeoutMs?: number;
	maxResponseBytes?: number;
	getWorkerUrl?: () => string | undefined;
	getToken?: () => string | undefined;
	getProject?: () => string | undefined;
}

export interface ClaudeMemObservation {
	id?: number | string;
	project: string;
	title?: string;
	text?: string;
	obs_type?: string;
	type?: string;
	created_at?: string;
	metadata?: Record<string, unknown>;
}

export type ClaudeMemResult<T> =
	| { ok: true; data: T }
	| { ok: false; error: string; offline?: boolean; refused?: boolean };

export interface ClaudeMemScrubOptions {
	maxChars?: number;
	maxOps?: number;
	maxPasses?: number;
}

export type ClaudeMemScrubResult =
	| { ok: true; value: string; strippedSpans: number }
	| {
			ok: false;
			reason: "scan_cap_exceeded" | "pass_exhausted" | "malformed_private_tag";
	  };

export interface ClaudeMemMcpPreset {
	mode: "local" | "hosted";
	serverName: string;
	command?: readonly string[];
	url?: string;
	oauthRegisterUrl?: string;
	env?: Record<string, string>;
}

function parseBoolEnv(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function validateClaudeMemProject(project: unknown): string | null {
	if (typeof project !== "string") return null;
	if (hasControlChars(project)) return null;
	const trimmed = project.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function deriveClaudeMemProject(directory: string): string | null {
	if (typeof directory !== "string" || hasControlChars(directory)) return null;
	const trimmed = directory.trim().replace(/[\\/]+$/, "");
	if (!trimmed) return null;
	const rawIdentityRoot =
		resolveProjectStorageIdentityRoot(trimmed).replace(/[\\/]+$/, "") || trimmed;
	const isWindowsPath =
		process.platform === "win32" ||
		/^[A-Za-z]:[\\/]/.test(rawIdentityRoot) ||
		rawIdentityRoot.startsWith("\\\\");
	const identityRoot = isWindowsPath
		? rawIdentityRoot.replace(/\\/g, "/").replace(/\/+$/, "")
		: rawIdentityRoot;
	const lastSegment = isWindowsPath
		? (identityRoot.split("/").pop() ?? "")
		: basename(identityRoot);
	const base =
		lastSegment
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "workspace";
	const hash = createHash("sha256").update(identityRoot).digest("hex").slice(0, 8);
	return `${base}-${hash}`;
}

export function loadClaudeMemConfigFromEnv(
	env: NodeJS.ProcessEnv = process.env,
): ClaudeMemClientConfig {
	const enabled = parseBoolEnv(env.CLAUDE_MEM_ENABLED);
	const project = validateClaudeMemProject(env.CLAUDE_MEM_PROJECT) ?? undefined;
	const workerUrl = env.CLAUDE_MEM_WORKER_URL?.trim() || CLAUDE_MEM_DEFAULT_WORKER_URL;
	const token = env.CLAUDE_MEM_TOKEN?.trim() || undefined;
	const allowSave = parseBoolEnv(env.CLAUDE_MEM_ALLOW_SAVE);
	const allowRemote = parseBoolEnv(env.CLAUDE_MEM_ALLOW_REMOTE);
	return {
		enabled,
		project,
		workerUrl,
		token,
		allowSave,
		allowRemote,
	};
}

export function getClaudeMemMcpPresets(options: { project?: string } = {}): {
	local: ClaudeMemMcpPreset;
	hosted: ClaudeMemMcpPreset;
} {
	let validatedProject: string | undefined;
	if (options.project !== undefined) {
		const valid = validateClaudeMemProject(options.project);
		if (!valid) {
			throw new Error("Claude-Mem project must be non-empty without control characters");
		}
		validatedProject = valid;
	}
	return {
		local: {
			mode: "local",
			serverName: "claude_mem",
			command: [...CLAUDE_MEM_LOCAL_STDIO_COMMAND],
			...(validatedProject ? { env: { CLAUDE_MEM_PROJECT: validatedProject } } : {}),
		},
		hosted: {
			mode: "hosted",
			serverName: "claude_mem_hosted",
			url: CLAUDE_MEM_HOSTED_MCP_URL,
			oauthRegisterUrl: CLAUDE_MEM_OAUTH_REGISTER_URL,
		},
	};
}

export function formatCodexClaudeMemToml(options: {
	mode?: "local" | "hosted";
	project?: string;
	enabled?: boolean;
} = {}): string {
	const mode = options.mode ?? "local";
	const enabled = options.enabled === true;
	if (mode === "hosted") {
		return [
			"[mcp_servers.claude_mem]",
			`url = "${CLAUDE_MEM_HOSTED_MCP_URL}"`,
			`enabled = ${enabled ? "true" : "false"}`,
			"",
		].join("\n");
	}
	const project = validateClaudeMemProject(options.project);
	if (!project) {
		throw new Error("Claude-Mem project must be non-empty without control characters");
	}
	const lines = [
		"[mcp_servers.claude_mem]",
		'command = "npx"',
		'args = ["-y", "claude-mem@17.18.1", "mcp"]',
		`enabled = ${enabled ? "true" : "false"}`,
		"",
		"[mcp_servers.claude_mem.env]",
		`CLAUDE_MEM_PROJECT = "${project.replace(/["\\]/g, "\\$&")}"`,
		"",
	];
	return lines.join("\n");
}

function isLoopbackIpv4(host: string): boolean {
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
	if (nums.some((n) => n < 0 || n > 255)) return false;
	return nums[0] === 127;
}

export function isLoopbackHost(hostname: string): boolean {
	const unwrapped = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (unwrapped === "localhost" || unwrapped === "::1") return true;
	if (isLoopbackIpv4(unwrapped)) return true;
	if (unwrapped.startsWith("::ffff:")) {
		const mapped = unwrapped.slice("::ffff:".length);
		if (isLoopbackIpv4(mapped)) return true;
		const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
		if (hexMatch) {
			const hi = Number.parseInt(hexMatch[1] ?? "", 16);
			return (hi >> 8) === 127;
		}
	}
	return false;
}

export function validateClaudeMemWorkerUrl(
	rawUrl: string | undefined,
	allowRemote = false,
): { ok: true; url: URL } | { ok: false; error: string } {
	if (typeof rawUrl !== "string" || hasControlChars(rawUrl)) {
		return { ok: false, error: "Invalid workerUrl: missing or contains control characters" };
	}
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return { ok: false, error: "Invalid workerUrl: empty" };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Invalid workerUrl: malformed URL" };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Invalid workerUrl: embedded credentials rejected" };
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, error: "Invalid workerUrl: unexpected query or fragment rejected" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "Invalid workerUrl: unsupported protocol" };
	}
	const loopback = isLoopbackHost(parsed.hostname);
	if (!loopback) {
		if (!allowRemote) {
			return { ok: false, error: "Invalid workerUrl: non-loopback host requires allowRemote" };
		}
		if (parsed.protocol !== "https:") {
			return { ok: false, error: "Invalid workerUrl: non-loopback remote requires https://" };
		}
	}
	return { ok: true, url: parsed };
}

function isAsciiWhitespace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isTagNameBoundary(code: number | undefined): boolean {
	return code === undefined || isAsciiWhitespace(code) || code === 62 || code === 47;
}

interface PrivateFrame {
	start: number;
	frameReconstructed: boolean;
}

export function scrubPrivateTags(
	input: string,
	options: ClaudeMemScrubOptions = {},
): ClaudeMemScrubResult {
	const maxChars = options.maxChars ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS;
	const maxOps = options.maxOps ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS;
	const maxPasses = options.maxPasses ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES;

	if (input.length > maxChars || maxChars < 0 || maxOps < 0 || maxPasses < 1) {
		return { ok: false, reason: "scan_cap_exceeded" };
	}

	let current = input;
	let splicedBoundary = new Uint8Array(current.length + 1);
	let totalStripped = 0;
	let ops = 0;

	for (let pass = 0; pass <= maxPasses; pass += 1) {
		if (current.length > maxChars) {
			return { ok: false, reason: "scan_cap_exceeded" };
		}

		const stack: PrivateFrame[] = [];
		const removeRanges: Array<[number, number]> = [];
		const len = current.length;
		let i = 0;

		while (i < len) {
			ops += 1;
			if (ops > maxOps) return { ok: false, reason: "scan_cap_exceeded" };

			if (current.charCodeAt(i) !== 60) {
				i += 1;
				continue;
			}

			if (
				i + 9 <= len &&
				current.slice(i, i + 9).toLowerCase() === "</private" &&
				isTagNameBoundary(current.charCodeAt(i + 9))
			) {
				let j = i + 9;
				while (j < len && isAsciiWhitespace(current.charCodeAt(j))) {
					j += 1;
					ops += 1;
					if (ops > maxOps) return { ok: false, reason: "scan_cap_exceeded" };
				}
				if (j < len && current.charCodeAt(j) === 62) {
					let tokenReconstructed = false;
					for (let k = i + 1; k <= j; k += 1) {
						if (splicedBoundary[k] === 1) {
							tokenReconstructed = true;
							break;
						}
					}

					const top = stack[stack.length - 1];
					if (top) {
						if (tokenReconstructed && !top.frameReconstructed) {
							i = j + 1;
							continue;
						}
						stack.pop();
						if (stack.length === 0) {
							removeRanges.push([top.start, j + 1]);
						}
					} else {
						removeRanges.push([i, j + 1]);
					}
					i = j + 1;
					continue;
				}
			}

			if (
				i + 8 <= len &&
				current.slice(i, i + 8).toLowerCase() === "<private" &&
				isTagNameBoundary(current.charCodeAt(i + 8))
			) {
				let j = i + 8;
				let quote: number | null = null;
				let foundClose = false;
				let hitNestedOpen = false;
				let hitNestedClose = false;
				let lastNonWsBeforeClose = 0;

				while (j < len) {
					ops += 1;
					if (ops > maxOps) return { ok: false, reason: "scan_cap_exceeded" };
					const ch = current.charCodeAt(j);
					if (quote !== null) {
						if (ch === quote) quote = null;
						j += 1;
						continue;
					}
					if (ch === 34 || ch === 39) {
						quote = ch;
						lastNonWsBeforeClose = ch;
						j += 1;
						continue;
					}
					if (ch === 62) {
						foundClose = true;
						break;
					}
					if (ch === 60) {
						const isNestedOpen =
							j + 8 <= len &&
							current.slice(j, j + 8).toLowerCase() === "<private" &&
							isTagNameBoundary(current.charCodeAt(j + 8));
						const isNestedClose =
							j + 9 <= len &&
							current.slice(j, j + 9).toLowerCase() === "</private" &&
							isTagNameBoundary(current.charCodeAt(j + 9));
						if (isNestedClose) {
							hitNestedClose = true;
							break;
						}
						if (isNestedOpen) {
							hitNestedOpen = true;
							break;
						}
					}
					if (!isAsciiWhitespace(ch)) {
						lastNonWsBeforeClose = ch;
					}
					j += 1;
				}

				let tokenReconstructed = false;
				const scanEnd = foundClose ? j : Math.min(j, len - 1);
				for (let k = i + 1; k <= scanEnd; k += 1) {
					if (splicedBoundary[k] === 1) {
						tokenReconstructed = true;
						break;
					}
				}

				if (!foundClose) {
					if (hitNestedClose) {
						return { ok: false, reason: "malformed_private_tag" };
					}
					if (hitNestedOpen) {
						stack.push({ start: i, frameReconstructed: tokenReconstructed });
						i = j;
						continue;
					}
					if (stack.length === 0) {
						removeRanges.push([i, len]);
					}
					break;
				}

				if (lastNonWsBeforeClose === 47) {
					if (stack.length === 0) {
						removeRanges.push([i, j + 1]);
					}
				} else {
					stack.push({ start: i, frameReconstructed: tokenReconstructed });
				}
				i = j + 1;
				continue;
			}

			i += 1;
		}

		const outermost = stack[0];
		if (outermost) {
			removeRanges.push([outermost.start, len]);
		}

		if (removeRanges.length === 0) {
			return { ok: true, value: current, strippedSpans: totalStripped };
		}

		if (pass === maxPasses) {
			return { ok: false, reason: "pass_exhausted" };
		}

		totalStripped += removeRanges.length;

		const chunks: string[] = [];
		let keptLength = 0;
		let cursor = 0;
		for (const [start, end] of removeRanges) {
			if (start > cursor) {
				chunks.push(current.slice(cursor, start));
				keptLength += start - cursor;
			}
			cursor = end;
		}
		if (cursor < len) {
			chunks.push(current.slice(cursor));
			keptLength += len - cursor;
		}

		const nextSpliced = new Uint8Array(keptLength + 1);
		let outIdx = 0;
		cursor = 0;
		for (const [start, end] of removeRanges) {
			if (start > cursor) {
				for (let k = cursor; k < start; k += 1) {
					if (splicedBoundary[k] === 1 && outIdx > 0) {
						nextSpliced[outIdx] = 1;
					}
					outIdx += 1;
				}
			}
			nextSpliced[outIdx] = 1;
			cursor = end;
		}
		if (cursor < len) {
			for (let k = cursor; k < len; k += 1) {
				if (splicedBoundary[k] === 1 && outIdx > 0) {
					nextSpliced[outIdx] = 1;
				}
				outIdx += 1;
			}
		}

		current = chunks.join("");
		splicedBoundary = nextSpliced;
	}

	return { ok: false, reason: "pass_exhausted" };
}

const PEM_PRIVATE_KEY_RE =
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const BEARER_TOKEN_RE = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;
const API_KEY_TOKEN_RE =
	/(?<![A-Za-z0-9])(?:sk-(?:proj-|ant-[a-z0-9_-]*-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16}|cma_local_[A-Za-z0-9_-]{12,}|RT_ch_[A-Za-z0-9._~+/=-]{8,})(?![A-Za-z0-9_])/gi;
const SENSITIVE_METADATA_KEY_RE =
	/^(?:access|refresh|id|api|auth|bearer|client|session|oauth|experimentalbearer)?[_-]?token$|authorization|api[_-]?key|secret|password|passwd|credential|private[_-]?key|cookie|x-claude-mem-token/i;
const MAX_METADATA_DEPTH = 32;

export function redactClaudeMemSecrets(input: string): string {
	return input
		.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
		.replace(BEARER_TOKEN_RE, "$1 [REDACTED]")
		.replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
		.replace(API_KEY_TOKEN_RE, "[REDACTED_KEY]");
}

function isPayloadRefusal(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return value.isError === true || value.ok === false || value.success === false;
}

function hasValidObservationId(row: ClaudeMemObservation): boolean {
	if (typeof row.id === "number") {
		return Number.isSafeInteger(row.id) && row.id > 0;
	}
	if (typeof row.id === "string") {
		return row.id.trim().length > 0;
	}
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type SanitizeMetaOutcome =
	| { ok: true; value: unknown }
	| { ok: false; error: string };

const MAX_METADATA_NODES = 20_000;

function chargeMetadataBudget(
	state: { totalChars: number; maxChars: number; nodes: number; maxNodes: number },
	chars: number,
): boolean {
	state.nodes += 1;
	state.totalChars += chars;
	return state.nodes <= state.maxNodes && state.totalChars <= state.maxChars;
}

function sanitizeMetadataValue(
	value: unknown,
	state: { totalChars: number; maxChars: number; nodes: number; maxNodes: number },
	scrubOptions: ClaudeMemScrubOptions | undefined,
	depth: number,
	active: Set<object>,
): SanitizeMetaOutcome {
	if (typeof value === "string") {
		if (!chargeMetadataBudget(state, value.length + 2)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		const valScrub = scrubPrivateTags(value, scrubOptions);
		if (!valScrub.ok) {
			return { ok: false, error: `Refused save locally (${valScrub.reason})` };
		}
		return { ok: true, value: redactClaudeMemSecrets(valScrub.value) };
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			return { ok: false, error: "Refused save locally (non_serializable_metadata)" };
		}
		if (!chargeMetadataBudget(state, String(value).length)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		return { ok: true, value };
	}
	if (typeof value === "boolean") {
		if (!chargeMetadataBudget(state, value ? 4 : 5)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		return { ok: true, value };
	}
	if (value === null) {
		if (!chargeMetadataBudget(state, 4)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		return { ok: true, value };
	}
	if (typeof value === "undefined") {
		return { ok: true, value: undefined };
	}
	if (typeof value !== "object") {
		return { ok: false, error: "Refused save locally (non_serializable_metadata)" };
	}
	if (depth >= MAX_METADATA_DEPTH || active.has(value)) {
		return { ok: false, error: "Refused save locally (non_serializable_metadata)" };
	}
	if (Array.isArray(value)) {
		if (!chargeMetadataBudget(state, 2)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		active.add(value);
		try {
			const out: unknown[] = [];
			for (let idx = 0; idx < value.length; idx += 1) {
				const item = value[idx];
				if (idx > 0) {
					state.totalChars += 1;
					if (state.totalChars > state.maxChars) {
						return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
					}
				}
				if (item === undefined) {
					if (!chargeMetadataBudget(state, 4)) {
						return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
					}
					out.push(null);
					continue;
				}
				const sanitized = sanitizeMetadataValue(item, state, scrubOptions, depth + 1, active);
				if (!sanitized.ok) return sanitized;
				out.push(sanitized.value);
			}
			return { ok: true, value: out };
		} finally {
			active.delete(value);
		}
	}
	if (isRecord(value)) {
		const proto = Object.getPrototypeOf(value) as object | null;
		if (proto !== Object.prototype && proto !== null) {
			return { ok: false, error: "Refused save locally (non_serializable_metadata)" };
		}
		if (!chargeMetadataBudget(state, 2)) {
			return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
		}
		active.add(value);
		try {
			const out: Record<string, unknown> = {};
			for (const [rawKey, rawVal] of Object.entries(value)) {
				if (rawVal === undefined) continue;
				if (!chargeMetadataBudget(state, rawKey.length + 4)) {
					return { ok: false, error: "Refused save locally (scan_cap_exceeded)" };
				}
				const keyScrub = scrubPrivateTags(rawKey, scrubOptions);
				if (!keyScrub.ok) {
					return { ok: false, error: `Refused save locally (${keyScrub.reason})` };
				}
				const safeKey = redactClaudeMemSecrets(keyScrub.value).trim();
				if (!safeKey) continue;
				if (SENSITIVE_METADATA_KEY_RE.test(rawKey) || SENSITIVE_METADATA_KEY_RE.test(safeKey)) {
					out[safeKey] = "[REDACTED]";
					continue;
				}
				const sanitized = sanitizeMetadataValue(rawVal, state, scrubOptions, depth + 1, active);
				if (!sanitized.ok) return sanitized;
				if (sanitized.value !== undefined) {
					out[safeKey] = sanitized.value;
				}
			}
			return { ok: true, value: out };
		} finally {
			active.delete(value);
		}
	}
	return { ok: false, error: "Refused save locally (non_serializable_metadata)" };
}

function sanitizeSavePayload(input: {
	text: string;
	title?: string;
	metadata?: Record<string, unknown>;
	scrubOptions?: ClaudeMemScrubOptions;
}):
	| { ok: true; text: string; title?: string; metadata?: Record<string, unknown> }
	| { ok: false; error: string } {
	const maxChars = input.scrubOptions?.maxChars ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS;
	const textScrub = scrubPrivateTags(input.text, input.scrubOptions);
	if (!textScrub.ok) {
		return { ok: false, error: `Refused save locally (${textScrub.reason})` };
	}

	let cleanTitle: string | undefined;
	if (input.title !== undefined) {
		const titleScrub = scrubPrivateTags(input.title, input.scrubOptions);
		if (!titleScrub.ok) {
			return { ok: false, error: `Refused save locally (${titleScrub.reason})` };
		}
		const redactedTitle = redactClaudeMemSecrets(titleScrub.value).trim();
		if (redactedTitle.length > 0) cleanTitle = redactedTitle;
	}

	let cleanMetadata: Record<string, unknown> | undefined;
	if (input.metadata !== undefined) {
		const metaState = {
			totalChars: 0,
			maxChars,
			nodes: 0,
			maxNodes: Math.min(maxChars, MAX_METADATA_NODES),
		};
		const sanitizedMeta = sanitizeMetadataValue(
			input.metadata,
			metaState,
			input.scrubOptions,
			0,
			new Set<object>(),
		);
		if (!sanitizedMeta.ok) {
			return sanitizedMeta;
		}
		if (isRecord(sanitizedMeta.value)) {
			cleanMetadata = sanitizedMeta.value;
		}
	}

	const cleanText = redactClaudeMemSecrets(textScrub.value).trim();
	if (!cleanText) {
		return { ok: false, error: "Refused empty payload after redaction" };
	}

	return {
		ok: true,
		text: cleanText,
		...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
		...(cleanMetadata && Object.keys(cleanMetadata).length > 0 ? { metadata: cleanMetadata } : {}),
	};
}

function normalizeObservationRow(
	raw: unknown,
	expectedProject: string,
): ClaudeMemObservation | null {
	if (!isRecord(raw)) return null;
	const rowProject = validateClaudeMemProject(raw.project);
	if (!rowProject || rowProject !== expectedProject) return null;

	const obsType = typeof raw.obs_type === "string" ? raw.obs_type : undefined;
	const rowType = typeof raw.type === "string" ? raw.type : undefined;
	return {
		...(typeof raw.id === "number" || typeof raw.id === "string" ? { id: raw.id } : {}),
		project: rowProject,
		...(typeof raw.title === "string" ? { title: raw.title } : {}),
		...(typeof raw.text === "string" ? { text: raw.text } : {}),
		...(obsType !== undefined ? { obs_type: obsType } : {}),
		...(rowType !== undefined ? { type: rowType } : {}),
		...(typeof raw.created_at === "string" ? { created_at: raw.created_at } : {}),
		...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
	};
}

function isUserPromptHeading(trimmedLine: string): boolean {
	const normalized = trimmedLine
		.replace(/^(?:>\s*)+/, "")
		.replace(/^#{1,6}\s+/, "")
		.replace(/^[*_`]+|[*_`]+$/g, "")
		.trim();
	return /^User\s+Prompt\s*#\d+\b/i.test(normalized);
}

export function extractTimelineObservationIds(text: string): number[] {
	const ids: number[] = [];
	const seen = new Set<number>();
	const pushId = (raw: string | undefined) => {
		if (!raw) return;
		const parsed = Number.parseInt(raw, 10);
		if (Number.isSafeInteger(parsed) && parsed > 0 && !seen.has(parsed)) {
			seen.add(parsed);
			ids.push(parsed);
		}
	};

	let skippingPromptBlock = false;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (isUserPromptHeading(trimmed)) {
			skippingPromptBlock = true;
			continue;
		}
		if (skippingPromptBlock) {
			const isNonPromptHeading = /^#{1,6}\s+/.test(trimmed);
			if (isNonPromptHeading) {
				skippingPromptBlock = false;
			} else {
				continue;
			}
		}

		if (trimmed.startsWith("|")) {
			const cells = trimmed.split("|").map((cell) => cell.trim());
			const firstCell = cells[1] ?? "";
			if (/^[-:]+$/.test(firstCell) || /^(?:id|obs_id)$/i.test(firstCell)) {
				continue;
			}
			const tableMatch = /^#?(\d+)$/.exec(firstCell);
			if (tableMatch) {
				pushId(tableMatch[1]);
				continue;
			}
		}

		const listMatch = /^(?:[-*+]|\d+\.)\s+(?:Observation\s+)?#(\d+)\b/i.exec(trimmed);
		if (listMatch) {
			pushId(listMatch[1]);
			continue;
		}

		const explicitMatch = /\b(?:Observation\s*#|obs_id\s*[:=]\s*)(\d+)\b/i.exec(trimmed);
		if (explicitMatch) {
			pushId(explicitMatch[1]);
		}
	}

	return ids;
}

function exceedsJsonNestingDepth(
	raw: string,
	maxDepth = CLAUDE_MEM_MAX_JSON_DEPTH,
): boolean {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw.charCodeAt(i);
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === 92 /* '\\' */) {
				escaped = true;
			} else if (ch === 34 /* '"' */) {
				inString = false;
			}
			continue;
		}
		if (ch === 34 /* '"' */) {
			inString = true;
			continue;
		}
		if (ch === 91 /* '[' */ || ch === 123 /* '{' */) {
			depth += 1;
			if (depth > maxDepth) {
				return true;
			}
		} else if (ch === 93 /* ']' */ || ch === 125 /* '}' */) {
			if (depth > 0) {
				depth -= 1;
			}
		}
	}
	return false;
}

function sanitizeWorkerUrlForDisplay(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return "[REDACTED]";
		}
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString().replace(/\/$/, "");
	} catch {
		return "[REDACTED]";
	}
}

export class ClaudeMemClient {
	private readonly config!: ClaudeMemClientConfig;

	constructor(config: ClaudeMemClientConfig = {}) {
		Object.defineProperty(this, "config", {
			value: { ...config },
			enumerable: false,
			writable: false,
			configurable: false,
		});
	}

	public toJSON(): Record<string, unknown> {
		return {
			enabled: this.isEnabled(),
			project: this.config.project ?? null,
			workerUrl: sanitizeWorkerUrlForDisplay(
				this.config.workerUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL,
			),
			allowSave: this.config.allowSave === true,
			allowRemote: this.config.allowRemote === true,
			hasToken: typeof this.config.token === "string" && this.config.token.trim().length > 0,
		};
	}

	public [Symbol.for("nodejs.util.inspect.custom")](): Record<string, unknown> {
		return this.toJSON();
	}

	public isEnabled(): boolean {
		return this.config.enabled === true;
	}

	private resolveProject(override?: string): { ok: true; project: string } | { ok: false; error: string } {
		const configured = validateClaudeMemProject(
			this.config.getProject ? this.config.getProject() : this.config.project,
		);
		if (configured) {
			if (override !== undefined) {
				const parsedOverride = validateClaudeMemProject(override);
				if (!parsedOverride || parsedOverride !== configured) {
					return { ok: false, error: "Cross-project override rejected by project lock" };
				}
			}
			return { ok: true, project: configured };
		}
		if (override !== undefined) {
			const parsedOverride = validateClaudeMemProject(override);
			if (parsedOverride) return { ok: true, project: parsedOverride };
		}
		return { ok: false, error: "Claude-Mem project is required and must be non-empty" };
	}

	private resolveToken(): string | undefined {
		const raw = this.config.getToken ? this.config.getToken() : this.config.token;
		if (typeof raw !== "string" || hasControlChars(raw)) return undefined;
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}

	private resolveWorkerUrl(): { ok: true; url: URL } | { ok: false; error: string } {
		const raw = this.config.getWorkerUrl
			? this.config.getWorkerUrl()
			: (this.config.workerUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL);
		return validateClaudeMemWorkerUrl(raw, this.config.allowRemote === true);
	}

	private async requestJson(params: {
		method: "GET" | "POST";
		pathWithQuery: string;
		body?: unknown;
		sendAuth: boolean;
	}): Promise<
		| { ok: true; status: number; data: unknown }
		| { ok: false; error: string; status?: number; offline?: boolean; refused?: boolean }
	> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled", refused: true };
		}
		const urlCheck = this.resolveWorkerUrl();
		if (!urlCheck.ok) {
			return { ok: false, error: urlCheck.error, refused: true };
		}

		const targetUrl = new URL(params.pathWithQuery, urlCheck.url);
		const headers: Record<string, string> = {
			"User-Agent": CLAUDE_MEM_USER_AGENT,
			Accept: "application/json",
		};
		let payloadStr: string | undefined;
		if (params.body !== undefined) {
			payloadStr = JSON.stringify(params.body);
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = String(Buffer.byteLength(payloadStr, "utf8"));
		}

		if (params.sendAuth) {
			const token = this.resolveToken();
			if (token) {
				headers["X-Claude-Mem-Token"] = token;
				headers.Authorization = `Bearer ${token}`;
			}
		}

		const maxBytes = this.config.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
		const timeoutMs = this.config.timeoutMs ?? CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
		const transport = targetUrl.protocol === "https:" ? https : http;

		return await new Promise((resolve) => {
			let settled = false;
			let activeRes: http.IncomingMessage | null = null;
			let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
			const finish = (
				outcome:
					| { ok: true; status: number; data: unknown }
					| { ok: false; error: string; status?: number; offline?: boolean; refused?: boolean },
			) => {
				if (settled) return;
				settled = true;
				if (deadlineTimer !== null) {
					clearTimeout(deadlineTimer);
					deadlineTimer = null;
				}
				resolve(outcome);
			};

			const req = transport.request(
				targetUrl,
				{
					method: params.method,
					headers,
					agent: false,
					timeout: timeoutMs,
				},
				(res) => {
					activeRes = res;
					const status = res.statusCode ?? 0;
					if (status >= 300 && status < 400) {
						finish({
							ok: false,
							error: `HTTP redirect (${status}) refused`,
							status,
							refused: true,
						});
						res.destroy();
						req.destroy();
						return;
					}
					if (status === 401 || status === 403) {
						finish({
							ok: false,
							error: `Worker returned HTTP ${status}`,
							status,
							refused: true,
						});
						res.destroy();
						req.destroy();
						return;
					}

					const contentLengthHeader = res.headers["content-length"];
					const declaredLength =
						typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())
							? Number.parseInt(contentLengthHeader.trim(), 10)
							: null;
					if (declaredLength !== null && declaredLength > maxBytes) {
						finish({
							ok: false,
							error: `Response Content-Length exceeds cap (${maxBytes} bytes)`,
							refused: true,
						});
						res.destroy();
						return;
					}

					const chunks: Buffer[] = [];
					let totalBytes = 0;

					res.on("data", (chunk: Buffer) => {
						totalBytes += chunk.length;
						if (totalBytes > maxBytes) {
							finish({
								ok: false,
								error: `Response body exceeds ${maxBytes} bytes`,
								refused: true,
							});
							res.destroy();
							return;
						}
						chunks.push(chunk);
					});

					res.on("aborted", () => {
						finish({ ok: false, error: "Response stream aborted", offline: true });
					});

					res.on("error", (err) => {
						finish({ ok: false, error: err.message, offline: true });
					});

					res.on("end", () => {
						if (!res.complete) {
							finish({ ok: false, error: "Truncated HTTP response stream", offline: true });
							return;
						}
						if (declaredLength !== null && totalBytes !== declaredLength) {
							finish({
								ok: false,
								error: "Response byte count mismatch against Content-Length",
								refused: true,
							});
							return;
						}
						const rawBody = Buffer.concat(chunks).toString("utf8");
						let parsed: unknown = null;
						if (rawBody.trim().length > 0) {
							if (exceedsJsonNestingDepth(rawBody, CLAUDE_MEM_MAX_JSON_DEPTH)) {
								finish({
									ok: false,
									error: `Response JSON exceeds maximum nesting depth (${CLAUDE_MEM_MAX_JSON_DEPTH})`,
									status,
									refused: true,
								});
								return;
							}
							try {
								parsed = JSON.parse(rawBody);
							} catch {
								finish({ ok: false, error: "Malformed or unsafe JSON response", status });
								return;
							}
						}
						if (status < 200 || status >= 300) {
							finish({ ok: false, error: `Worker returned HTTP ${status}`, status });
							return;
						}
						finish({ ok: true, status, data: parsed });
					});
				},
			);

			req.on("timeout", () => {
				activeRes?.destroy();
				req.destroy();
				finish({ ok: false, error: "Worker request timed out", offline: true });
			});

			deadlineTimer = setTimeout(() => {
				activeRes?.destroy();
				req.destroy();
				finish({ ok: false, error: "Worker request timed out", offline: true });
			}, timeoutMs);
			deadlineTimer.unref?.();

			req.on("error", (err) => {
				finish({ ok: false, error: err.message, offline: true });
			});

			if (payloadStr !== undefined) {
				req.write(payloadStr);
			}
			req.end();
		});
	}

	public async health(): Promise<ClaudeMemResult<{ healthy: boolean; raw: unknown }>> {
		const res = await this.requestJson({
			method: "GET",
			pathWithQuery: "/api/health",
			sendAuth: false,
		});
		if (!res.ok) return res;
		if (!isRecord(res.data)) {
			return {
				ok: false,
				error: "Malformed /api/health response shape",
				refused: true,
			};
		}
		if (isPayloadRefusal(res.data)) {
			return {
				ok: false,
				error: "Worker health returned error payload",
				refused: true,
			};
		}
		return { ok: true, data: { healthy: true, raw: res.data } };
	}

	public async search(params: {
		query: string;
		project?: string;
		obsType?: string;
		limit?: number;
	}): Promise<ClaudeMemResult<{ observations: ClaudeMemObservation[] }>> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled" };
		}
		const projectCheck = this.resolveProject(params.project);
		if (!projectCheck.ok) return projectCheck;
		const trimmed = params.query.trim();
		if (!trimmed) return { ok: true, data: { observations: [] } };

		const searchParams = new URLSearchParams({
			format: "json",
			query: trimmed,
			project: projectCheck.project,
		});
		if (params.obsType) searchParams.set("obs_type", params.obsType);
		if (params.limit !== undefined && params.limit > 0) {
			searchParams.set("limit", String(Math.floor(params.limit)));
		}

		const res = await this.requestJson({
			method: "GET",
			pathWithQuery: `/api/search?${searchParams.toString()}`,
			sendAuth: true,
		});
		if (!res.ok) return res;
		if (isPayloadRefusal(res.data)) {
			return { ok: false, error: "Worker search returned error payload", refused: true };
		}

		const rawList = Array.isArray(res.data)
			? res.data
			: isRecord(res.data) && Array.isArray(res.data.observations)
				? res.data.observations
				: isRecord(res.data) && Array.isArray(res.data.results)
					? res.data.results
					: [];

		const observations = rawList
			.map((row) => normalizeObservationRow(row, projectCheck.project))
			.filter((row): row is ClaudeMemObservation => row !== null);

		return { ok: true, data: { observations } };
	}

	public async semanticContext(params: {
		query: string;
		project?: string;
		limit?: number;
	}): Promise<
		ClaudeMemResult<{
			mode: "semantic" | "search-fallback" | "empty";
			context?: string;
			count?: number;
			observations: ClaudeMemObservation[];
		}>
	> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled" };
		}
		const projectCheck = this.resolveProject(params.project);
		if (!projectCheck.ok) return projectCheck;

		const trimmed = params.query.trim();
		if (!trimmed) {
			return { ok: true, data: { mode: "empty", observations: [] } };
		}

		if ([...trimmed].length < CLAUDE_MEM_SEMANTIC_MIN_QUERY_LEN) {
			const fallback = await this.search({
				query: trimmed,
				project: projectCheck.project,
				limit: params.limit,
			});
			if (!fallback.ok) return fallback;
			return {
				ok: true,
				data: {
					mode: "search-fallback",
					observations: fallback.data.observations,
				},
			};
		}

		const res = await this.requestJson({
			method: "POST",
			pathWithQuery: "/api/context/semantic",
			body: {
				q: trimmed,
				project: projectCheck.project,
				...(params.limit !== undefined && params.limit > 0
					? { limit: Math.floor(params.limit) }
					: {}),
			},
			sendAuth: true,
		});

		if (!res.ok || isPayloadRefusal(res.data)) {
			if (!res.ok && res.refused) {
				return res;
			}
			const fallback = await this.search({
				query: trimmed,
				project: projectCheck.project,
				limit: params.limit,
			});
			if (!fallback.ok) return fallback;
			return {
				ok: true,
				data: {
					mode: "search-fallback",
					observations: fallback.data.observations,
				},
			};
		}

		const record = isRecord(res.data) ? res.data : {};
		if (record.project !== undefined) {
			const recordProject = validateClaudeMemProject(record.project);
			if (!recordProject || recordProject !== projectCheck.project) {
				return {
					ok: false,
					error: "Semantic response failed project isolation check",
					refused: true,
				};
			}
		}
		const rawObs = Array.isArray(record.observations) ? record.observations : [];
		const observations = rawObs
			.map((row) => normalizeObservationRow(row, projectCheck.project))
			.filter((row): row is ClaudeMemObservation => row !== null);

		const droppedAny = rawObs.length > observations.length;
		if (rawObs.length > 0 && observations.length === 0) {
			return {
				ok: false,
				error: "Semantic response contained only cross-project or invalid observations",
				refused: true,
			};
		}

		let context: string | undefined;
		let count: number | undefined;
		if (droppedAny) {
			const rebuilt = observations
				.map((obs) => {
					const label = obs.title ?? obs.text ?? "";
					return obs.id !== undefined ? `#${obs.id} ${label}`.trim() : label;
				})
				.filter((line) => line.length > 0)
				.join("\n");
			context = rebuilt || undefined;
			count = observations.length;
		} else {
			context = typeof record.context === "string" ? record.context : undefined;
			count = typeof record.count === "number" ? record.count : undefined;
		}

		return {
			ok: true,
			data: {
				mode: "semantic",
				...(context !== undefined ? { context } : {}),
				...(count !== undefined ? { count } : {}),
				observations,
			},
		};
	}

	public async timeline(params: {
		anchor?: number;
		query?: string;
		project?: string;
		depthBefore?: number;
		depthAfter?: number;
	}): Promise<ClaudeMemResult<{ ids: number[]; observations: ClaudeMemObservation[]; rawText?: string }>> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled" };
		}
		const projectCheck = this.resolveProject(params.project);
		if (!projectCheck.ok) return projectCheck;

		if (params.anchor !== undefined) {
			if (
				typeof params.anchor !== "number" ||
				!Number.isSafeInteger(params.anchor) ||
				params.anchor <= 0
			) {
				return {
					ok: false,
					error: "Timeline anchor must be a positive integer",
					refused: true,
				};
			}
		}

		const hasAnchor = params.anchor !== undefined;
		const trimmedQuery = params.query?.trim() ?? "";
		const hasQuery = trimmedQuery.length > 0;
		if (hasAnchor === hasQuery) {
			return { ok: false, error: "Timeline requires exactly one of anchor or query" };
		}

		const queryParams = new URLSearchParams({
			project: projectCheck.project,
		});
		if (hasAnchor && params.anchor !== undefined) {
			queryParams.set("anchor", String(params.anchor));
		} else {
			queryParams.set("query", trimmedQuery);
		}
		if (params.depthBefore !== undefined) {
			queryParams.set("depth_before", String(params.depthBefore));
		}
		if (params.depthAfter !== undefined) {
			queryParams.set("depth_after", String(params.depthAfter));
		}

		const res = await this.requestJson({
			method: "GET",
			pathWithQuery: `/api/timeline?${queryParams.toString()}`,
			sendAuth: true,
		});
		if (!res.ok) return res;

		const record = isRecord(res.data) ? res.data : {};
		if (isPayloadRefusal(res.data)) {
			return { ok: false, error: "Worker timeline returned error payload", refused: true };
		}
		if (record.project !== undefined) {
			const recordProject = validateClaudeMemProject(record.project);
			if (!recordProject || recordProject !== projectCheck.project) {
				return {
					ok: false,
					error: "Timeline response failed project isolation check",
					refused: true,
				};
			}
		}

		const rawObs = Array.isArray(record.observations) ? record.observations : [];
		const observations = rawObs
			.map((row) => normalizeObservationRow(row, projectCheck.project))
			.filter((row): row is ClaudeMemObservation => row !== null);

		const excludedIds = new Set<number>();
		let droppedForeignRow = false;
		let droppedUnidentifiedForeignRow = false;
		for (const row of rawObs) {
			if (!isRecord(row)) {
				droppedForeignRow = true;
				droppedUnidentifiedForeignRow = true;
				continue;
			}
			const rowProject = validateClaudeMemProject(row.project);
			if (rowProject === projectCheck.project) continue;
			droppedForeignRow = true;
			const numericId =
				typeof row.id === "number"
					? row.id
					: typeof row.id === "string"
						? Number.parseInt(row.id, 10)
						: Number.NaN;
			if (Number.isSafeInteger(numericId) && numericId > 0) {
				excludedIds.add(numericId);
			} else {
				droppedUnidentifiedForeignRow = true;
			}
		}

		let rawText: string | undefined;
		if (typeof record.text === "string") {
			rawText = record.text;
		} else if (Array.isArray(record.content)) {
			const textPart = record.content.find(
				(part): part is { type?: string; text?: string } =>
					isRecord(part) && typeof part.text === "string",
			);
			rawText = textPart?.text;
		}

		const allCrossProject = rawObs.length > 0 && observations.length === 0;
		const verifiedLocalIds = observations
			.map((obs) => obs.id)
			.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
		const ids = allCrossProject
			? []
			: droppedUnidentifiedForeignRow
				? verifiedLocalIds
				: rawText
					? extractTimelineObservationIds(rawText).filter((id) => !excludedIds.has(id))
					: [];
		const safeRawText =
			!allCrossProject && !droppedForeignRow ? rawText : undefined;
		return {
			ok: true,
			data: {
				ids,
				observations,
				...(safeRawText !== undefined ? { rawText: safeRawText } : {}),
			},
		};
	}

	public async getObservationsBatch(params: {
		ids: readonly (number | string)[];
		project?: string;
	}): Promise<ClaudeMemResult<{ observations: ClaudeMemObservation[] }>> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled" };
		}
		const projectCheck = this.resolveProject(params.project);
		if (!projectCheck.ok) return projectCheck;
		if (params.ids.length === 0) {
			return { ok: true, data: { observations: [] } };
		}

		const res = await this.requestJson({
			method: "POST",
			pathWithQuery: "/api/observations/batch",
			body: {
				ids: [...params.ids],
				project: projectCheck.project,
				countAccess: false,
			},
			sendAuth: true,
		});
		if (!res.ok) return res;
		if (isPayloadRefusal(res.data)) {
			return {
				ok: false,
				error: "Worker batch returned error payload",
				refused: true,
			};
		}

		const rawList = Array.isArray(res.data)
			? res.data
			: isRecord(res.data) && Array.isArray(res.data.observations)
				? res.data.observations
				: [];

		const observations = rawList
			.map((row) => normalizeObservationRow(row, projectCheck.project))
			.filter(
				(row): row is ClaudeMemObservation =>
					row !== null && hasValidObservationId(row),
			);

		return { ok: true, data: { observations } };
	}

	public async saveMemory(params: {
		text: string;
		title?: string;
		project?: string;
		metadata?: Record<string, unknown>;
		scrubOptions?: ClaudeMemScrubOptions;
	}): Promise<ClaudeMemResult<{ saved: boolean; id?: number | string }>> {
		if (!this.isEnabled()) {
			return { ok: false, error: "Claude-Mem integration is disabled" };
		}
		if (this.config.allowSave !== true) {
			return { ok: false, error: "Claude-Mem memory save is disabled (allowSave=false)", refused: true };
		}
		const projectCheck = this.resolveProject(params.project);
		if (!projectCheck.ok) return projectCheck;

		const sanitized = sanitizeSavePayload({
			text: params.text,
			title: params.title,
			metadata: params.metadata,
			scrubOptions: params.scrubOptions,
		});
		if (!sanitized.ok) {
			return { ok: false, error: sanitized.error, refused: true };
		}

		const res = await this.requestJson({
			method: "POST",
			pathWithQuery: "/api/memory/save",
			body: {
				project: projectCheck.project,
				text: sanitized.text,
				...(sanitized.title !== undefined ? { title: sanitized.title } : {}),
				...(sanitized.metadata ? { metadata: sanitized.metadata } : {}),
			},
			sendAuth: true,
		});
		if (!res.ok) return res;

		if (!isRecord(res.data)) {
			return {
				ok: false,
				error: "Worker save response missing confirmation",
				refused: true,
			};
		}

		if (
			res.data.success === false ||
			res.data.saved === false ||
			res.data.ok === false ||
			res.data.isError === true ||
			(typeof res.data.error === "string" && res.data.error.trim().length > 0) ||
			res.data.error === true
		) {
			return {
				ok: false,
				error: "Worker refused memory save",
				refused: true,
			};
		}

		const id =
			typeof res.data.id === "number" || typeof res.data.id === "string"
				? res.data.id
				: undefined;
		const confirmed =
			res.data.saved === true ||
			res.data.success === true ||
			res.data.ok === true ||
			id !== undefined;
		if (!confirmed) {
			return {
				ok: false,
				error: "Worker save response missing explicit confirmation",
				refused: true,
			};
		}

		return { ok: true, data: { saved: true, ...(id !== undefined ? { id } : {}) } };
	}
}
