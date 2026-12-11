import { RUNTIME_ROTATION_PROXY_PROVIDER_ID } from "../runtime-constants.js";

export function tomlStringLiteral(value: string): string {
	return `"${value.replace(/[\u0000-\u001f\u007f\\"]/g, (character) => {
		switch (character) {
			case "\b":
				return "\\b";
			case "\t":
				return "\\t";
			case "\n":
				return "\\n";
			case "\f":
				return "\\f";
			case "\r":
				return "\\r";
			case '"':
				return '\\"';
			case "\\":
				return "\\\\";
			default:
				return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`;
		}
	})}"`;
}

function readTomlTableName(line: string): string | null {
	const match = /^\s*\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/.exec(line);
	return match?.[1]?.trim() ?? null;
}

function removeRuntimeRotationProviderBlock(rawConfig: string): string {
	const lines = rawConfig.split(/\r?\n/);
	const output: string[] = [];
	let skipping = false;
	const providerTable = `model_providers.${RUNTIME_ROTATION_PROXY_PROVIDER_ID}`;
	for (const line of lines) {
		const tableName = readTomlTableName(line);
		if (tableName === providerTable) {
			skipping = true;
			continue;
		}
		if (skipping && tableName) {
			if (tableName === providerTable || tableName.startsWith(`${providerTable}.`)) {
				continue;
			}
			skipping = false;
		}
		if (!skipping) output.push(line);
	}
	return output.join(rawConfig.includes("\r\n") ? "\r\n" : "\n");
}

const REALTIME_SIDEBAND_KEY = "experimental_realtime_ws_base_url";
/** Marks the realtime sideband line a bind writes, so restore removes only ours. */
export const REALTIME_SIDEBAND_MARKER = "# codex-multi-auth realtime sideband";

/**
 * Codex sends the voice sideband socket straight to the OpenAI realtime API
 * with its provider credential, which here is the local proxy token. Point it
 * at the proxy instead, which relays it with the account that created the
 * call (#750).
 */
export function createRealtimeSidebandConfigLine(baseUrl: string): string {
	return `${REALTIME_SIDEBAND_KEY} = ${tomlStringLiteral(baseUrl)} ${REALTIME_SIDEBAND_MARKER}`;
}

function isOwnRealtimeSidebandLine(line: string): boolean {
	return (
		new RegExp(`^\\s*${REALTIME_SIDEBAND_KEY}\\s*=`).test(line) &&
		line.trimEnd().endsWith(REALTIME_SIDEBAND_MARKER)
	);
}

/**
 * Whether the user set the realtime sideband URL in the root table. A marked
 * line an earlier bind wrote is ours, not a user setting, so it never blocks
 * writing the current proxy's URL.
 */
export function configHasTopLevelRealtimeSidebandBaseUrl(rawConfig: string): boolean {
	return (
		extractTopLevelLine(removeRealtimeSidebandBaseUrl(rawConfig), REALTIME_SIDEBAND_KEY) !== null
	);
}

export function removeRealtimeSidebandBaseUrl(rawConfig: string): string {
	const lineEnding = rawConfig.includes("\r\n") ? "\r\n" : "\n";
	const output: string[] = [];
	let inTopLevel = true;
	for (const line of rawConfig.split(/\r?\n/)) {
		if (readTomlTableName(line) !== null) inTopLevel = false;
		if (inTopLevel && isOwnRealtimeSidebandLine(line)) continue;
		output.push(line);
	}
	return output.join(lineEnding);
}

/** Adds the sideband URL unless the user configured their own. */
function rewriteTopLevelRealtimeSidebandBaseUrl(rawConfig: string, baseUrl: string): string {
	const withoutOwn = removeRealtimeSidebandBaseUrl(rawConfig);
	if (configHasTopLevelRealtimeSidebandBaseUrl(withoutOwn)) return withoutOwn;
	const lineEnding = withoutOwn.includes("\r\n") ? "\r\n" : "\n";
	const lines = withoutOwn.length > 0 ? withoutOwn.split(/\r?\n/) : [];
	const firstSectionIdx = lines.findIndex((line) => readTomlTableName(line) !== null);
	const line = createRealtimeSidebandConfigLine(baseUrl);
	if (firstSectionIdx === -1) lines.push(line);
	else lines.splice(firstSectionIdx, 0, line);
	return lines.join(lineEnding);
}

function rewriteTopLevelModelProvider(rawConfig: string): string {
	const lineEnding = rawConfig.includes("\r\n") ? "\r\n" : "\n";
	const lines = rawConfig.length > 0 ? rawConfig.split(/\r?\n/) : [];
	const rewrittenLine = `model_provider = ${tomlStringLiteral(RUNTIME_ROTATION_PROXY_PROVIDER_ID)}`;
	let replaced = false;
	const output: string[] = [];

	for (const line of lines) {
		const isTable = readTomlTableName(line) !== null;
		if (!replaced && isTable) {
			output.push(rewrittenLine);
			replaced = true;
		}
		if (!replaced && /^\s*model_provider\s*=/.test(line)) {
			output.push(rewrittenLine);
			replaced = true;
			continue;
		}
		output.push(line);
	}

	if (!replaced) output.push(rewrittenLine);
	return output.join(lineEnding);
}

function enableTopLevelResponseStorage(rawConfig: string): string {
	const lineEnding = rawConfig.includes("\r\n") ? "\r\n" : "\n";
	const lines = rawConfig.length > 0 ? rawConfig.split(/\r?\n/) : [];
	const output: string[] = [];
	let inTopLevel = true;

	for (const line of lines) {
		if (readTomlTableName(line) !== null) {
			inTopLevel = false;
			output.push(line);
			continue;
		}
		if (
			inTopLevel &&
			/^\s*disable_response_storage\s*=\s*true\s*(?:#.*)?$/i.test(line)
		) {
			output.push("disable_response_storage = false");
			continue;
		}
		output.push(line);
	}

	return output.join(lineEnding);
}

function extractTopLevelLine(rawConfig: string, key: string): string | null {
	const pattern = new RegExp(`^\\s*${key}\\s*=`);
	for (const line of rawConfig.split(/\r?\n/)) {
		if (readTomlTableName(line) !== null) return null;
		if (pattern.test(line)) return line;
	}
	return null;
}

function extractTopLevelModelProviderLine(rawConfig: string): string | null {
	return extractTopLevelLine(rawConfig, "model_provider");
}

const ACTIVE_PROVIDER_LINE =
	/^\s*(?:model_provider|"model_provider"|'model_provider')\s*=\s*(?:"([^"]*)"|'([^']*)')/;

/** The provider Codex starts new threads under; Codex defaults to `openai`. */
export function readActiveModelProvider(rawConfig: string): string {
	for (const line of rawConfig.split(/\r?\n/)) {
		if (readTomlTableName(line) !== null) break;
		const value = line.match(ACTIVE_PROVIDER_LINE);
		if (value) return value[1] ?? value[2] ?? "openai";
	}
	return "openai";
}

export function restoreTopLevelModelProvider(
	currentConfig: string,
	originalConfig: string,
): string {
	const lineEnding = currentConfig.includes("\r\n") ? "\r\n" : "\n";
	const originalLine = extractTopLevelModelProviderLine(originalConfig);
	const lines = currentConfig.length > 0 ? currentConfig.split(/\r?\n/) : [];
	const output: string[] = [];
	let handled = false;

	for (const line of lines) {
		const isRuntimeProviderLine =
			/^\s*model_provider\s*=/.test(line) &&
			line.includes(RUNTIME_ROTATION_PROXY_PROVIDER_ID);
		if (isRuntimeProviderLine && !handled) {
			if (originalLine) output.push(originalLine);
			handled = true;
			continue;
		}
		output.push(line);
	}

	if (!handled && originalLine) {
		// Only splice the original line back when the current config has no
		// top-level model_provider at all (bind stripped it). If a non-proxy
		// top-level model_provider already exists — e.g. a half-orphaned config
		// where the proxy block is present but the provider line already points
		// elsewhere — inserting another line would create a duplicate top-level
		// key and produce invalid TOML. In that case the existing line is
		// already correct, so leave it untouched.
		const hasTopLevelModelProvider = (() => {
			for (const line of output) {
				if (readTomlTableName(line) !== null) return false;
				if (/^\s*model_provider\s*=/.test(line)) return true;
			}
			return false;
		})();
		if (!hasTopLevelModelProvider) {
			// Splice the restored line into the root table — appending at tail
			// would land it inside whatever section appears last in `output`.
			const firstSectionIdx = output.findIndex(
				(line) => readTomlTableName(line) !== null,
			);
			if (firstSectionIdx === -1) {
				output.push(originalLine);
			} else {
				output.splice(firstSectionIdx, 0, originalLine);
			}
		}
	}

	return output.join(lineEnding);
}

export function restoreTopLevelResponseStorage(
	currentConfig: string,
	originalConfig: string,
): string {
	const lineEnding = currentConfig.includes("\r\n") ? "\r\n" : "\n";
	const originalLine = extractTopLevelLine(
		originalConfig,
		"disable_response_storage",
	);
	const lines = currentConfig.length > 0 ? currentConfig.split(/\r?\n/) : [];
	const output: string[] = [];
	let handled = false;
	let inTopLevel = true;

	for (const line of lines) {
		if (readTomlTableName(line) !== null) {
			inTopLevel = false;
			output.push(line);
			continue;
		}
		if (
			!handled &&
			inTopLevel &&
			/^\s*disable_response_storage\s*=/.test(line) &&
			readTomlTableName(line) === null
		) {
			if (originalLine) {
				output.push(originalLine);
			}
			// If no originalLine, drop the line we wrote during bind (removing residue)
			handled = true;
			continue;
		}
		output.push(line);
	}

	if (!handled && originalLine) {
		// Mirror restoreTopLevelModelProvider: when the bind-written line was
		// stripped from currentConfig before unbind, the user's original
		// setting must still come back into the root table. Splice it before
		// the first section header instead of appending at tail (a tail
		// append would land it inside whatever section comes last).
		const firstSectionIdx = output.findIndex(
			(line) => readTomlTableName(line) !== null,
		);
		if (firstSectionIdx === -1) {
			output.push(originalLine);
		} else {
			output.splice(firstSectionIdx, 0, originalLine);
		}
	}

	return output.join(lineEnding);
}

function ensureTomlTrailingNewline(value: string): string {
	return value.replace(/[\r\n]*$/, "\n");
}

function createRuntimeRotationProviderBlock(
	baseUrl: string,
	clientApiKey = "",
): string[] {
	const lines = [
		`[model_providers.${RUNTIME_ROTATION_PROXY_PROVIDER_ID}]`,
		'name = "codex-multi-auth"',
		`base_url = ${tomlStringLiteral(baseUrl)}`,
		"requires_openai_auth = false",
		'http_headers = { "x-openai-actor-authorization" = "codex-multi-auth-local" }',
		'wire_api = "responses"',
	];
	if (clientApiKey.trim().length > 0) {
		lines.splice(
			4,
			0,
			`experimental_bearer_token = ${tomlStringLiteral(clientApiKey)}`,
		);
	}
	return lines;
}

function rewriteTopLevelAssignment(
	rawConfig: string,
	key: string,
	assignment: string,
): string {
	const lineEnding = rawConfig.includes("\r\n") ? "\r\n" : "\n";
	const lines = rawConfig.length > 0 ? rawConfig.split(/\r?\n/) : [];
	const output: string[] = [];
	const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const keyPattern = new RegExp(
		`^\\s*(?:${escapedKey}|"${escapedKey}"|'${escapedKey}')\\s*=`,
	);
	let replaced = false;
	let inTopLevel = true;

	for (const line of lines) {
		if (readTomlTableName(line) !== null) {
			if (inTopLevel && !replaced) {
				output.push(assignment);
				replaced = true;
			}
			inTopLevel = false;
			output.push(line);
			continue;
		}
		if (inTopLevel && keyPattern.test(line)) {
			if (!replaced) {
				output.push(assignment);
				replaced = true;
			}
			continue;
		}
		output.push(line);
	}
	if (!replaced) output.push(assignment);
	return output.join(lineEnding);
}

/**
 * Point Codex's reserved built-in OpenAI provider at the loopback rotation
 * proxy inside a shadow config. Unlike custom providers, `openai` cannot be
 * redefined in a `[model_providers.openai]` table; it uses the dedicated
 * top-level base-url setting and the `OPENAI_API_KEY` environment variable.
 */
export function rewriteConfigTomlForNativeOpenaiProvider(
	rawConfig: string,
	baseUrl: string,
): string {
	const withoutOldProvider = removeRuntimeRotationProviderBlock(rawConfig);
	const withProvider = rewriteTopLevelAssignment(
		withoutOldProvider,
		"model_provider",
		`model_provider = ${tomlStringLiteral("openai")}`,
	);
	const withBaseUrl = rewriteTopLevelAssignment(
		withProvider,
		"openai_base_url",
		`openai_base_url = ${tomlStringLiteral(baseUrl)}`,
	);
	return ensureTomlTrailingNewline(
		rewriteTopLevelRealtimeSidebandBaseUrl(
			enableTopLevelResponseStorage(withBaseUrl),
			baseUrl,
		),
	);
}

export function rewriteConfigTomlForRuntimeRotationProvider(
	rawConfig: string,
	baseUrl: string,
	clientApiKey = "",
): string {
	const lineEnding = rawConfig.includes("\r\n") ? "\r\n" : "\n";
	const withoutOldProvider = removeRuntimeRotationProviderBlock(rawConfig).replace(
		/[\r\n]*$/,
		"",
	);
	const withModelProvider = rewriteTopLevelModelProvider(withoutOldProvider).replace(
		/[\r\n]*$/,
		"",
	);
	const withResponseStorage = rewriteTopLevelRealtimeSidebandBaseUrl(
		enableTopLevelResponseStorage(withModelProvider),
		baseUrl,
	).replace(/[\r\n]*$/, "");
	const providerBlock = createRuntimeRotationProviderBlock(
		baseUrl,
		clientApiKey,
	).join(lineEnding);
	return `${withResponseStorage}${lineEnding}${lineEnding}${providerBlock}${lineEnding}`;
}

export function restoreConfigTomlFromRuntimeRotationProvider(
	currentConfig: string,
	originalConfig: string,
): string {
	const withoutProvider = removeRealtimeSidebandBaseUrl(
		removeRuntimeRotationProviderBlock(currentConfig),
	);
	const withResponseStorage = restoreTopLevelResponseStorage(
		withoutProvider,
		originalConfig,
	);
	return ensureTomlTrailingNewline(
		restoreTopLevelModelProvider(withResponseStorage, originalConfig).replace(
			/[\r\n]*$/,
			"",
		),
	);
}

/**
 * Detects whether a config.toml is currently bound to the runtime rotation
 * proxy — either the top-level `model_provider` points at the proxy id, or the
 * proxy `[model_providers.<id>]` block is present. Used to recover an orphaned
 * bind whose app-bind state/backup files were lost: in that situation the
 * state-file-based status check reports "not configured" even though the config
 * is still bound, so unbind/status must consult the config itself.
 */
export function configHasRuntimeRotationProvider(rawConfig: string): boolean {
	if (rawConfig.length === 0) return false;
	const providerTable = `model_providers.${RUNTIME_ROTATION_PROXY_PROVIDER_ID}`;
	let inTopLevel = true;
	for (const line of rawConfig.split(/\r?\n/)) {
		const tableName = readTomlTableName(line);
		if (tableName !== null) {
			if (tableName === providerTable) return true;
			inTopLevel = false;
			continue;
		}
		if (
			inTopLevel &&
			/^\s*model_provider\s*=/.test(line) &&
			line.includes(RUNTIME_ROTATION_PROXY_PROVIDER_ID)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Restores a bound config when no backup of the user's original config exists
 * (the orphaned-bind recovery path). Strips the proxy provider block and any
 * bind-written top-level lines, and — because there is no original
 * `model_provider` line to bring back — falls back to `defaultProvider`
 * (Codex's native `"openai"`) so the config is left on a working provider
 * rather than the dangling proxy id.
 */
export function restoreConfigTomlFromRuntimeRotationProviderWithoutBackup(
	currentConfig: string,
	defaultProvider = "openai",
): string {
	const lineEnding = currentConfig.includes("\r\n") ? "\r\n" : "\n";
	// Synthesize a minimal "original" config carrying only the default
	// top-level model_provider, so the shared restore path rewrites the proxy
	// line back to a usable provider instead of leaving it dangling.
	const syntheticOriginal = `model_provider = ${tomlStringLiteral(defaultProvider)}${lineEnding}`;
	const restored = restoreConfigTomlFromRuntimeRotationProvider(
		currentConfig,
		syntheticOriginal,
	);
	// Normalize line endings to match the input config. The shared restore path
	// derives its EOL from intermediate state, which can collapse to "\n" when
	// the bound config was almost entirely proxy content; pin it back to the
	// original style so a CRLF (Windows-authored) config stays CRLF.
	if (lineEnding === "\r\n") {
		return restored.replace(/\r?\n/g, "\r\n");
	}
	return restored.replace(/\r\n/g, "\n");
}

