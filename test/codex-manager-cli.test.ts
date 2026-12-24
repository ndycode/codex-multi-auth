vi.mock("../lib/runtime/account-reset-credits.js", async original => ({...await original<typeof import("../lib/runtime/account-reset-credits.js")>(),refreshAndPrintResetCredits:vi.fn(async()=>{})}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexUnavailableError } from "../lib/errors.js";
import {
	DEFAULT_MODEL,
	DEFAULT_PROBE_MODEL,
} from "../lib/request/helpers/model-map.js";
import {
	createAppBindMocks,
	createCodexCliStateMocks,
	createCodexCliWriterMocks,
	createQuotaCacheMocks,
	createQuotaProbeMocks,
	createRefreshQueueMocks,
	createRuntimeObservabilityMocks,
	createStorageMocks,
	createUiPromptMocks,
	silenceConsole,
} from "./helpers/cli-test-fixtures.js";
// quota-probe is mocked below; reference the note as a literal to avoid a
// top-level import racing the hoisted vi.mock factory.
const CODEX_UNAVAILABLE_PROBE_NOTE_LITERAL = "Codex not available for this account";

// Shared mock groups (test/helpers/cli-test-fixtures.ts); the vi.mock
// factories below resolve the helper lazily so hoisting stays safe.
const storageMocks = createStorageMocks();
const refreshQueueMocks = createRefreshQueueMocks();
const quotaProbeMocks = createQuotaProbeMocks();
const quotaCacheMocks = createQuotaCacheMocks();
const runtimeObservabilityMocks = createRuntimeObservabilityMocks();
const appBindMocks = createAppBindMocks();
const codexCliStateMocks = createCodexCliStateMocks();
const codexCliWriterMocks = createCodexCliWriterMocks();
const uiMocks = createUiPromptMocks();

const promptAddAnotherAccountMock = vi.fn();
const promptLoginModeMock = vi.fn();
const loadDashboardDisplaySettingsMock = vi.fn();
const saveDashboardDisplaySettingsMock = vi.fn();
const loadPluginConfigMock = vi.fn();
const savePluginConfigMock = vi.fn();
const getPluginConfigExplainReportMock = vi.fn();
const planOcChatgptSyncMock = vi.fn();
const applyOcChatgptSyncMock = vi.fn();
const runNamedBackupExportMock = vi.fn();
const promptQuestionMock = vi.fn();
const detectOcChatgptMultiAuthTargetMock = vi.fn();
const loggerDebugMock = vi.fn();
const loggerInfoMock = vi.fn();
const loggerWarnMock = vi.fn();
const loggerErrorMock = vi.fn();
let lastAccountStorageSnapshot: unknown = null;
let lastFlaggedStorageSnapshot: unknown = null;
let accountStorageState: unknown = null;
let flaggedStorageState: unknown = null;

vi.mock("../lib/logger.js", () => ({
	createLogger: vi.fn(() => ({
		debug: loggerDebugMock,
		info: loggerInfoMock,
		warn: loggerWarnMock,
		error: loggerErrorMock,
	})),
	logWarn: vi.fn(),
	maskEmail: vi.fn((email: string) => {
		const at = email.indexOf("@");
		if (at < 0) return "***@***";
		const local = email.slice(0, at);
		const domain = email.slice(at + 1);
		const tld = domain.split(".").pop() ?? "";
		return `${local.slice(0, Math.min(2, local.length))}***@***.${tld}`;
	}),
	maskString: vi.fn((value: string) => value),
	maskToken: vi.fn((token: string) =>
		token.length <= 12 ? "***MASKED***" : `${token.slice(0, 6)}...${token.slice(-4)}`,
	),
	// Mirror the real logger's redaction contract (lib/logger.ts) rather than a
	// pass-through, so this suite actually enforces that sensitive keys are masked
	// in the debug bundle instead of silently accepting cleartext (test-redaction).
	sanitizeValue: vi.fn(function sv(value: unknown): unknown {
		const SENSITIVE =
			/^(access|accesstoken|refresh|refreshtoken|token|authorization|apikey|secret|password|credential|idtoken|accountid)$/;
		const maskTok = (t: string) =>
			t.length <= 12 ? "***MASKED***" : `${t.slice(0, 6)}...${t.slice(-4)}`;
		if (typeof value === "string") return value;
		if (Array.isArray(value)) return value.map((v) => sv(v));
		if (value !== null && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value)) {
				const norm = k.toLowerCase().replace(/[-_]/g, "");
				if (SENSITIVE.test(norm)) {
					out[k] = typeof v === "string" ? maskTok(v) : "***MASKED***";
				} else {
					out[k] = sv(v);
				}
			}
			return out;
		}
		return value;
	}),
}));

vi.mock("../lib/auth/auth.js", () => ({
	CLIENT_ID: "app_EMoamEEZ73f0CkXaXp7hrann",
	createAuthorizationFlow: vi.fn(),
	exchangeAuthorizationCode: vi.fn(),
	parseAuthorizationInput: vi.fn((input: string) => {
		const codeMatch = input.match(/code=([^&]+)/);
		const stateMatch = input.match(/state=([^&#]+)/);
		return {
			code: codeMatch?.[1],
			state: stateMatch?.[1],
		};
	}),
	redactOAuthUrlForLog: vi.fn((url: string) => {
		try {
			const parsed = new URL(url);
			for (const key of ["state", "code", "code_challenge", "code_verifier"]) {
				if (parsed.searchParams.has(key)) {
					parsed.searchParams.set(key, "<redacted>");
				}
			}
			return parsed.toString();
		} catch {
			return url;
		}
	}),
	sanitizeOAuthResponseBodyForLog: vi.fn((body: string) => body),
	// syncSelectionToCodex resolves the auth.json id through token-utils,
	// which decodes the access token; these fixtures carry no JWT claims.
	decodeJWT: vi.fn(() => null),
	REDIRECT_URI: "http://localhost:1455/auth/callback",
	AUTH_REDIRECT: {
		host: "localhost",
		port: 1455,
		path: "/auth/callback",
		origin: "http://localhost:1455",
		url: "http://localhost:1455/auth/callback",
	},
}));

vi.mock("../lib/auth/browser.js", () => ({
	isBrowserLaunchSuppressed: vi.fn(() => false),
	openBrowserUrl: vi.fn(),
	copyTextToClipboard: vi.fn(() => true),
}));

vi.mock("../lib/auth/server.js", () => ({
	startLocalOAuthServer: vi.fn(),
}));

vi.mock("../lib/runtime/runtime-observability.js", async () =>
	(
		await import("./helpers/cli-test-fixtures.js")
	).runtimeObservabilityModuleMock(runtimeObservabilityMocks),
);

vi.mock("../lib/runtime/app-bind.js", async (importOriginal) => ({
	...(await import("./helpers/cli-test-fixtures.js")).appBindModuleMock(appBindMocks),
	formatWebsocketDisconnect: (await importOriginal<typeof import("../lib/runtime/app-bind.js")>()).formatWebsocketDisconnect,
}));

vi.mock("../lib/cli.js", () => ({
	promptAddAnotherAccount: promptAddAnotherAccountMock,
	promptLoginMode: promptLoginModeMock,
}));

vi.mock("../lib/prompts/codex.js", () => ({
	MODEL_FAMILIES: ["codex"] as const,
}));

vi.mock("../lib/accounts.js", () => ({
	AccountManager: class MockAccountManager {
		private readonly accounts: Array<Record<string, unknown>>;

		constructor(
			_unusedStoragePath: unknown,
			storage: { accounts: Array<Record<string, unknown>> },
		) {
			this.accounts = storage.accounts.map((account, index) => ({
				...account,
				index,
				rateLimitResetTimes: account.rateLimitResetTimes ?? {},
				addedAt: account.addedAt ?? Date.now(),
				lastUsed: account.lastUsed ?? Date.now(),
			}));
		}

		getAccountsSnapshot() {
			return this.accounts;
		}

		getManagedAccountRuntimeSkipReason(account: { enabled?: boolean }) {
			return account.enabled === false ? "disabled" : null;
		}
	},
	extractAccountEmail: vi.fn(() => undefined),
	extractAccountId: vi.fn(() => "acc_test"),
	formatAccountLabel: vi.fn((account: { email?: string }, index: number) =>
		account.email
			? `Account ${index + 1} (${account.email})`
			: `Account ${index + 1}`,
	),
	formatCooldown: vi.fn(() => null),
	formatWaitTime: vi.fn(
		(ms: number) => `${Math.max(1, Math.round(ms / 1000))}s`,
	),
	getAccountIdCandidates: vi.fn(() => []),
	resolveRequestAccountId: vi.fn(
		(
			storedAccountId: string | undefined,
			currentAccountIdSource: string | undefined,
			tokenId: string | undefined,
		) => {
			if (!storedAccountId) return tokenId;
			if (
				currentAccountIdSource === "org" ||
				currentAccountIdSource === "manual"
			) {
				return storedAccountId;
			}
			return tokenId ?? storedAccountId;
		},
	),
	sanitizeEmail: vi.fn((email: string | undefined) =>
		typeof email === "string" ? email.toLowerCase() : undefined,
	),
	selectBestAccountCandidate: vi.fn(() => null),
	shouldUpdateAccountIdFromToken: vi.fn(
		(
			currentAccountIdSource: string | undefined,
			currentAccountId: string | undefined,
		) => {
			if (!currentAccountId) return true;
			if (!currentAccountIdSource) return true;
			return (
				currentAccountIdSource === "token" ||
				currentAccountIdSource === "id_token"
			);
		},
	),
}));

vi.mock("../lib/storage.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).storageModuleMock({
		...storageMocks,
		loadAccounts: async (...args: unknown[]) => {
			const value = await storageMocks.loadAccounts(...args);
			if (value != null) {
				updateLastAccountStorageSnapshot(value);
			}
			return value;
		},
		loadFlaggedAccounts: async (...args: unknown[]) => {
			const value = await storageMocks.loadFlaggedAccounts(...args);
			if (value != null) {
				updateLastFlaggedStorageSnapshot(value);
			}
			return value;
		},
	}),
);

vi.mock("../lib/refresh-queue.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).refreshQueueModuleMock(
		refreshQueueMocks,
	),
);

vi.mock("../lib/codex-cli/writer.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).codexCliWriterModuleMock(
		codexCliWriterMocks,
	),
);

vi.mock("../lib/codex-cli/state.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).codexCliStateModuleMock(
		codexCliStateMocks,
	),
);

vi.mock(import("../lib/auth/account-access.js"), async (importOriginal) => ({
	...await importOriginal(),
	fetchAuthorizedAccounts: async () => null,
}));

vi.mock("../lib/quota-probe.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).quotaProbeModuleMock(
		quotaProbeMocks,
	),
);

vi.mock("../lib/dashboard-settings.js", () => ({
	DEFAULT_DASHBOARD_DISPLAY_SETTINGS: {
		showPerAccountRows: true,
		showQuotaDetails: true,
		showForecastReasons: true,
		showRecommendations: true,
		showLiveProbeNotes: true,
		menuAutoFetchLimits: true,
		menuSortEnabled: true,
		menuSortMode: "ready-first",
		menuSortPinCurrent: true,
		menuSortQuickSwitchVisibleRow: true,
	},
	getDashboardSettingsPath: vi.fn(() => "/mock/dashboard-settings.json"),
	loadDashboardDisplaySettings: loadDashboardDisplaySettingsMock,
	saveDashboardDisplaySettings: saveDashboardDisplaySettingsMock,
}));

vi.mock("../lib/config.js", async () => {
	const actual = await vi.importActual("../lib/config.js");
	return {
		...(actual as Record<string, unknown>),
		loadPluginConfig: loadPluginConfigMock,
		savePluginConfig: savePluginConfigMock,
		getPluginConfigExplainReport: getPluginConfigExplainReportMock,
	};
});

vi.mock("../lib/quota-cache.js", async (importOriginal) =>
	(await import("./helpers/cli-test-fixtures.js")).quotaCacheModuleMock(
		quotaCacheMocks,
		await importOriginal<typeof import("../lib/quota-cache.js")>(),
	),
);

vi.mock("../lib/ui/select.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).uiSelectModuleMock(uiMocks),
);

vi.mock("../lib/ui/confirm.js", async () =>
	(await import("./helpers/cli-test-fixtures.js")).uiConfirmModuleMock(uiMocks),
);

vi.mock("../lib/oc-chatgpt-orchestrator.js", () => ({
	planOcChatgptSync: planOcChatgptSyncMock,
	applyOcChatgptSync: applyOcChatgptSyncMock,
	runNamedBackupExport: runNamedBackupExportMock,
}));

vi.mock("../lib/oc-chatgpt-target-detection.js", () => ({
	detectOcChatgptMultiAuthTarget: detectOcChatgptMultiAuthTargetMock,
}));

vi.mock("node:readline/promises", () => ({
	createInterface: vi.fn(() => ({
		question: promptQuestionMock,
		close: vi.fn(),
	})),
}));

const stdinIsTTYDescriptor = Object.getOwnPropertyDescriptor(
	process.stdin,
	"isTTY",
);
const stdinReadableEndedDescriptor = Object.getOwnPropertyDescriptor(
	process.stdin,
	"readableEnded",
);
const stdinDestroyedDescriptor = Object.getOwnPropertyDescriptor(
	process.stdin,
	"destroyed",
);
const stdoutIsTTYDescriptor = Object.getOwnPropertyDescriptor(
	process.stdout,
	"isTTY",
);

function setInteractiveTTY(enabled: boolean): void {
	Object.defineProperty(process.stdin, "isTTY", {
		value: enabled,
		configurable: true,
	});
	Object.defineProperty(process.stdout, "isTTY", {
		value: enabled,
		configurable: true,
	});
}

function restoreTTYDescriptors(): void {
	if (stdinIsTTYDescriptor) {
		Object.defineProperty(process.stdin, "isTTY", stdinIsTTYDescriptor);
	} else {
		delete (process.stdin as unknown as { isTTY?: boolean }).isTTY;
	}
	if (stdinReadableEndedDescriptor) {
		Object.defineProperty(
			process.stdin,
			"readableEnded",
			stdinReadableEndedDescriptor,
		);
	} else {
		delete (process.stdin as unknown as { readableEnded?: boolean })
			.readableEnded;
	}
	if (stdinDestroyedDescriptor) {
		Object.defineProperty(process.stdin, "destroyed", stdinDestroyedDescriptor);
	} else {
		delete (process.stdin as unknown as { destroyed?: boolean }).destroyed;
	}
	if (stdoutIsTTYDescriptor) {
		Object.defineProperty(process.stdout, "isTTY", stdoutIsTTYDescriptor);
	} else {
		delete (process.stdout as unknown as { isTTY?: boolean }).isTTY;
	}
}

function setOpenStdinState(): void {
	Object.defineProperty(process.stdin, "readableEnded", {
		value: false,
		configurable: true,
	});
	Object.defineProperty(process.stdin, "destroyed", {
		value: false,
		configurable: true,
	});
}

function createDeferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

type ReadyFirstMenuSettings = {
	showPerAccountRows: boolean;
	showQuotaDetails: boolean;
	showForecastReasons: boolean;
	showRecommendations: boolean;
	showLiveProbeNotes: boolean;
	menuAutoFetchLimits: boolean;
	menuSortEnabled: boolean;
	menuSortMode: "ready-first";
	menuSortPinCurrent: boolean;
	menuSortQuickSwitchVisibleRow: boolean;
	menuQuotaTtlMs?: number;
	menuShowFetchStatus?: boolean;
};

function createReadyFirstMenuSettings(
	overrides: Partial<ReadyFirstMenuSettings> = {},
): ReadyFirstMenuSettings {
	return {
		showPerAccountRows: true,
		showQuotaDetails: true,
		showForecastReasons: true,
		showRecommendations: true,
		showLiveProbeNotes: true,
		menuAutoFetchLimits: false,
		menuSortEnabled: true,
		menuSortMode: "ready-first",
		menuSortPinCurrent: false,
		menuSortQuickSwitchVisibleRow: true,
		...overrides,
	};
}

function cloneValue<T>(value: T): T {
	return structuredClone(value);
}

function updateLastAccountStorageSnapshot(snapshot: unknown): void {
	if (snapshot == null) {
		return;
	}
	const cloned = cloneValue(snapshot);
	lastAccountStorageSnapshot = cloned;
	accountStorageState = cloneValue(cloned);
}

function updateLastFlaggedStorageSnapshot(snapshot: unknown): void {
	if (snapshot == null) {
		return;
	}
	const cloned = cloneValue(snapshot);
	lastFlaggedStorageSnapshot = cloned;
	flaggedStorageState = cloneValue(cloned);
}

function getLastLoadedAccountSnapshot(): unknown {
	return lastAccountStorageSnapshot == null
		? null
		: cloneValue(lastAccountStorageSnapshot);
}

function getLastLoadedFlaggedSnapshot(): unknown {
	return lastFlaggedStorageSnapshot == null
		? {
				version: 1,
				accounts: [],
			}
		: cloneValue(lastFlaggedStorageSnapshot);
}

async function getCurrentAccountSnapshot(): Promise<unknown> {
	const current = await storageMocks.loadAccounts();
	if (current != null) {
		updateLastAccountStorageSnapshot(current);
		return current;
	}
	return accountStorageState == null
		? getLastLoadedAccountSnapshot()
		: cloneValue(accountStorageState);
}

async function getCurrentFlaggedSnapshot(): Promise<unknown> {
	const current = await storageMocks.loadFlaggedAccounts();
	if (current != null) {
		updateLastFlaggedStorageSnapshot(current);
		return current;
	}
	return flaggedStorageState == null
		? getLastLoadedFlaggedSnapshot()
		: cloneValue(flaggedStorageState);
}

function makeErrnoError(message: string, code: string): NodeJS.ErrnoException {
	const error = new Error(message) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

type SettingsTestAccount = {
	email: string;
	accountId: string;
	refreshToken: string;
	accessToken: string;
	expiresAt: number;
	addedAt: number;
	lastUsed: number;
	enabled: boolean;
};

type SettingsTestStorage = {
	version: 3;
	activeIndex: number;
	activeIndexByFamily: { codex: number };
	accounts: SettingsTestAccount[];
};

type SettingsSelectOptions = {
	onInput?: (raw: string, state?: SettingsSelectInputState) => unknown;
};

type SettingsSelectInputState = {
	cursor: number;
	items: unknown[];
	requestRerender: () => void;
};

type SettingsSelectSequenceStep =
	| Record<string, unknown>
	| ((options?: SettingsSelectOptions) => unknown);

type SettingsHubMenuItem = {
	value: { type: string };
	separator?: boolean;
	disabled?: boolean;
	kind?: string;
};

const SETTINGS_HUB_MENU_ORDER = [
	"account-list",
	"summary-fields",
	"behavior",
	"theme",
	"experimental",
	"backend",
] as const;

const BASELINE_SETTINGS_HUB_PANELS = [
	"account-list",
	"summary-fields",
	"behavior",
	"theme",
	"backend",
] as const;

const SETTINGS_CANCEL_MODES = [
	"windows-ebusy",
	"concurrent-save-ordering",
	"token-refresh-race",
] as const;

const SETTINGS_CANCEL_MATRIX = SETTINGS_CANCEL_MODES.flatMap((mode) =>
	BASELINE_SETTINGS_HUB_PANELS.map((panel) => ({ panel, mode }) as const),
);

type SettingsPanel = (typeof BASELINE_SETTINGS_HUB_PANELS)[number];

function createSettingsStorage(
	now: number,
	overrides: Partial<SettingsTestAccount> = {},
): SettingsTestStorage {
	return {
		version: 3,
		activeIndex: 0,
		activeIndexByFamily: { codex: 0 },
		accounts: [
			{
				email: "settings@example.com",
				accountId: "acc_settings",
				refreshToken: "refresh-settings",
				accessToken: "access-settings",
				expiresAt: now + 3_600_000,
				addedAt: now - 1_000,
				lastUsed: now - 1_000,
				enabled: true,
				...overrides,
			},
		],
	};
}

function setupInteractiveSettingsLogin(storage: SettingsTestStorage): void {
	setInteractiveTTY(true);
	storageMocks.loadAccounts.mockImplementation(async () => structuredClone(storage));
	promptLoginModeMock
		.mockResolvedValueOnce({ mode: "settings" })
		.mockResolvedValueOnce({ mode: "cancel" });
}

function queueSettingsSelectSequence(
	steps: readonly SettingsSelectSequenceStep[],
): { remaining: () => number } {
	const queue = [...steps];
	uiMocks.select.mockImplementation(async (_items, options) => {
		const next = queue.shift();
		if (!next) return { type: "back" };
		if (typeof next === "function") {
			return next(options as SettingsSelectOptions | undefined);
		}
		return structuredClone(next);
	});
	return { remaining: () => queue.length };
}

function triggerSettingsHotkey(
	raw: string,
	fallback: Record<string, unknown> = { type: "cancel" },
	inputState: Partial<SettingsSelectInputState> = {},
): SettingsSelectSequenceStep {
	return (options) =>
		options?.onInput?.(raw, {
			cursor: inputState.cursor ?? 0,
			items: inputState.items ?? [],
			requestRerender: inputState.requestRerender ?? (() => undefined),
		}) ?? fallback;
}

function requireSettingsHotkey(
	raw: string,
	expected: Record<string, unknown>,
	inputState: Partial<SettingsSelectInputState> = {},
): SettingsSelectSequenceStep {
	return (options) => {
		expect(options?.onInput).toBeTypeOf("function");
		const result =
			options?.onInput?.(raw, {
				cursor: inputState.cursor ?? 0,
				items: inputState.items ?? [],
				requestRerender: inputState.requestRerender ?? (() => undefined),
			}) ?? null;
		expect(result).toEqual(expected);
		return result;
	};
}

function createSettingsCancelSequence(
	panel: SettingsPanel,
): readonly SettingsSelectSequenceStep[] {
	if (panel === "account-list") {
		return [
			{ type: panel },
			{ type: "toggle", key: "menuShowStatusBadge" },
			triggerSettingsHotkey("q"),
			{ type: "back" },
		];
	}
	if (panel === "summary-fields") {
		return [
			{ type: panel },
			{ type: "toggle", key: "status" },
			triggerSettingsHotkey("q"),
			{ type: "back" },
		];
	}
	if (panel === "behavior") {
		return [
			{ type: panel },
			{ type: "toggle-pause" },
			triggerSettingsHotkey("q"),
			{ type: "back" },
		];
	}
	if (panel === "theme") {
		return [
			{ type: panel },
			{ type: "set-palette", palette: "blue" },
			triggerSettingsHotkey("q"),
			{ type: "back" },
		];
	}
	return [
		{ type: panel },
		{ type: "open-category", key: "rotation-quota" },
		{ type: "toggle", key: "preemptiveQuotaEnabled" },
		{ type: "back" },
		triggerSettingsHotkey("q"),
		{ type: "back" },
	];
}

function readSettingsHubPanelContract(): string[] {
	const items = (uiMocks.select.mock.calls[0]?.[0] ?? []) as SettingsHubMenuItem[];
	return items
		.filter(
			(item) => !item.separator && !item.disabled && item.kind !== "heading",
		)
		.map((item) => item.value.type)
		.filter((type) => type !== "back");
}

describe("codex manager cli commands", () => {
	beforeEach(async () => {
		vi.resetModules();
		vi.clearAllMocks();
		const { resetActiveAccountSyncMetaForTests } = await import(
			"../lib/codex-manager/active-account-sync.js"
		);
		resetActiveAccountSyncMetaForTests();
		storageMocks.loadAccounts.mockReset();
		storageMocks.loadFlaggedAccounts.mockReset();
		storageMocks.saveAccounts.mockReset();
		storageMocks.saveFlaggedAccounts.mockReset();
		storageMocks.getNamedBackups.mockReset();
		storageMocks.restoreAccountsFromBackup.mockReset();
		storageMocks.withAccountAndFlaggedStorageTransaction.mockReset();
		storageMocks.withAccountStorageTransaction.mockReset();
		storageMocks.withFlaggedStorageTransaction.mockReset();
		storageMocks.inspectStorageHealth.mockReset();
		refreshQueueMocks.queuedRefresh.mockReset();
		codexCliWriterMocks.setCodexCliActiveSelection.mockReset();
		codexCliStateMocks.loadCodexCliState.mockReset();
		promptAddAnotherAccountMock.mockReset();
		promptLoginModeMock.mockReset();
		promptQuestionMock.mockReset();
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockReset();
		loadDashboardDisplaySettingsMock.mockReset();
		saveDashboardDisplaySettingsMock.mockReset();
		quotaCacheMocks.loadQuotaCache.mockReset();
		quotaCacheMocks.saveQuotaCache.mockReset();
		loadPluginConfigMock.mockReset();
		savePluginConfigMock.mockReset();
		uiMocks.select.mockReset();
		runtimeObservabilityMocks.loadPersistedRuntimeObservabilitySnapshot.mockReset();
		appBindMocks.bindCodexAppRuntimeRotation.mockReset();
		appBindMocks.getAppBindStatus.mockReset();
		appBindMocks.unbindCodexAppRuntimeRotation.mockReset();
		uiMocks.confirm.mockReset();
		planOcChatgptSyncMock.mockReset();
		applyOcChatgptSyncMock.mockReset();
		runNamedBackupExportMock.mockReset();
		storageMocks.exportNamedBackup.mockReset();
		detectOcChatgptMultiAuthTargetMock.mockReset();
		storageMocks.normalizeAccountStorage.mockReset();
		uiMocks.confirm.mockResolvedValue(true);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValue({
			status: 200,
			model: DEFAULT_MODEL,
			primary: {},
			secondary: {},
		});
		// Fresh object per call, like the real loadQuotaCache (a fresh disk read
		// each time): refreshQuotaCacheForMenu rebases onto and mutates the
		// loaded cache before saving, and a shared singleton would leak that
		// mutation into every later load in the same test.
		quotaCacheMocks.loadQuotaCache.mockImplementation(async () => ({
			byAccountId: {},
			byEmail: {},
		}));
		storageMocks.loadFlaggedAccounts.mockResolvedValue({
			version: 1,
			accounts: [],
		});
		lastAccountStorageSnapshot = null;
		accountStorageState = null;
		lastFlaggedStorageSnapshot = {
			version: 1,
			accounts: [],
		};
		flaggedStorageState = {
			version: 1,
			accounts: [],
		};
		codexCliStateMocks.loadCodexCliState.mockResolvedValue(null);
		storageMocks.withAccountStorageTransaction.mockImplementation(async (handler) => {
			const current = await getCurrentAccountSnapshot();
			return handler(
				current == null
					? {
							version: 3,
							accounts: [],
							activeIndex: 0,
							activeIndexByFamily: {},
						}
					: structuredClone(current),
				async (storage: unknown) => {
					await storageMocks.saveAccounts(storage);
					updateLastAccountStorageSnapshot(storage);
				},
			);
		});
		storageMocks.withAccountAndFlaggedStorageTransaction.mockImplementation(
			async (handler) => {
				const current = await getCurrentAccountSnapshot();
				const flaggedCurrent = await getCurrentFlaggedSnapshot();
				let snapshot =
					current == null
						? {
								version: 3,
								accounts: [],
								activeIndex: 0,
								activeIndexByFamily: {},
							}
						: structuredClone(current);
				let flaggedSnapshot =
					flaggedCurrent == null
						? {
								version: 1,
								accounts: [],
							}
						: structuredClone(flaggedCurrent);
				return handler(
					structuredClone(snapshot),
					async (storage: unknown, flaggedStorage: unknown) => {
						const previousSnapshot = structuredClone(snapshot);
						const previousFlaggedSnapshot = structuredClone(flaggedSnapshot);
						accountStorageState = structuredClone(storage);
						await storageMocks.saveAccounts(storage);
						try {
							flaggedStorageState = structuredClone(flaggedStorage);
							await storageMocks.saveFlaggedAccounts(flaggedStorage);
							snapshot = structuredClone(storage);
							flaggedSnapshot = structuredClone(flaggedStorage);
							updateLastAccountStorageSnapshot(snapshot);
							updateLastFlaggedStorageSnapshot(flaggedSnapshot);
						} catch (error) {
							accountStorageState = structuredClone(previousSnapshot);
							flaggedStorageState = structuredClone(previousFlaggedSnapshot);
							await storageMocks.saveAccounts(previousSnapshot);
							updateLastAccountStorageSnapshot(previousSnapshot);
							updateLastFlaggedStorageSnapshot(previousFlaggedSnapshot);
							throw error;
						}
					},
					structuredClone(flaggedSnapshot),
				);
			},
		);
		storageMocks.withFlaggedStorageTransaction.mockImplementation(async (handler) => {
			const current = await getCurrentFlaggedSnapshot();
			const snapshot =
				current == null
					? {
							version: 1,
							accounts: [],
						}
					: structuredClone(current);
			return handler(structuredClone(snapshot), async (storage: unknown) => {
				const previousSnapshot = structuredClone(snapshot);
				flaggedStorageState = structuredClone(storage);
				try {
					await storageMocks.saveFlaggedAccounts(storage);
					updateLastFlaggedStorageSnapshot(storage);
				} catch (error) {
					flaggedStorageState = structuredClone(previousSnapshot);
					updateLastFlaggedStorageSnapshot(previousSnapshot);
					throw error;
				}
			});
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		loadPluginConfigMock.mockReturnValue({});
		savePluginConfigMock.mockResolvedValue(undefined);
		runtimeObservabilityMocks.loadPersistedRuntimeObservabilitySnapshot.mockResolvedValue(null);
		appBindMocks.bindCodexAppRuntimeRotation.mockResolvedValue({
			message: "Codex app bind unavailable in tests",
			status: { router: null },
		});
		appBindMocks.getAppBindStatus.mockResolvedValue({ router: null });
		appBindMocks.unbindCodexAppRuntimeRotation.mockResolvedValue({
			message: "Codex app unbind unavailable in tests",
			status: { router: null },
		});
		getPluginConfigExplainReportMock.mockReturnValue({
			configPath: "/mock/settings.json",
			storageKind: "unified",
			entries: [
				{
					key: "codexMode",
					value: true,
					defaultValue: true,
					source: "default",
					envNames: ["CODEX_MODE"],
				},
			],
		});
		uiMocks.select.mockResolvedValue(undefined);
		storageMocks.getNamedBackups.mockResolvedValue([]);
		restoreTTYDescriptors();
		setOpenStdinState();
		storageMocks.setStoragePath.mockReset();
		storageMocks.getStoragePath.mockReturnValue("/mock/openai-codex-accounts.json");
		storageMocks.inspectStorageHealth.mockResolvedValue({
			state: "empty",
			path: "/mock/openai-codex-accounts.json",
			resetMarkerPath: "/mock/openai-codex-accounts.json.intentional-reset",
			walPath: "/mock/openai-codex-accounts.json.wal",
			hasResetMarker: false,
			hasWal: false,
			details: "storage file is missing",
		});
		storageMocks.normalizeAccountStorage.mockImplementation((value) => value);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockReset();
		vi.mocked(authModule.exchangeAuthorizationCode).mockReset();
		vi.mocked(authModule.parseAuthorizationInput).mockReset();
		vi.mocked(authModule.parseAuthorizationInput).mockImplementation(
			(input: string) => {
				const codeMatch = input.match(/code=([^&]+)/);
				const stateMatch = input.match(/state=([^&#]+)/);
				return {
					code: codeMatch?.[1],
					state: stateMatch?.[1],
				};
			},
		);

		const browserModule = await import("../lib/auth/browser.js");
		vi.mocked(browserModule.isBrowserLaunchSuppressed).mockReset();
		vi.mocked(browserModule.isBrowserLaunchSuppressed).mockReturnValue(false);
		vi.mocked(browserModule.openBrowserUrl).mockReset();
		vi.mocked(browserModule.copyTextToClipboard).mockReset();
		vi.mocked(browserModule.copyTextToClipboard).mockReturnValue(true);

		const serverModule = await import("../lib/auth/server.js");
		vi.mocked(serverModule.startLocalOAuthServer).mockReset();
	});

	afterEach(() => {
		restoreTTYDescriptors();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("keeps backend settings schema maps, categories, and defaults aligned", async () => {
		const {
			BACKEND_CATEGORY_OPTIONS,
			BACKEND_DEFAULTS,
			BACKEND_NUMBER_OPTIONS,
			BACKEND_NUMBER_OPTION_BY_KEY,
			BACKEND_TOGGLE_OPTIONS,
			BACKEND_TOGGLE_OPTION_BY_KEY,
		} = await import("../lib/codex-manager/backend-settings-schema.js");

		const toggleKeys = BACKEND_TOGGLE_OPTIONS.map((option) => option.key);
		const numberKeys = BACKEND_NUMBER_OPTIONS.map((option) => option.key);
		const categorizedToggleKeys = new Set(
			BACKEND_CATEGORY_OPTIONS.flatMap((category) => category.toggleKeys),
		);
		const categorizedNumberKeys = new Set(
			BACKEND_CATEGORY_OPTIONS.flatMap((category) => category.numberKeys),
		);

		expect(
			toggleKeys.every((key) => BACKEND_TOGGLE_OPTION_BY_KEY.has(key)),
		).toBe(true);
		expect(
			numberKeys.every((key) => BACKEND_NUMBER_OPTION_BY_KEY.has(key)),
		).toBe(true);
		expect(
			BACKEND_CATEGORY_OPTIONS.every((category) =>
				category.toggleKeys.every((key) =>
					BACKEND_TOGGLE_OPTION_BY_KEY.has(key),
				),
			),
		).toBe(true);
		expect(
			BACKEND_CATEGORY_OPTIONS.every((category) =>
				category.numberKeys.every((key) =>
					BACKEND_NUMBER_OPTION_BY_KEY.has(key),
				),
			),
		).toBe(true);
		expect(toggleKeys.every((key) => categorizedToggleKeys.has(key))).toBe(
			true,
		);
		expect(numberKeys.every((key) => categorizedNumberKeys.has(key))).toBe(
			true,
		);
		expect(
			[...toggleKeys, ...numberKeys].every((key) =>
				Object.prototype.hasOwnProperty.call(BACKEND_DEFAULTS, key),
			),
		).toBe(true);
	});

	it("formats backup saved-at timestamps with the runtime locale options", async () => {
		const localeSpy = vi
			.spyOn(Date.prototype, "toLocaleString")
			.mockReturnValue("Localized Saved Time");
		const { formatBackupSavedAt } = await import("../lib/codex-manager.js");

		try {
			expect(formatBackupSavedAt(1_710_000_000_000)).toBe(
				"Localized Saved Time",
			);
			expect(localeSpy).toHaveBeenCalledWith(undefined, {
				month: "short",
				day: "numeric",
				year: "numeric",
				hour: "numeric",
				minute: "2-digit",
			});
		} finally {
			localeSpy.mockRestore();
		}
	});

	it("prints empty account status for auth list", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce(null);
		storageMocks.inspectStorageHealth.mockResolvedValueOnce({
			state: "intentional-reset",
			path: "/mock/openai-codex-accounts.json",
			resetMarkerPath: "/mock/openai-codex-accounts.json.intentional-reset",
			walPath: "/mock/openai-codex-accounts.json.wal",
			hasResetMarker: true,
			hasWal: false,
			details: "intentional reset marker present",
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "list", "--details"]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith(
			"No accounts configured. Storage was intentionally reset.",
		);
		expect(logSpy).toHaveBeenCalledWith(
			"Storage: /mock/openai-codex-accounts.json",
		);
		expect(logSpy).toHaveBeenCalledWith("Storage health: intentional-reset");
		expect(storageMocks.setStoragePath).toHaveBeenCalledWith(null);
	});

	it("prints intentional-reset status with windows-style storage paths", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce(null);
		storageMocks.getStoragePath.mockReturnValueOnce("C:\\mock\\openai-codex-accounts.json");
		storageMocks.inspectStorageHealth.mockResolvedValueOnce({
			state: "intentional-reset",
			path: "C:\\mock\\openai-codex-accounts.json",
			resetMarkerPath: "C:\\mock\\openai-codex-accounts.json.intentional-reset",
			walPath: "C:\\mock\\openai-codex-accounts.json.wal",
			hasResetMarker: true,
			hasWal: false,
			details: "intentional reset marker present",
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "list", "--details"]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith(
			"Storage: C:\\mock\\openai-codex-accounts.json",
		);
		expect(logSpy).toHaveBeenCalledWith("Storage health: intentional-reset");
	});

	it("prints config explain output in json mode", async () => {
		getPluginConfigExplainReportMock.mockReturnValueOnce({
			configPath: "/mock/settings.json",
			storageKind: "unified",
			entries: [
				{
					key: "retryAllAccountsMaxRetries",
					value: "Infinity",
					defaultValue: "Infinity",
					source: "default",
					envNames: [],
				},
			],
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"config",
			"explain",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining('"storageKind"'),
		);
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"entries"'));
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining('"key": "retryAllAccountsMaxRetries"'),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining('"value": "Infinity"'),
		);
	});

	it("prints config explain output in text mode", async () => {
		getPluginConfigExplainReportMock.mockReturnValueOnce({
			configPath: "/mock/settings.json",
			storageKind: "unified",
			entries: [
				{
					key: "codexMode",
					value: true,
					defaultValue: true,
					source: "default",
					envNames: ["CODEX_MODE"],
				},
			],
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "config", "explain"]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Config storage: unified");
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("codexMode = true (default)"),
		);
	});

	it("errors for unknown config explain args", async () => {
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"config",
			"explain",
			"--bogus",
		]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Unknown option: --bogus");
	});

	it("returns an error when config explain report loading throws", async () => {
		getPluginConfigExplainReportMock.mockImplementationOnce(() => {
			throw new Error("busy");
		});
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "config", "explain"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Failed to read config: busy");
	});

	it("errors when auth config is missing a subcommand", async () => {
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "config"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Unknown config command: (missing)");
	});

	it("errors for unknown config subcommands", async () => {
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "config", "unknown"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Unknown config command: unknown");
	});

	it("dispatches the web subcommand to the dashboard handler", async () => {
		const writeSpy = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(() => true);
		try {
			const { runCodexMultiAuthCli } = await import(
				"../lib/codex-manager.js"
			);

			const exitCode = await runCodexMultiAuthCli(["web", "--help"]);

			expect(exitCode).toBe(0);
			const output = writeSpy.mock.calls
				.map((call) => String(call[0]))
				.join("");
			expect(output).toContain("Usage: codex-multi-auth web");
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("prints debug bundle output in json mode", async () => {
		loadPluginConfigMock.mockReturnValue({
			codexMode: true,
			codexTuiV2: true,
			codexTuiColorProfile: "truecolor",
			codexTuiGlyphMode: "ascii",
			fastSession: false,
			fastSessionStrategy: "hybrid",
			fastSessionMaxInputItems: 30,
			retryAllAccountsRateLimited: true,
			retryAllAccountsMaxWaitMs: 0,
			retryAllAccountsMaxRetries: Infinity,
			unsupportedCodexPolicy: "strict",
			fallbackOnUnsupportedCodexModel: false,
			fallbackToGpt52OnUnsupportedGpt53: true,
			unsupportedCodexFallbackChain: {},
			tokenRefreshSkewMs: 60000,
			rateLimitToastDebounceMs: 60000,
			toastDurationMs: 5000,
			perProjectAccounts: true,
			sessionRecovery: true,
			autoResume: true,
			parallelProbing: false,
			parallelProbingMaxConcurrency: 2,
			emptyResponseMaxRetries: 2,
			emptyResponseRetryDelayMs: 1000,
			pidOffsetEnabled: false,
			fetchTimeoutMs: 60000,
			streamStallTimeoutMs: 45000,
			liveAccountSync: true,
			liveAccountSyncDebounceMs: 250,
			liveAccountSyncPollMs: 2000,
			sessionAffinity: true,
			sessionAffinityTtlMs: 1200000,
			sessionAffinityMaxEntries: 512,
			proactiveRefreshGuardian: true,
			proactiveRefreshIntervalMs: 60000,
			proactiveRefreshBufferMs: 300000,
			networkErrorCooldownMs: 6000,
			serverErrorCooldownMs: 4000,
			tokenInvalidationCooldownMs: 300000,
			minRotationIntervalMs: 60000,
			storageBackupEnabled: true,
			preemptiveQuotaEnabled: true,
			preemptiveQuotaRemainingPercent5h: 5,
			preemptiveQuotaRemainingPercent7d: 5,
			preemptiveQuotaMaxDeferralMs: 7200000,
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			accounts: [{ refreshToken: "token-1", enabled: true }],
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
		});
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [{ refreshToken: "flagged-1" }],
		});
		codexCliStateMocks.loadCodexCliState.mockResolvedValueOnce({
			path: "/mock/.codex/state.json",
			accounts: [{ email: "codex@example.com" }],
			activeEmail: "codex@example.com",
			activeAccountId: "acc_codex",
			syncVersion: 7,
			sourceUpdatedAtMs: 1_710_000_000_000,
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"debug",
			"bundle",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(codexCliStateMocks.loadCodexCliState).toHaveBeenCalledWith({
			forceRefresh: true,
		});
		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
			storagePath: "/mock/openai-codex-accounts.json",
			flaggedAccounts: { total: 1 },
			codexCli: {
				path: "/mock/.codex/state.json",
				accountCount: 1,
				// activeEmail is redacted (errors-logging-04): the debug bundle is a
				// shareable artifact and must not embed the raw account email.
				activeEmail: "co***@***.com",
				// activeAccountId is masked (logger SENSITIVE_KEYS): the shareable
				// bundle must not expose the raw account/org identifier.
				activeAccountId: "***MASKED***",
				syncVersion: 7,
				sourceUpdatedAtMs: 1_710_000_000_000,
			},
		});
		// Hard guarantee: the raw email never appears anywhere in the emitted bundle.
		expect(String(logSpy.mock.calls[0]?.[0])).not.toContain("codex@example.com");
		// ...and neither does the raw account id.
		expect(String(logSpy.mock.calls[0]?.[0])).not.toContain("acc_codex");
		// ...and the bundle must never carry the raw refresh tokens it is built from
		// (the shareable artifact is the one most likely to be pasted into a ticket).
		expect(String(logSpy.mock.calls[0]?.[0])).not.toContain("token-1");
		expect(String(logSpy.mock.calls[0]?.[0])).not.toContain("flagged-1");
	});

	it.each([
		[
			"flagged accounts",
			() =>
				storageMocks.loadFlaggedAccounts.mockRejectedValueOnce(
					new Error("flagged storage unavailable"),
				),
		],
		[
			"codex cli state",
			() =>
				codexCliStateMocks.loadCodexCliState.mockRejectedValueOnce(
					new Error("codex cli state unavailable"),
				),
		],
	])("returns an error when debug bundle loading fails for %s", async (_label, primeFailure) => {
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			accounts: [{ refreshToken: "token-1", enabled: true }],
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
		});
		primeFailure();
		const errorSpy = silenceConsole("error");
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"debug",
			"bundle",
			"--json",
		]);

		expect(exitCode).toBe(1);
		expect(logSpy).not.toHaveBeenCalled();
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Failed to generate debug bundle:"),
		);
	});

	it("rejects unknown debug bundle args", async () => {
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"debug",
			"bundle",
			"--bogus",
		]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Unknown option: --bogus");
	});

	it("prints init-config template to stdout by default", async () => {
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"init-config",
			"minimal",
		]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining('"plugin": ["codex-multi-auth"]'),
		);
	});

	it("prints report explain account rows in text mode", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			accounts: [
				{
					email: "one@example.com",
					refreshToken: "token-1",
					addedAt: Date.now(),
					lastUsed: Date.now(),
				},
			],
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "invalid_grant",
			message: "refresh expired",
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"report",
			"--explain",
		]);

		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Account 1: ready, low risk"),
		);
	});

	it("keeps explain output out of json mode", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			accounts: [
				{
					email: "one@example.com",
					refreshToken: "token-1",
					addedAt: Date.now(),
					lastUsed: Date.now(),
				},
			],
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"report",
			"--json",
			"--explain",
		]);

		expect(exitCode).toBe(0);
		const payload = String(logSpy.mock.calls[0]?.[0]);
		expect(payload).toContain('"forecast"');
		expect(payload).not.toContain("Account 1:");
		expect(payload).not.toContain("Refresh failure:");
	});

	it("prints populated account status for auth status", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "active@example.com",
					refreshToken: "refresh-active",
					addedAt: now - 2_000,
					lastUsed: now - 1_000,
					coolingDownUntil: now + 60_000,
				},
				{
					email: "disabled@example.com",
					refreshToken: "refresh-disabled",
					addedAt: now - 2_000,
					lastUsed: now - 500,
					enabled: false,
					rateLimitResetTimes: { codex: now + 60_000 },
				},
			],
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "status", "--details"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.setStoragePath).toHaveBeenCalledWith(null);
		expect(logSpy).toHaveBeenCalledWith("Accounts (2)");
		expect(logSpy).toHaveBeenCalledWith(
			"Storage: /mock/openai-codex-accounts.json",
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("1. Account 1 (active@example.com) [current]"),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining(
				"2. Account 2 (disabled@example.com) [disabled, rate-limited]",
			),
		);
	});

	it("dispatches limits --json through the public manager CLI", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acct-limits",
					email: "limits@example.com",
					accessToken: "access-secret",
					refreshToken: "refresh-secret",
					addedAt: now,
					lastUsed: now,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {
				"acct-limits": {
					updatedAt: now,
					status: 200,
					model: "gpt-5.6-codex",
					primary: { usedPercent: 25, windowMinutes: 300 },
					secondary: { usedPercent: 50, windowMinutes: 10_080 },
				},
			},
			byEmail: {},
		});
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["limits", "--json"]);
		const authExitCode = await runCodexMultiAuthCli(["auth", "limits", "--json"]);

		expect(exitCode).toBe(0);
		expect(authExitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(logSpy).toHaveBeenCalledTimes(2);
		const serialized = String(logSpy.mock.calls[0]?.[0]);
		const payload = JSON.parse(serialized) as {
			schemaVersion: number;
			accounts: Array<{ quota: { primary: { usedPercent: number } } | null }>;
		};
		expect(payload.schemaVersion).toBe(1);
		expect(payload.accounts[0]?.quota?.primary.usedPercent).toBe(25);
		expect(serialized).not.toContain("access-secret");
		expect(serialized).not.toContain("refresh-secret");
	});

	it("runs forecast in json mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "forecast", "--json"]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			summary: { total: number };
			recommendation: { recommendedIndex: number | null };
			explanation?: unknown;
		};
		expect(payload.command).toBe("forecast");
		expect(payload.summary.total).toBe(2);
		expect(payload.recommendation.recommendedIndex).toBe(0);
		expect(payload.explanation).toBeUndefined();
	});

	it("runs forecast in json explain mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"forecast",
			"--json",
			"--explain",
		]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			explanation: {
				recommendedIndex: number | null;
				considered: Array<{
					index: number;
					selected: boolean;
					reasons: string[];
				}>;
			};
		};
		expect(payload.explanation.recommendedIndex).toBe(0);
		expect(payload.explanation.considered).toHaveLength(2);
		expect(payload.explanation.considered.map((item) => item.selected)).toEqual(
			[true, false],
		);
		expect(
			payload.explanation.considered.find((item) => item.selected)?.index,
		).toBe(payload.explanation.recommendedIndex);
	});

	it("prints explain details in text forecast mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"forecast",
			"--explain",
		]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(
			logSpy.mock.calls.some((call) => String(call[0]).includes("Explain:")),
		).toBe(true);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("ready, low risk (0)") ||
					String(call[0]).includes("Lowest risk ready account"),
			),
		).toBe(true);
	});

	it("prints explain details even when recommendation summaries are hidden", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: false,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});

		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"forecast",
			"--explain",
		]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(
			logSpy.mock.calls.some((call) => String(call[0]).includes("Explain:")),
		).toBe(true);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Best next account:"),
			),
		).toBe(false);
	});

	it("keeps forecast json explain output isolated across concurrent runs", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const outputs: string[] = [];
		const logSpy = vi
			.spyOn(console, "log")
			.mockImplementation((value?: unknown) => outputs.push(String(value)));
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const [plainExitCode, explainExitCode] = await Promise.all([
			runCodexMultiAuthCli(["auth", "forecast", "--json"]),
			runCodexMultiAuthCli(["auth", "forecast", "--json", "--explain"]),
		]);
		expect(plainExitCode).toBe(0);
		expect(explainExitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(logSpy).toHaveBeenCalledTimes(2);

		const payloads = outputs.map((entry) => JSON.parse(entry)) as Array<{
			explanation?: {
				recommendedIndex: number | null;
				considered: Array<{ selected: boolean }>;
			};
			recommendation?: { recommendedIndex: number | null };
		}>;
		expect(payloads.filter((payload) => payload.explanation)).toHaveLength(1);
		const explainPayload = payloads.find((payload) => payload.explanation);
		const plainPayload = payloads.find((payload) => !payload.explanation);
		expect(plainPayload?.recommendation?.recommendedIndex).toBe(0);
		expect(plainPayload?.explanation).toBeUndefined();
		expect(explainPayload?.explanation?.recommendedIndex).toBe(0);
		expect(
			explainPayload?.explanation?.considered.some((item) => item.selected),
		).toBe(true);
	});

	it("does not mutate loaded quota cache when live forecast save fails", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "forecast@example.com",
					accountId: "acc_forecast",
					refreshToken: "refresh-forecast",
					accessToken: "access-forecast",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaCacheMocks.saveQuotaCache.mockRejectedValueOnce(
			makeErrnoError("save failed", "EBUSY"),
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		// Quota cache is a derived artifact; a Windows EBUSY/EPERM during the
		// JSON-mode forecast save is now downgraded to a warning so the
		// forecast output still emits. The loaded cache must remain unmutated.
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"forecast",
			"--live",
			"--json",
		]);
		expect(exitCode).toBe(0);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_forecast: {
					updatedAt: expect.any(Number),
					status: 200,
					model: DEFAULT_MODEL,
					planType: undefined,
					primary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
					secondary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("does not mutate loaded quota cache when live forecast display save fails", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "forecast@example.com",
					accountId: "acc_forecast",
					refreshToken: "refresh-forecast",
					accessToken: "access-forecast",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5.3-codex",
			primary: {
				usedPercent: 25,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 15,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		quotaCacheMocks.saveQuotaCache.mockRejectedValueOnce(
			makeErrnoError("save failed", "EBUSY"),
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		// Quota cache failure is now downgraded to a warning rather than a
		// hard failure; the forecast still completes and the loaded cache
		// stays unmutated.
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"forecast",
			"--live",
		]);
		expect(exitCode).toBe(0);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_forecast: {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5.3-codex",
					planType: undefined,
					primary: {
						usedPercent: 25,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 15,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("persists the working quota cache for live forecast display mode", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "forecast@example.com",
					accountId: "acc_forecast",
					refreshToken: "refresh-forecast",
					accessToken: "access-forecast",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5.3-codex",
			primary: {
				usedPercent: 25,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 15,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "forecast", "--live"]);

		expect(exitCode).toBe(0);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_forecast: {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5.3-codex",
					planType: undefined,
					primary: {
						usedPercent: 25,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 15,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Best-account preview"),
			),
		).toBe(true);
	});

	it("prints implemented 54-feature matrix", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "features"]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toBe("Implemented features (55)");
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("41. Auto-switch to best account command"),
			),
		).toBe(true);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("54. mcodex convenience launcher (monitor/tmux/forward)"),
			),
		).toBe(true);
	});

	it("prints auth help when subcommand is --help", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "--help"]);
		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("Codex Multi-Auth CLI");
	});

	it("prints best help without mutating storage", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--help"]);

		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(storageMocks.loadAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("codex-multi-auth best");
	});

	it("rejects malformed best args before switching accounts", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--model"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Missing value for --model");
		expect(storageMocks.loadAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("codex-multi-auth best");
	});

	it("rejects a flag-like value after best --model instead of consuming it", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		// "--model --live" must NOT swallow --live as the model value.
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--model",
			"--live",
		]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Missing value for --model");
		expect(storageMocks.loadAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("codex-multi-auth best");
	});

	it("rejects unknown best args before switching accounts", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--bogus"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Unknown option: --bogus");
		expect(storageMocks.loadAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("codex-multi-auth best");
	});

	it("rejects --model without --live before loading accounts", async () => {
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--model",
			"gpt-5.1",
		]);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			"--model requires --live for codex-multi-auth best",
		);
		expect(storageMocks.loadAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(logSpy.mock.calls[0]?.[0]).toContain("codex-multi-auth best");
	});

	it("prints json error when no accounts are configured for best", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [],
		});
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--json"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
			error: "No accounts configured.",
		});
	});

	it("prints json error when storage is null for best", async () => {
		storageMocks.loadAccounts.mockResolvedValueOnce(null);
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--json"]);

		expect(exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
			error: "No accounts configured.",
		});
	});

	it("restores healthy flagged accounts into active storage", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "acc_flagged",
					email: "flagged@example.com",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce(null);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);
		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledWith({
			version: 1,
			accounts: [],
		});
	});

	it("preserves concurrently added flagged accounts during flagged recovery", async () => {
		const now = Date.now();
		const originalFlagged = {
			refreshToken: "flagged-refresh",
			accountId: "acc_flagged",
			email: "flagged@example.com",
			addedAt: now - 1_000,
			lastUsed: now - 1_000,
			flaggedAt: now - 5_000,
		};
		storageMocks.loadFlaggedAccounts
			.mockResolvedValueOnce({
				version: 1,
				accounts: [originalFlagged],
			})
			.mockResolvedValueOnce({
				version: 1,
				accounts: [
					originalFlagged,
					{
						refreshToken: "refresh-concurrent",
						accountId: "acc_concurrent",
						email: "concurrent@example.com",
						addedAt: now - 2_000,
						lastUsed: now - 2_000,
						flaggedAt: now - 2_000,
					},
				],
			});
		storageMocks.loadAccounts.mockResolvedValueOnce(null);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledWith({
			version: 1,
			accounts: [
				expect.objectContaining({
					refreshToken: "refresh-concurrent",
					accountId: "acc_concurrent",
				}),
			],
		});
	});

	it("preserves distinct shared-accountId accounts when flagged recovery has no email", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "shared-account",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 1,
			activeIndexByFamily: { codex: 1 },
			accounts: [
				{
					refreshToken: "refresh-alpha",
					accountId: "shared-account",
					email: "alpha@example.com",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
				},
				{
					refreshToken: "refresh-beta",
					accountId: "shared-account",
					email: "beta@example.com",
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation(() => "shared-account");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: expect.arrayContaining([
					expect.objectContaining({ refreshToken: "refresh-alpha" }),
					expect.objectContaining({ refreshToken: "refresh-beta" }),
					expect.objectContaining({ refreshToken: "refresh-restored" }),
				]),
			}),
		);
	});

	it("updates a unique shared-accountId account during flagged recovery when email is missing", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "shared-account",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					refreshToken: "refresh-existing",
					accountId: "shared-account",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation(() => "shared-account");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0];
		expect(savedStorage).toEqual(
			expect.objectContaining({
				accounts: [
					expect.objectContaining({
						accountId: "shared-account",
						refreshToken: "refresh-restored",
					}),
				],
			}),
		);
		expect(savedStorage?.accounts).toHaveLength(1);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("preserves org-selected workspace binding during flagged recovery refresh", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					refreshToken: "refresh-existing",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-restored" ? "token-personal" : "workspace-alpha",
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);

		expect(exitCode).toBe(0);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{
				accountId?: string;
				accountIdSource?: string;
				refreshToken?: string;
			}>;
		};
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accountIdSource: "org",
				refreshToken: "refresh-restored",
			}),
		);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("does not clear an existing workspace binding when flagged recovery refresh has no account id", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					email: "a@example.com",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					refreshToken: "refresh-existing",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					email: "a@example.com",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-restored" ? undefined : "workspace-alpha",
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);

		expect(exitCode).toBe(0);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{
				accountId?: string;
				accountIdSource?: string;
				refreshToken?: string;
				email?: string;
			}>;
		};
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accountIdSource: "org",
				refreshToken: "refresh-restored",
				email: "a@example.com",
			}),
		);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("rolls back active storage when flagged persistence fails during recovery", async () => {
		const now = Date.now();
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "acc_flagged",
					email: "flagged@example.com",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					refreshToken: "refresh-existing",
					accountId: "acc_existing",
					email: "existing@example.com",
					addedAt: now - 10_000,
					lastUsed: now - 10_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		storageMocks.saveFlaggedAccounts.mockRejectedValueOnce(
			new Error("flagged write failed"),
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(
			runCodexMultiAuthCli(["auth", "verify-flagged", "--json"]),
		).rejects.toThrow("flagged write failed");
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(2);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				accounts: expect.arrayContaining([
					expect.objectContaining({ refreshToken: "refresh-existing" }),
					expect.objectContaining({ refreshToken: "refresh-restored" }),
				]),
			}),
		);
		expect(storageMocks.saveAccounts.mock.calls[1]?.[0]).toEqual(
			expect.objectContaining({
				accounts: [
					expect.objectContaining({ refreshToken: "refresh-existing" }),
				],
			}),
		);
	});

	it("restores prior storage snapshot when flagged save fails during verify-flagged --no-restore", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					refreshToken: "refresh-existing",
					accountId: "acc_existing",
					email: "existing@example.com",
					addedAt: now - 10_000,
					lastUsed: now - 10_000,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.loadFlaggedAccounts.mockResolvedValueOnce({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "acc_flagged",
					email: "flagged@example.com",
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		storageMocks.saveFlaggedAccounts.mockRejectedValueOnce(
			new Error("flagged write failed"),
		);

		const originalStorage = structuredClone(storageState);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(
			runCodexMultiAuthCli([
				"auth",
				"verify-flagged",
				"--no-restore",
				"--json",
			]),
		).rejects.toThrow("flagged write failed");
		expect(storageMocks.withFlaggedStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(storageState).toEqual(originalStorage);
	});

	it("merges concurrently added flagged accounts during verify-flagged --no-restore", async () => {
		const now = Date.now();
		const originalFlagged = {
			refreshToken: "flagged-refresh",
			accountId: "acc_flagged",
			email: "flagged@example.com",
			addedAt: now - 5_000,
			lastUsed: now - 5_000,
			flaggedAt: now - 5_000,
		};
		storageMocks.loadFlaggedAccounts
			.mockResolvedValueOnce({
				version: 1,
				accounts: [originalFlagged],
			})
			.mockResolvedValueOnce({
				version: 1,
				accounts: [
					originalFlagged,
					{
						refreshToken: "refresh-concurrent",
						accountId: "acc_concurrent",
						email: "concurrent@example.com",
						addedAt: now - 2_000,
						lastUsed: now - 2_000,
						flaggedAt: now - 2_000,
					},
				],
			});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-restored",
			refresh: "refresh-restored",
			expires: now + 3_600_000,
		});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--no-restore",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withFlaggedStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: expect.arrayContaining([
					expect.objectContaining({
						refreshToken: "refresh-restored",
					}),
					expect.objectContaining({
						refreshToken: "refresh-concurrent",
						accountId: "acc_concurrent",
					}),
				]),
			}),
		);
	});

	it("keeps flagged account when verification still fails", async () => {
		const now = Date.now();
		const flaggedAccount = {
			refreshToken: "flagged-refresh",
			accountId: "acc_flagged",
			email: "flagged@example.com",
			addedAt: now - 1_000,
			lastUsed: now - 1_000,
			flaggedAt: now - 5_000,
		};
		storageMocks.loadFlaggedAccounts
			.mockResolvedValueOnce({
				version: 1,
				accounts: [flaggedAccount],
			})
			.mockResolvedValueOnce({
				version: 1,
				accounts: [flaggedAccount],
			});
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "http_error",
			statusCode: 401,
			message: "token expired",
		});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify-flagged",
			"--json",
		]);
		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: [],
			}),
		);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: [
					expect.objectContaining({
						refreshToken: "flagged-refresh",
						lastError: "token expired",
					}),
				],
			}),
		);
	});

	it("runs fix dry-run without persisting changes", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "missing_refresh",
			message: "No refresh token in response or input",
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"fix",
			"--dry-run",
			"--json",
		]);
		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			dryRun: boolean;
			changed: boolean;
			reports: Array<{ outcome: string }>;
		};
		expect(payload.command).toBe("fix");
		expect(payload.dryRun).toBe(true);
		expect(payload.changed).toBe(true);
		expect(payload.reports[0]?.outcome).toBe("warning-soft-failure");
	});

	it("preserves concurrently added accounts during auth fix persistence", async () => {
		const now = Date.now();
		const originalAccount = {
			email: "alpha@example.com",
			accountId: "acc_alpha",
			refreshToken: "refresh-alpha",
			accessToken: "access-alpha-stale",
			expiresAt: now - 5_000,
			addedAt: now - 2_000,
			lastUsed: now - 2_000,
			enabled: true,
		};
		const concurrentAccount = {
			email: "beta@example.com",
			accountId: "acc_beta",
			refreshToken: "refresh-beta",
			accessToken: "access-beta",
			expiresAt: now + 3_600_000,
			addedAt: now - 1_000,
			lastUsed: now - 1_000,
			enabled: true,
		};
		storageMocks.loadAccounts
			.mockResolvedValueOnce({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [originalAccount],
			})
			.mockResolvedValueOnce({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [originalAccount, concurrentAccount],
			});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--json"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: expect.arrayContaining([
					expect.objectContaining({
						refreshToken: "refresh-alpha-next",
						accessToken: "access-alpha-refreshed",
					}),
					expect.objectContaining({
						accountId: "acc_beta",
						refreshToken: "refresh-beta",
						accessToken: "access-beta",
					}),
				]),
			}),
		);
	});

	it("does not persist quota cache during auth fix --dry-run --live", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-dry-run@example.com",
					accountId: "acc_live_dry_run",
					refreshToken: "refresh-live-dry-run",
					accessToken: "access-live-dry-run",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 20,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 10,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"fix",
			"--dry-run",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(quotaCacheMocks.saveQuotaCache).not.toHaveBeenCalled();
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			dryRun: boolean;
			liveProbe: boolean;
			reports: Array<{ outcome: string; message: string }>;
		};
		expect(payload.dryRun).toBe(true);
		expect(payload.liveProbe).toBe(true);
		expect(payload.reports).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					outcome: "healthy",
					message: expect.stringContaining("live session OK"),
				}),
			]),
		);
	});

	it("persists rotated tokens during auth check and preserves org-selected workspace binding", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					email: "a@example.com",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now - 60_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-a-next" ? "token-personal" : "workspace-alpha",
		);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-a-next",
			refresh: "refresh-a-next",
			expires: now + 3_600_000,
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "check"]);
		expect(exitCode).toBe(0);
		expect(logSpy).toHaveBeenCalled();
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{ accountId?: string; accountIdSource?: string }>;
		};
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accountIdSource: "org",
			}),
		);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accessToken: "access-a-next",
				refreshToken: "refresh-a-next",
				expiresAt: now + 3_600_000,
			}),
		);
	});

	it("recomputes live quota fallback state during auth check after refresh changes a shared-workspace email", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha-stale",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"owner@example.com": {
					updatedAt: now - 5_000,
					status: 200,
					model: "gpt-5.5",
					primary: {
						usedPercent: 95,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 95,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		const extractAccountEmailMock = vi.mocked(
			accountsModule.extractAccountEmail,
		);
		extractAccountIdMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-stale") return "shared-workspace";
			if (accessToken === "access-alpha-refreshed") return "shared-workspace";
			if (accessToken === "access-beta") return "shared-workspace";
			return "acc_test";
		});
		extractAccountEmailMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-refreshed") return "owner@example.com";
			return undefined;
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli(["auth", "check"]);

			expect(exitCode).toBe(0);
			expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
			expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
        const scoped = Object.values(quotaCacheMocks.saveQuotaCache.mock.calls[0]![0].byWorkspace ?? {});
        expect(scoped).toHaveLength(2);
        expect(scoped).toEqual(expect.arrayContaining([expect.objectContaining({primary:expect.objectContaining({usedPercent:20})}),expect.objectContaining({primary:expect.objectContaining({usedPercent:70})})]));

			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
                byWorkspace: expect.any(Object),
				byAccountId: {},
				byEmail: {},
			}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
			expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
			expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.email).toBe(
				"owner@example.com",
			);
			expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
			expect(
				logSpy.mock.calls.some((call) =>
					String(call[0]).includes("Result: 2 Codex available"),
				),
			).toBe(true);
		} finally {
			extractAccountIdMock.mockReset();
			extractAccountIdMock.mockImplementation(() => "acc_test");
			extractAccountEmailMock.mockReset();
			extractAccountEmailMock.mockImplementation(() => undefined);
		}
	});

	it("prunes stale quota email cache entries during auth check after refresh changes a shared-workspace email", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha-stale",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "beta@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"alpha@example.com": {
					updatedAt: now - 10_000,
					status: 200,
					model: "gpt-5.5",
					primary: {
						usedPercent: 15,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 5,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		const extractAccountEmailMock = vi.mocked(
			accountsModule.extractAccountEmail,
		);
		extractAccountIdMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-stale") return "shared-workspace";
			if (accessToken === "access-alpha-refreshed") return "shared-workspace";
			if (accessToken === "access-beta") return "shared-workspace";
			return "acc_test";
		});
		extractAccountEmailMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-refreshed") return "owner@example.com";
			return undefined;
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockImplementation(async ({ accessToken }) => accessToken === "access-alpha-refreshed" ? {
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 25,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			} : {
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli(["auth", "check"]);

			expect(exitCode).toBe(0);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
        const scoped = Object.values(quotaCacheMocks.saveQuotaCache.mock.calls[0]![0].byWorkspace ?? {});
        expect(scoped).toHaveLength(2);
        expect(scoped).toEqual(expect.arrayContaining([expect.objectContaining({primary:expect.objectContaining({usedPercent:25})}),expect.objectContaining({primary:expect.objectContaining({usedPercent:70})})]));

			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
                byWorkspace: expect.any(Object),
				byAccountId: {},
				byEmail: {
					"beta@example.com": {
						updatedAt: expect.any(Number),
						status: 200,
						model: "gpt-5-codex",
						planType: undefined,
						primary: {
							usedPercent: 70,
							windowMinutes: 300,
							resetAtMs: now + 3_000,
						},
						secondary: {
							usedPercent: 40,
							windowMinutes: 10080,
							resetAtMs: now + 4_000,
						},
					},
					"owner@example.com": {
						updatedAt: expect.any(Number),
						status: 200,
						model: "gpt-5-codex",
						planType: undefined,
						primary: {
							usedPercent: 25,
							windowMinutes: 300,
							resetAtMs: now + 1_000,
						},
						secondary: {
							usedPercent: 10,
							windowMinutes: 10080,
							resetAtMs: now + 2_000,
						},
					},
				},
			}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		} finally {
			extractAccountIdMock.mockReset();
			extractAccountIdMock.mockImplementation(() => "acc_test");
			extractAccountEmailMock.mockReset();
			extractAccountEmailMock.mockImplementation(() => undefined);
		}
	});

	it("treats fresh access tokens as healthy without forcing refresh", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_live",
					email: "live@example.com",
					refreshToken: "refresh-live",
					accessToken: "access-live",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "check"]);
		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(1);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledWith(
			expect.objectContaining({ model: DEFAULT_PROBE_MODEL }),
		);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("live session OK"),
			),
		).toBe(true);
	});

	// Issue #633: `check` prints when each quota window resets. Asserted on the
	// real printed line so the health-check -> formatter wiring is covered, not
	// just the formatter in isolation. The reset clock is local-timezone, and a
	// run started just before midnight pushes it to the next day, so the day
	// suffix is optional here rather than pinned.
	it("check prints the reset time for each quota window", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_reset",
					email: "reset@example.com",
					refreshToken: "refresh-reset",
					accessToken: "access-reset",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: DEFAULT_MODEL,
			primary: {
				usedPercent: 70,
				windowMinutes: 300,
				resetAtMs: now + 3 * 60 * 60 * 1000,
			},
			secondary: {
				usedPercent: 10,
				windowMinutes: 10080,
				resetAtMs: now + 5 * 24 * 60 * 60 * 1000,
			},
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "check"]);
		expect(exitCode).toBe(0);

		const line = logSpy.mock.calls
			.map((call) => String(call[0]))
			.find((text) => text.includes("live session OK"));
		expect(line).toBeDefined();
		// The date half of the suffix is produced by toLocaleDateString with an
		// undefined locale, so its month text and field order follow the host.
		// Assert the structure, not an en-US shape, or this fails off en-US.
		expect(line).toMatch(/5h 30%, resets \d{2}:\d{2}/);
		expect(line).toMatch(/7d 90%, resets \d{2}:\d{2} on \S/);
	});

	it("check keeps the percentage when a window has no reset timestamp", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_no_reset",
					email: "no-reset@example.com",
					refreshToken: "refresh-no-reset",
					accessToken: "access-no-reset",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: DEFAULT_MODEL,
			primary: { usedPercent: 70, windowMinutes: 300 },
			secondary: { usedPercent: 10, windowMinutes: 10080, resetAtMs: 0 },
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "check"]);
		expect(exitCode).toBe(0);

		const line = logSpy.mock.calls
			.map((call) => String(call[0]))
			.find((text) => text.includes("live session OK"));
		expect(line).toContain("live session OK (5h 30% | 7d 90%)");
	});

	it("does not label Codex-unavailable live checks as working now", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_fresh_unavailable",
					email: "fresh-unavailable@example.com",
					refreshToken: "refresh-fresh-unavailable",
					accessToken: "access-fresh-unavailable",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					accountId: "acc_refreshed_unavailable",
					email: "refreshed-unavailable@example.com",
					refreshToken: "refresh-refreshed-unavailable",
					accessToken: "access-refreshed-unavailable-old",
					expiresAt: now - 1_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-refreshed-unavailable-next",
			refresh: "refresh-refreshed-unavailable-next",
			expires: now + 60 * 60 * 1000,
			idToken: "id-refreshed-unavailable-next",
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockRejectedValueOnce(
				new CodexUnavailableError(
					"The requested Codex model is not available for this account.",
				),
			)
			.mockRejectedValueOnce(
				new CodexUnavailableError(
					"The requested Codex model is not available for this account.",
				),
			);
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "check"]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
		const unavailableRows = output
			.split("\n")
			.filter((line) => line.includes(CODEX_UNAVAILABLE_PROBE_NOTE_LITERAL));
		expect(unavailableRows).toHaveLength(2);
		expect(unavailableRows.every((line) => line.includes("signed in;"))).toBe(
			true,
		);
		expect(output).not.toContain(
			`signed in and working (${CODEX_UNAVAILABLE_PROBE_NOTE_LITERAL})`,
		);
		expect(output).not.toContain(
			`working now (${CODEX_UNAVAILABLE_PROBE_NOTE_LITERAL})`,
		);
		expect(output).toContain("Result: 0 Codex available | 2 signed in only");
		expect(output).not.toContain("Result: 2 working");
	});

	it("does not mutate loaded quota cache when live check account save fails", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_live",
					email: "live@example.com",
					refreshToken: "refresh-live",
					accessToken: "access-live",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		// Use mockRejectedValue (unbounded) so saveAccountsWithRetry's EBUSY retries
		// also fail; the test asserts the rejection path and that we never silently
		// drop the error.
		storageMocks.saveAccounts.mockRejectedValue(makeErrnoError("save failed", "EBUSY"));
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(runCodexMultiAuthCli(["auth", "check"])).rejects.toMatchObject(
			{
				code: "EBUSY",
				message: "save failed",
			},
		);
		// saveAccountsWithRetry must have retried beyond a single attempt; if a
		// regression replaces it with a raw saveAccounts call, this drops to 1.
		expect(storageMocks.saveAccounts.mock.calls.length).toBeGreaterThan(1);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
        const scoped = Object.values(quotaCacheMocks.saveQuotaCache.mock.calls[0]![0].byWorkspace ?? {});
        expect(scoped).toHaveLength(1);

		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
                byWorkspace: expect.any(Object),
			byAccountId: {
				acc_live: {
					updatedAt: expect.any(Number),
					status: 200,
					model: DEFAULT_MODEL,
					planType: undefined,
					primary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
					secondary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("runs fix apply mode and returns a switch recommendation", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "b@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
			],
		});

		refreshQueueMocks.queuedRefresh
			.mockResolvedValueOnce({
				type: "failed",
				reason: "http_error",
				statusCode: 401,
				message: "unauthorized",
			})
			.mockResolvedValueOnce({
				type: "success",
				access: "access-b",
				refresh: "refresh-b-next",
				expires: now + 3_600_000,
			});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--json"]);
		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			changed: boolean;
			recommendedSwitchCommand: string | null;
		};
		expect(payload.changed).toBe(true);
		expect(payload.recommendedSwitchCommand).toBe("codex-multi-auth switch 2");
	});

	it("persists refreshed probe tokens before best-account switch", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "disabled@example.com",
					accountId: "acc_disabled",
					refreshToken: "refresh-disabled",
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: false,
				},
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-best-next",
			refresh: "refresh-best-next",
			expires: now + 3_600_000,
			idToken: "id-best-next",
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--live"]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledWith("refresh-best");
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageState.activeIndex).toBe(1);
		expect(storageState.activeIndexByFamily.codex).toBe(1);
		expect(storageState.accounts[1]?.accessToken).toBe("access-best-next");
		expect(storageState.accounts[1]?.refreshToken).toBe("refresh-best-next");
		// extractAccountId is globally mocked to return "acc_test" in this suite.
		expect(storageState.accounts[1]?.accountId).toBe("acc_test");
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: storageState.accounts[1]?.accountId,
				email: "best@example.com",
				accessToken: "access-best-next",
				refreshToken: "refresh-best-next",
				expiresAt: now + 3_600_000,
				idToken: "id-best-next",
			}),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switched to best account 2"),
		);
	});

	it("emits json payload when best live run switches accounts", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "current@example.com",
					accountId: "acc_current",
					refreshToken: "refresh-current",
					accessToken: "access-current",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					coolingDownUntil: now + 60_000,
					enabled: true,
				},
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					accessToken: "access-best",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 10,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 5,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 10,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 5,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			message: string;
			accountIndex: number;
			reason: string;
			synced: boolean;
			wasDisabled: boolean;
		};
		expect(payload.message).toContain("Switched to best account");
		expect(payload.accountIndex).toBe(2);
		expect(payload.reason).toContain("Lowest risk ready account");
		expect(payload.synced).toBe(true);
		expect(payload.wasDisabled).toBe(false);
	});

	it("switches accounts on offline best selection without probing live quota", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "current@example.com",
					accountId: "acc_current",
					refreshToken: "refresh-current",
					accessToken: "access-current",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					coolingDownUntil: now + 60_000,
					enabled: true,
				},
				{
					email: "next@example.com",
					accountId: "acc_next",
					refreshToken: "refresh-next",
					accessToken: "access-next",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best"]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).not.toHaveBeenCalled();
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageState.activeIndex).toBe(1);
		expect(storageState.activeIndexByFamily.codex).toBe(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_next",
				email: "next@example.com",
				accessToken: "access-next",
				refreshToken: "refresh-next",
				expiresAt: now + 3_600_000,
			}),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switched to best account 2"),
		);
	});

	it("retries saveAccounts on transient EBUSY when persisting best-account switch", async () => {
		// Regression for the saveAccountsWithRetry call in
		// persistAndSyncSelectedAccount (lib/codex-manager.ts:3211): a single
		// EBUSY must NOT abort the switch — the retry helper should recover.
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "current@example.com",
					accountId: "acc_current",
					refreshToken: "refresh-current",
					accessToken: "access-current",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					coolingDownUntil: now + 60_000,
					enabled: true,
				},
				{
					email: "next@example.com",
					accountId: "acc_next",
					refreshToken: "refresh-next",
					accessToken: "access-next",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		// First save attempt rejects with EBUSY; second succeeds. Without the
		// retry wrapper this collapses to a single attempt and the switch fails.
		storageMocks.saveAccounts.mockRejectedValueOnce(makeErrnoError("busy", "EBUSY"));
		storageMocks.saveAccounts.mockImplementationOnce(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(2);
		expect(storageState.activeIndex).toBe(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switched to best account 2"),
		);
	});

	it("propagates persistent EBUSY from persistAndSyncSelectedAccount after retry exhaustion", async () => {
		// Regression for the saveAccountsWithRetry call in
		// persistAndSyncSelectedAccount: when EBUSY persists past the retry
		// budget (initial + 3 retries = 4 attempts), the error must propagate
		// rather than be silently swallowed, and codex-cli must not be told
		// about a switch that did not actually persist.
		const now = Date.now();
		const storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "current@example.com",
					accountId: "acc_current",
					refreshToken: "refresh-current",
					accessToken: "access-current",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					coolingDownUntil: now + 60_000,
					enabled: true,
				},
				{
					email: "next@example.com",
					accountId: "acc_next",
					refreshToken: "refresh-next",
					accessToken: "access-next",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockRejectedValue(makeErrnoError("busy", "EBUSY"));

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(runCodexMultiAuthCli(["auth", "best"])).rejects.toMatchObject(
			{
				code: "EBUSY",
			},
		);
		// Initial attempt + 3 retries = 4 calls before throwing.
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(4);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
	});

	it("parses --model=value for live best selection", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "current@example.com",
					accountId: "acc_current",
					refreshToken: "refresh-current",
					accessToken: "access-current",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "next@example.com",
					accountId: "acc_next",
					refreshToken: "refresh-next",
					accessToken: "access-next",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 429,
				model: "gpt-5.6-terra",
				primary: {},
				secondary: {},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5.6-terra",
				primary: {
					usedPercent: 10,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 5,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--model=gpt-5.6-terra",
		]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ model: "gpt-5.6-terra" }),
		);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ model: "gpt-5.6-terra" }),
		);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
	});

	it("keeps the current account when it is already best and parses --model value", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					accessToken: "access-best",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5.5",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--model",
			"gpt-5.5",
		]);

		expect(exitCode).toBe(0);
		// Retired gpt-5.5 is normalized to its replacement before the probe runs.
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledWith(
			expect.objectContaining({ model: "gpt-6-sol" }),
		);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Already on best account 1"),
			),
		).toBe(true);
	});

	it("syncs refreshed current best account during live best check", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-best-next",
			refresh: "refresh-best-next",
			expires: now + 3_600_000,
			idToken: "id-best-next",
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--live"]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageState.accounts[0]?.accessToken).toBe("access-best-next");
		expect(storageState.accounts[0]?.refreshToken).toBe("refresh-best-next");
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: storageState.accounts[0]?.accountId,
				email: "best@example.com",
				accessToken: "access-best-next",
				refreshToken: "refresh-best-next",
				expiresAt: now + 3_600_000,
				idToken: "id-best-next",
			}),
		);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Already on best account 1"),
			),
		).toBe(true);
	});

	it("reports synced=false in already-best json output when live sync fails", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-best-next",
			refresh: "refresh-best-next",
			expires: now + 3_600_000,
			idToken: "id-best-next",
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(false);
		const logSpy = silenceConsole("log");
		const warnSpy = silenceConsole("warn");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: storageState.accounts[0]?.accountId,
				email: "best@example.com",
				accessToken: "access-best-next",
				refreshToken: "refresh-best-next",
				expiresAt: now + 3_600_000,
				idToken: "id-best-next",
			}),
		);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			message: string;
			accountIndex: number;
			reason: string;
			synced?: boolean;
		};
		expect(payload.message).toContain("Already on best account");
		expect(payload.accountIndex).toBe(1);
		expect(typeof payload.reason).toBe("string");
		expect(payload.synced).toBe(false);
		expect(warnSpy).not.toHaveBeenCalled();
	});

	it("reports 429 pressure when the current best account is delayed by live quota", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					accessToken: "access-best",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 429,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 100,
				windowMinutes: 300,
				resetAtMs: now + 60_000,
			},
			secondary: {
				usedPercent: 100,
				windowMinutes: 10080,
				resetAtMs: now + 120_000,
			},
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			message: string;
			accountIndex: number;
			reason: string;
			probeErrors?: string[];
		};
		expect(payload.message).toContain("Already on best account");
		expect(payload.accountIndex).toBe(1);
		expect(payload.reason.toLowerCase()).toContain("shortest wait");
		expect(payload.probeErrors).toBeUndefined();
	});

	it("prints live probe notes when best live probes fail", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					accessToken: "access-best",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockRejectedValueOnce(
			new Error("network timeout"),
		);
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--live"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Already on best account 1"),
			),
		).toBe(true);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Live check notes (1)"),
			),
		).toBe(true);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("network timeout"),
			),
		).toBe(true);
	});

	it("prints the friendly codex-unavailable note instead of raw probe detail", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					accessToken: "access-best",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockRejectedValueOnce(
			new CodexUnavailableError(
				"The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.",
			),
		);
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "best", "--live"]);

		expect(exitCode).toBe(0);
		const lines = logSpy.mock.calls.map((call) => String(call[0]));
		expect(
			lines.some((l) => l.includes(CODEX_UNAVAILABLE_PROBE_NOTE_LITERAL)),
		).toBe(true);
		// the raw upstream error / JSON must not leak to the user
		expect(lines.join("\n")).not.toContain("is not supported when using Codex");
		expect(lines.join("\n")).not.toContain('"detail"');
	});

	it("reuses the queued refresh result across concurrent live best runs", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "best@example.com",
					accountId: "acc_best",
					refreshToken: "refresh-best",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValue({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValue(true);

		const refreshDeferred = createDeferred<{
			type: "success";
			access: string;
			refresh: string;
			expires: number;
			idToken: string;
		}>();
		const refreshNetworkMock = vi.fn(async () => refreshDeferred.promise);
		let inFlight:
			| Promise<{
					type: "success";
					access: string;
					refresh: string;
					expires: number;
					idToken: string;
			  }>
			| undefined;
		refreshQueueMocks.queuedRefresh.mockImplementation(async () => {
			if (!inFlight) {
				inFlight = refreshNetworkMock();
			}
			return inFlight;
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const firstRun = runCodexMultiAuthCli(["auth", "best", "--live", "--json"]);
		const secondRun = runCodexMultiAuthCli([
			"auth",
			"best",
			"--live",
			"--json",
		]);

		refreshDeferred.resolve({
			type: "success",
			access: "access-best-next",
			refresh: "refresh-best-next",
			expires: now + 3_600_000,
			idToken: "id-best-next",
		});

		const [firstExitCode, secondExitCode] = await Promise.all([
			firstRun,
			secondRun,
		]);

		expect(firstExitCode).toBe(0);
		expect(secondExitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(2);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(2);
		expect(refreshNetworkMock).toHaveBeenCalledTimes(1);
		expect(storageState.accounts[0]?.accessToken).toBe("access-best-next");
		expect(storageState.accounts[0]?.refreshToken).toBe("refresh-best-next");
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(2);
		for (const call of codexCliWriterMocks.setCodexCliActiveSelection.mock.calls) {
			expect(call[0]).toEqual(
				expect.objectContaining({
					accountId: "acc_test",
					email: "best@example.com",
					accessToken: "access-best-next",
					refreshToken: "refresh-best-next",
					expiresAt: now + 3_600_000,
					idToken: "id-best-next",
				}),
			);
		}
		expect(logSpy.mock.calls).toHaveLength(2);
		for (const call of logSpy.mock.calls) {
			const payload = JSON.parse(String(call[0])) as {
				message: string;
				accountIndex: number;
				reason: string;
			};
			expect(payload.message).toContain("Already on best account");
			expect(payload.accountIndex).toBe(1);
			expect(typeof payload.reason).toBe("string");
		}
	});

	it("keeps local switch active when Codex auth sync fails", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(false);
		const warnSpy = silenceConsole("warn");
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "switch", "1"]);
		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("Codex auth sync did not complete"),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switched to account 1"),
		);
	});

	it("refreshes token pair during switch without downgrading an org-selected workspace binding", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-a-next" ? "token-personal" : "workspace-alpha",
		);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-a-next",
			refresh: "refresh-a-next",
			expires: now + 3_600_000,
			idToken: "id-a-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "switch", "1"]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{ accountId?: string; accountIdSource?: string }>;
		};
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accountIdSource: "org",
			}),
		);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accessToken: "access-a-next",
				refreshToken: "refresh-a-next",
				expiresAt: now + 3_600_000,
				idToken: "id-a-next",
			}),
		);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("warns on switch validation refresh failure and keeps local active index", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "http_error",
			statusCode: 401,
			message: "refresh revoked",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(false);
		const warnSpy = silenceConsole("warn");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "switch", "1"]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switch validation refresh failed"),
		);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("Codex auth sync did not complete"),
		);
	});

	it("autoSyncActiveAccountToCodex syncs active account without refresh when access is valid", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const { autoSyncActiveAccountToCodex } = await import(
			"../lib/codex-manager.js"
		);
		const synced = await autoSyncActiveAccountToCodex();

		expect(synced).toBe(true);
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_a",
				email: "a@example.com",
				accessToken: "access-a",
				refreshToken: "refresh-a",
			}),
		);
	});

	it("autoSyncActiveAccountToCodex refreshes missing access token while preserving org-selected workspace binding", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-a-next" ? "token-personal" : "workspace-alpha",
		);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-a-next",
			refresh: "refresh-a-next",
			expires: now + 3_600_000,
			idToken: "id-a-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const { autoSyncActiveAccountToCodex } = await import(
			"../lib/codex-manager.js"
		);
		const synced = await autoSyncActiveAccountToCodex();

		expect(synced).toBe(true);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{ accountId?: string; accountIdSource?: string }>;
		};
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accountIdSource: "org",
			}),
		);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "workspace-alpha",
				accessToken: "access-a-next",
				refreshToken: "refresh-a-next",
				expiresAt: now + 3_600_000,
				idToken: "id-a-next",
			}),
		);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("autoSyncActiveAccountToCodex preserves concurrent storage updates during refresh sync", async () => {
		const now = Date.now();
		storageMocks.loadAccounts
			.mockResolvedValueOnce({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [
					{
						email: "a@example.com",
						accountId: "workspace-alpha",
						accountIdSource: "org",
						refreshToken: "refresh-a",
						addedAt: now - 1_000,
						lastUsed: now - 1_000,
						enabled: true,
					},
				],
			})
			.mockResolvedValueOnce({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [
					{
						email: "a@example.com",
						accountId: "workspace-alpha",
						accountIdSource: "org",
						refreshToken: "refresh-a",
						addedAt: now - 1_000,
						lastUsed: now - 1_000,
						enabled: true,
					},
					{
						email: "b@example.com",
						accountId: "workspace-beta",
						accountIdSource: "org",
						refreshToken: "refresh-b",
						accessToken: "access-b",
						expiresAt: now + 7_200_000,
						addedAt: now - 2_000,
						lastUsed: now - 2_000,
						enabled: true,
					},
				],
			});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) =>
			accessToken === "access-a-next" ? "token-personal" : "workspace-alpha",
		);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-a-next",
			refresh: "refresh-a-next",
			expires: now + 3_600_000,
			idToken: "id-a-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const { autoSyncActiveAccountToCodex } = await import(
			"../lib/codex-manager.js"
		);
		const synced = await autoSyncActiveAccountToCodex();

		expect(synced).toBe(true);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		const savedStorage = storageMocks.saveAccounts.mock.calls.at(-1)?.[0] as {
			accounts: Array<{ refreshToken?: string; accountId?: string }>;
		};
		expect(savedStorage.accounts).toHaveLength(2);
		expect(savedStorage.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "workspace-alpha",
				refreshToken: "refresh-a-next",
			}),
		);
		expect(savedStorage.accounts[1]).toEqual(
			expect.objectContaining({
				accountId: "workspace-beta",
				refreshToken: "refresh-b",
			}),
		);
		extractAccountIdMock.mockImplementation(() => "acc_test");
	});

	it("autoSyncActiveAccountToCodex skips stale Codex sync when refresh fails", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "stale@example.com",
					accountId: "workspace-stale",
					accountIdSource: "org",
					refreshToken: "refresh-stale",
					accessToken: "access-stale",
					expiresAt: now - 60_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "http_error",
			statusCode: 401,
			message: "refresh expired",
		});

		const { autoSyncActiveAccountToCodex } = await import(
			"../lib/codex-manager.js"
		);
		const synced = await autoSyncActiveAccountToCodex();

		expect(synced).toBe(false);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
	});

	it("keeps auth login menu open after switch until user cancels", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					email: "b@example.com",
					accountId: "acc_b",
					refreshToken: "refresh-b",
					accessToken: "access-b",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValue(true);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "manage", switchAccountIndex: 1 })
			.mockResolvedValueOnce({ mode: "cancel" });
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(2);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Switched to account 2"),
		);
		expect(logSpy).toHaveBeenCalledWith("Cancelled.");
	});

	it("marks newly added login account active so smart sort reflects it immediately", async () => {
		const now = Date.now();
		let storageState: {
			version: number;
			activeIndex: number;
			activeIndexByFamily: { codex: number };
			accounts: Array<{
				email: string;
				accountId: string;
				refreshToken: string;
				accessToken: string;
				expiresAt: number;
				addedAt: number;
				lastUsed: number;
				enabled: boolean;
			}>;
		} = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "old@example.com",
					accountId: "acc_old",
					refreshToken: "refresh-old",
					accessToken: "access-old",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "add" })
			.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		const createAuthorizationFlowMock = vi.mocked(
			authModule.createAuthorizationFlow,
		);
		const exchangeAuthorizationCodeMock = vi.mocked(
			authModule.exchangeAuthorizationCode,
		);
		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");
		const startLocalOAuthServerMock = vi.mocked(
			serverModule.startLocalOAuthServer,
		);

		const flow: Awaited<ReturnType<typeof authModule.createAuthorizationFlow>> =
			{
				pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
				state: "oauth-state",
				url: "https://auth.openai.com/mock",
			};
		createAuthorizationFlowMock.mockResolvedValue(flow);
		const oauthResult: Awaited<
			ReturnType<typeof authModule.exchangeAuthorizationCode>
		> = {
			type: "success",
			access: "access-new",
			refresh: "refresh-new",
			expires: now + 7_200_000,
			idToken: "id-token-new",
			multiAccount: true,
		};
		exchangeAuthorizationCodeMock.mockResolvedValue(oauthResult);
		openBrowserUrlMock.mockReturnValue(true);
		const oauthServer: Awaited<
			ReturnType<typeof serverModule.startLocalOAuthServer>
		> = {
			ready: true,
			waitForCode: vi.fn(async () => ({ code: "oauth-code" })),
			close: vi.fn(),
		};
		startLocalOAuthServerMock.mockResolvedValue(oauthServer);
		const logSpy = silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		const renderedLogs = logSpy.mock.calls.flat().map((entry) => String(entry));

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageState.accounts).toHaveLength(2);
		expect(storageState.activeIndex).toBe(1);
		expect(storageState.activeIndexByFamily.codex).toBe(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		expect(renderedLogs).toContain("Next steps:");
		expect(renderedLogs).toContain(
			"  codex-multi-auth status  Check that the wrapper is active.",
		);
		expect(renderedLogs).toContain(
			"  codex-multi-auth check   Confirm your saved accounts look healthy.",
		);
		expect(renderedLogs).toContain(
			"  codex-multi-auth list    Review saved accounts before switching.",
		);
		logSpy.mockRestore();
	});

	it("supports --manual login without launching a browser", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-manual",
			refresh: "refresh-manual",
			expires: now + 7_200_000,
			idToken: "id-token-manual",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");
		const waitForCodeMock = vi.fn(async () => ({ code: "oauth-code" }));
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: waitForCodeMock,
			close: vi.fn(),
		});
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);
		const logSpy = silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);
		const renderedLogs = logSpy.mock.calls.flat().map((entry) => String(entry));

		expect(exitCode).toBe(0);
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(waitForCodeMock).not.toHaveBeenCalled();
		expect(
			renderedLogs.some((entry) => entry.includes("Manual mode active")),
		).toBe(true);
		expect(
			renderedLogs.some((entry) => entry.includes("No callback received")),
		).toBe(false);
		expect(storageState.accounts).toHaveLength(1);
	});

	it.each([
		{ label: "non-TTY", interactive: false },
		{ label: "TTY", interactive: true },
	])(
		"supports $label --device-auth without browser or local callback",
		async ({ interactive }) => {
			setInteractiveTTY(interactive);
			const now = Date.now();
			let storageState = {
				version: 3 as const,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [] as Array<Record<string, unknown>>,
			};
			storageMocks.loadAccounts.mockImplementation(async () =>
				structuredClone(storageState),
			);
			storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
				storageState = structuredClone(nextStorage);
			});
			promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
			promptAddAnotherAccountMock.mockResolvedValue(false);

			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							device_auth_id: "device-auth-1",
							user_code: "ABCD-1234",
							interval: "1",
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
				)
				.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							authorization_code: "authorization-code",
							code_verifier: "code-verifier",
							code_challenge: "code-challenge",
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
				);
			vi.stubGlobal("fetch", fetchMock);

			const authModule = await import("../lib/auth/auth.js");
			vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
				type: "success",
				access: "access-device",
				refresh: "refresh-device",
				expires: now + 7_200_000,
				idToken: "id-token-device",
				multiAccount: true,
			});

			const browserModule = await import("../lib/auth/browser.js");
			const serverModule = await import("../lib/auth/server.js");
			const logSpy = silenceConsole("log");

			const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
			const exitCode = await runCodexMultiAuthCli([
				"auth",
				"login",
				"--device-auth",
			]);
			const renderedLogs = logSpy.mock.calls
				.flat()
				.map((entry) => String(entry));

			expect(exitCode).toBe(0);
			expect(renderedLogs).toContain("Device auth login");
			expect(renderedLogs).toContain(
				"Open: https://auth.openai.com/codex/device",
			);
			expect(renderedLogs).toContain("Code: ABCD-1234");
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(fetchMock).toHaveBeenNthCalledWith(
				1,
				"https://auth.openai.com/api/accounts/deviceauth/usercode",
				expect.objectContaining({
					method: "POST",
					body: JSON.stringify({
						client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
					}),
				}),
			);
			expect(fetchMock).toHaveBeenNthCalledWith(
				2,
				"https://auth.openai.com/api/accounts/deviceauth/token",
				expect.objectContaining({
					method: "POST",
					body: JSON.stringify({
						device_auth_id: "device-auth-1",
						user_code: "ABCD-1234",
					}),
				}),
			);
			expect(browserModule.openBrowserUrl).not.toHaveBeenCalled();
			expect(
				vi.mocked(serverModule.startLocalOAuthServer),
			).not.toHaveBeenCalled();
			expect(promptQuestionMock).not.toHaveBeenCalled();
			expect(authModule.exchangeAuthorizationCode).toHaveBeenCalledWith(
				"authorization-code",
				"code-verifier",
				"https://auth.openai.com/deviceauth/callback",
			);
			expect(storageState.accounts).toHaveLength(1);
			expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		},
	);

	it("bypasses the accounts dashboard when --device-auth is set with existing accounts", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "existing-1",
					email: "existing@example.com",
					accessToken: "existing-access",
					refreshToken: "existing-refresh",
					expiresAt: now + 3_600_000,
				},
			] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_auth_id: "device-auth-2",
						user_code: "EFGH-5678",
						interval: "1",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						authorization_code: "authorization-code-2",
						code_verifier: "code-verifier-2",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-device-2",
			refresh: "refresh-device-2",
			expires: now + 7_200_000,
			idToken: "id-token-device-2",
			multiAccount: true,
		});
		const logSpy = silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"login",
			"--device-auth",
		]);
		const renderedLogs = logSpy.mock.calls.flat().map((entry) => String(entry));

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(renderedLogs).toContain("Device auth login");
		expect(renderedLogs).toContain("Code: EFGH-5678");
		expect(storageState.accounts).toHaveLength(2);
	});

	it("bypasses the accounts dashboard when --manual is set with existing accounts", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "existing-1",
					email: "existing@example.com",
					accessToken: "existing-access",
					refreshToken: "existing-refresh",
					expiresAt: now + 3_600_000,
				},
			] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-manual-2",
			refresh: "refresh-manual-2",
			expires: now + 7_200_000,
			idToken: "id-token-manual-2",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");
		const waitForCodeMock = vi.fn(async () => ({ code: "oauth-code" }));
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: waitForCodeMock,
			close: vi.fn(),
		});
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);
		silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(2);
	});

	it("exits cleanly when --device-auth is cancelled with existing accounts", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		const storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "existing-1",
					email: "existing@example.com",
					accessToken: "existing-access",
					refreshToken: "existing-refresh",
					expiresAt: now + 3_600_000,
				},
			] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);

		// Returning a 4xx that maps to a cancellation message ensures
		// runSignInFlow yields an isOAuthCancellation result. The fetch is
		// mocked once: a second invocation would mean we re-entered the
		// device-auth flow after cancel, which is the regression we guard.
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response("user cancelled the request", { status: 400 }),
			);
		vi.stubGlobal("fetch", fetchMock);
		silenceConsole("log");
		silenceConsole("error");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"login",
			"--device-auth",
		]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
	});

	it("exits cleanly when --device-auth fills the account pool to MAX_ACCOUNTS", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		// Seed one account short of the cap so a single successful device-auth
		// trips the MAX_ACCOUNTS branch. With explicit-mode dashboard bypass,
		// the previous behavior fell out of the inner loop and re-entered
		// loginFlow, silently starting another device-auth session.
		const seedAccountCount = 19;
		const seedAccounts = Array.from(
			{ length: seedAccountCount },
			(_, i) => ({
				accountId: `existing-${i}`,
				email: `existing-${i}@example.com`,
				accessToken: `existing-access-${i}`,
				refreshToken: `existing-refresh-${i}`,
				expiresAt: now + 3_600_000,
			}),
		);
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: seedAccounts as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		// If the test reached this prompt it would mean the cap branch fell
		// through; failing fast here pins the regression.
		promptAddAnotherAccountMock.mockImplementation(() => {
			throw new Error("promptAddAnotherAccount should not run at the cap");
		});

		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_auth_id: "device-auth-cap",
						user_code: "CAPN-0001",
						interval: "1",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						authorization_code: "authorization-code-cap",
						code_verifier: "code-verifier-cap",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-cap",
			refresh: "refresh-cap",
			expires: now + 7_200_000,
			idToken: "id-token-cap",
			multiAccount: true,
		});
		const logSpy = silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"login",
			"--device-auth",
		]);
		const renderedLogs = logSpy.mock.calls.flat().map((entry) => String(entry));

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(promptAddAnotherAccountMock).not.toHaveBeenCalled();
		expect(
			renderedLogs.some((entry) =>
				entry.startsWith("Reached maximum account limit"),
			),
		).toBe(true);
		// Single device-auth session: usercode + token. A second iteration
		// would push the call count higher.
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(storageState.accounts).toHaveLength(20);
	});

	it("returns a clear failure when --device-auth polling reaches server expiry", async () => {
		setInteractiveTTY(false);
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [],
		});
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_auth_id: "device-auth-expired",
						user_code: "ABCD-1234",
						interval: "1",
						expires_at: new Date(Date.now() - 1_000).toISOString(),
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(new Response("", { status: 403 }));
		vi.stubGlobal("fetch", fetchMock);
		const logSpy = silenceConsole("log");
		const errorSpy = silenceConsole("error");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"login",
			"--device-auth",
		]);

		expect(exitCode).toBe(1);
		expect(logSpy).toHaveBeenCalledWith("Device auth login");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(errorSpy).toHaveBeenCalledWith(
			"Login failed: Device auth timed out after 1 second",
		);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
	});

	it("honors Retry-After during --device-auth polling before persisting login", async () => {
		vi.useFakeTimers();
		try {
			setInteractiveTTY(false);
			const now = Date.now();
			let storageState = {
				version: 3 as const,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [] as Array<Record<string, unknown>>,
			};
			storageMocks.loadAccounts.mockImplementation(async () =>
				structuredClone(storageState),
			);
			storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
				storageState = structuredClone(nextStorage);
			});
			promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
			promptAddAnotherAccountMock.mockResolvedValue(false);
			let resolveSecondPollStarted: () => void = () => undefined;
			const secondPollStarted = new Promise<void>((resolve) => {
				resolveSecondPollStarted = resolve;
			});
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							device_auth_id: "device-auth-retry-after",
							user_code: "ABCD-1234",
							interval: "1",
							expires_at: new Date(now + 60_000).toISOString(),
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
				)
				.mockImplementationOnce(async () => {
					resolveSecondPollStarted();
					return new Response("", {
						status: 429,
						headers: { "Retry-After": "1" },
					});
				})
				.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							authorization_code: "authorization-code",
							code_verifier: "code-verifier",
							code_challenge: "code-challenge",
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
				);
			vi.stubGlobal("fetch", fetchMock);

			const authModule = await import("../lib/auth/auth.js");
			vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
				type: "success",
				access: "access-device",
				refresh: "refresh-device",
				expires: now + 7_200_000,
				idToken: "id-token-device",
				multiAccount: true,
			});
			silenceConsole("log");

			const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
			const exitCodePromise = runCodexMultiAuthCli([
				"auth",
				"login",
				"--device-auth",
			]);

			await secondPollStarted;
			expect(fetchMock).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1_000);
			const exitCode = await exitCodePromise;

			expect(exitCode).toBe(0);
			expect(fetchMock).toHaveBeenCalledTimes(3);
			expect(authModule.exchangeAuthorizationCode).toHaveBeenCalledWith(
				"authorization-code",
				"code-verifier",
				"https://auth.openai.com/deviceauth/callback",
			);
			expect(storageState.accounts).toHaveLength(1);
			expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("restores the latest named backup from onboarding when no accounts exist", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		let storageState: {
			version: 3;
			activeIndex: number;
			activeIndexByFamily: { codex: number };
			accounts: Array<{
				email: string;
				accountId: string;
				refreshToken: string;
				accessToken: string;
				expiresAt: number;
				addedAt: number;
				lastUsed: number;
				enabled: boolean;
			}>;
		} | null = null;
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 1 },
			accounts: [
				{
					email: "first@example.com",
					accountId: "acc_first",
					refreshToken: "refresh-first",
					accessToken: "access-first",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "restored@example.com",
					accountId: "acc_restored",
					refreshToken: "refresh-restored",
					accessToken: "access-restored",
					expiresAt: now + 7_200_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/last-good.json",
				fileName: "last-good.json",
				accountCount: 2,
				mtimeMs: now,
			},
			{
				path: "/mock/backups/older.json",
				fileName: "older.json",
				accountCount: 1,
				mtimeMs: now - 60_000,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest");
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const logSpy = silenceConsole("log");
		const localeSpy = vi
			.spyOn(Date.prototype, "toLocaleString")
			.mockReturnValue("Localized Saved Time");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

			expect(exitCode).toBe(0);
			expect(storageMocks.getNamedBackups).toHaveBeenCalled();
			const signInItems = uiMocks.select.mock.calls[0]?.[0] as Array<{
				label: string;
				kind?: string;
				hint?: string;
			}>;
			expect(signInItems.map((item) => item.label)).toContain(
				"Recover saved accounts",
			);
			expect(
				signInItems.find((item) => item.label === "Recover saved accounts")
					?.kind,
			).toBe("heading");
			expect(
				signInItems.find((item) => item.label === "Restore Saved Backup")?.hint,
			).toBe("last-good.json | 2 accounts | saved Localized Saved Time");
			expect(localeSpy).toHaveBeenCalledWith(undefined, {
				month: "short",
				day: "numeric",
				year: "numeric",
				hour: "numeric",
				minute: "2-digit",
			});
			expect(storageMocks.restoreAccountsFromBackup).toHaveBeenCalledWith(
				"/mock/backups/last-good.json",
				{ persist: false },
			);
			expect(uiMocks.confirm).toHaveBeenCalledWith(
				"Load last-good.json (2 accounts)?",
			);
			expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
			expect(storageMocks.saveAccounts.mock.calls[0]?.[0]).toEqual(
				expect.objectContaining({
					activeIndex: 1,
					activeIndexByFamily: { codex: 1 },
					accounts: expect.arrayContaining([
						expect.objectContaining({
							accountId: "acc_restored",
							lastSwitchReason: "restore",
						}),
					]),
				}),
			);
			expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
				expect.objectContaining({
					accountId: "acc_restored",
					email: "restored@example.com",
				}),
			);
			expect(logSpy).toHaveBeenCalledWith(
				"Loaded last-good.json (2 accounts).",
			);
			expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
		} finally {
			localeSpy.mockRestore();
		}
	});

	it("returns to onboarding when restore mode is back", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/latest.json",
				fileName: "latest.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("back")
			.mockResolvedValueOnce("cancel");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.restoreAccountsFromBackup).not.toHaveBeenCalled();
		expect(uiMocks.confirm).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(promptLoginModeMock).not.toHaveBeenCalled();
	});

	it("returns to the onboarding menu when the manual backup picker is backed out", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups
			.mockResolvedValueOnce([
				{
					path: "/mock/backups/latest.json",
					fileName: "latest.json",
					accountCount: 4,
					mtimeMs: now,
				},
				{
					path: "/mock/backups/manual-choice.json",
					fileName: "manual-choice.json",
					accountCount: 1,
					mtimeMs: now - 60_000,
				},
			])
			.mockResolvedValueOnce([
				{
					path: "/mock/backups/latest.json",
					fileName: "latest.json",
					accountCount: 4,
					mtimeMs: now,
				},
				{
					path: "/mock/backups/manual-choice.json",
					fileName: "manual-choice.json",
					accountCount: 1,
					mtimeMs: now - 60_000,
				},
			]);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("manual")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("cancel");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.restoreAccountsFromBackup).not.toHaveBeenCalled();
		expect(uiMocks.confirm).not.toHaveBeenCalledWith(
			"Load manual-choice.json (1 account)?",
		);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(promptLoginModeMock).not.toHaveBeenCalled();
	});

	it("refreshes the manual backup picker list when onboarding restore is reopened", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups
			.mockResolvedValueOnce([
				{
					path: "/mock/backups/latest.json",
					fileName: "latest.json",
					accountCount: 4,
					mtimeMs: now,
				},
				{
					path: "/mock/backups/old-manual.json",
					fileName: "old-manual.json",
					accountCount: 1,
					mtimeMs: now - 60_000,
				},
			])
			.mockResolvedValueOnce([
				{
					path: "/mock/backups/replacement.json",
					fileName: "replacement.json",
					accountCount: 2,
					mtimeMs: now + 60_000,
				},
			])
			.mockResolvedValueOnce([
				{
					path: "/mock/backups/replacement.json",
					fileName: "replacement.json",
					accountCount: 2,
					mtimeMs: now + 60_000,
				},
			]);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("manual")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("manual")
			.mockResolvedValueOnce({
				path: "/mock/backups/replacement.json",
				fileName: "replacement.json",
				accountCount: 2,
				mtimeMs: now + 60_000,
			})
			.mockResolvedValueOnce("cancel");
		uiMocks.confirm.mockResolvedValueOnce(false);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.getNamedBackups).toHaveBeenCalledTimes(3);
		const firstManualPickerItems = uiMocks.select.mock.calls[2]?.[0] as Array<{
			label: string;
		}>;
		const secondManualPickerItems = uiMocks.select.mock.calls[5]?.[0] as Array<{
			label: string;
		}>;
		expect(firstManualPickerItems.map((item) => item.label)).toEqual([
			"latest.json",
			"old-manual.json",
			expect.any(String),
		]);
		expect(secondManualPickerItems.map((item) => item.label)).toEqual([
			"replacement.json",
			expect.any(String),
		]);
		expect(storageMocks.restoreAccountsFromBackup).not.toHaveBeenCalled();
		expect(uiMocks.confirm).toHaveBeenCalledWith(
			"Load replacement.json (2 accounts)?",
		);
	});

	it("does not offer backup restore on onboarding when accounts already exist", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts
			.mockResolvedValueOnce({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [
					{
						email: "existing@example.com",
						accountId: "acc_existing",
						refreshToken: "refresh-existing",
						accessToken: "access-existing",
						expiresAt: now + 3_600_000,
						addedAt: now - 5_000,
						lastUsed: now - 5_000,
						enabled: true,
					},
				],
			})
			.mockResolvedValue({
				version: 3,
				activeIndex: 0,
				activeIndexByFamily: { codex: 0 },
				accounts: [
					{
						email: "existing@example.com",
						accountId: "acc_existing",
						refreshToken: "refresh-existing",
						accessToken: "access-existing",
						expiresAt: now + 3_600_000,
						addedAt: now - 5_000,
						lastUsed: now - 5_000,
						enabled: true,
					},
				],
			});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
		expect(storageMocks.getNamedBackups).not.toHaveBeenCalled();
	});

	it("warns and falls back to normal sign-in when backup discovery fails in an empty pool", async () => {
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups.mockRejectedValueOnce(
			makeErrnoError("backups directory is locked", "EPERM"),
		);
		uiMocks.select.mockResolvedValueOnce("cancel");
		const warnSpy = silenceConsole("warn");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.getNamedBackups).toHaveBeenCalledTimes(1);
		const signInItems = uiMocks.select.mock.calls[0]?.[0] as Array<{
			label: string;
			value?: string;
		}>;
		expect(signInItems.some((item) => item.value === "browser")).toBe(true);
		expect(signInItems.some((item) => item.value === "manual")).toBe(true);
		expect(signInItems.some((item) => item.value === "restore-backup")).toBe(
			false,
		);
		const signInOptions = uiMocks.select.mock.calls[0]?.[1] as {
			subtitle?: string;
		};
		expect(signInOptions.subtitle).toContain(
			"Named backup discovery failed. Continuing with browser or manual sign-in only.",
		);
		expect(loggerDebugMock).toHaveBeenCalledWith(
			"getNamedBackups failed, skipping restore option",
			{ code: "EPERM", error: "backups directory is locked" },
		);
		expect(warnSpy).toHaveBeenCalledWith(
			"Named backup discovery failed. Continuing with browser or manual sign-in only.",
		);
	});

	it("keeps the restored pool when Codex sync returns false", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		let storageState: {
			version: 3;
			activeIndex: number;
			activeIndexByFamily: { codex: number };
			accounts: Array<{
				email: string;
				accountId: string;
				refreshToken: string;
				accessToken: string;
				expiresAt: number;
				addedAt: number;
				lastUsed: number;
				enabled: boolean;
			}>;
		} | null = null;
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "warn@example.com",
					accountId: "acc_warn",
					refreshToken: "refresh-warn",
					accessToken: "access-warn",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/warn.json",
				fileName: "warn.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(false);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest");
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.restoreAccountsFromBackup).toHaveBeenCalledWith(
			"/mock/backups/warn.json",
			{ persist: false },
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_warn",
				email: "warn@example.com",
			}),
		);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Codex auth sync did not complete"),
		);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
		expect(uiMocks.select).toHaveBeenCalledTimes(2);
	});

	it("keeps the session alive when interactive backup restore fails with EBUSY", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "C:/mock/backups/locked.json",
				fileName: "locked.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		const busyError = new Error("File is busy") as NodeJS.ErrnoException;
		busyError.code = "EBUSY";
		storageMocks.restoreAccountsFromBackup.mockRejectedValueOnce(busyError);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest")
			.mockResolvedValueOnce("cancel");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.restoreAccountsFromBackup).toHaveBeenCalledWith(
			"C:/mock/backups/locked.json",
			{ persist: false },
		);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(uiMocks.select).toHaveBeenCalledTimes(3);
		expect(errorSpy).toHaveBeenCalledWith(
			"Backup restore failed: File is busy",
		);
	});

	it("prints the storage hint only once when restore fails with StorageError", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/locked.json",
				fileName: "locked.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		const storageModule = await import("../lib/storage.js");
		const busyError = new storageModule.StorageError(
			"File is busy",
			"EBUSY",
			"/mock/backups/locked.json",
			"File is locked",
		);
		storageMocks.restoreAccountsFromBackup.mockRejectedValueOnce(busyError);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest")
			.mockResolvedValueOnce("cancel");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledWith(
			storageModule.formatStorageErrorHint(
				busyError,
				"/mock/backups/locked.json",
			),
		);
	});

	it("keeps onboarding in the empty-pool flow when restore persistence fails before any storage is written", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "restored-after-error@example.com",
					accountId: "acc_restored_after_error",
					refreshToken: "refresh-restored-after-error",
					accessToken: "access-restored-after-error",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/persisted.json",
				fileName: "persisted.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		storageMocks.saveAccounts.mockRejectedValueOnce(
			new Error("save selected account failed"),
		);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest")
			.mockResolvedValueOnce("cancel");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.restoreAccountsFromBackup).toHaveBeenCalledWith(
			"/mock/backups/persisted.json",
			{ persist: false },
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(promptLoginModeMock).not.toHaveBeenCalled();
		expect(uiMocks.select).toHaveBeenCalledTimes(3);
		expect(errorSpy).toHaveBeenCalledWith(
			"Backup restore failed: save selected account failed",
		);
	});

	it("returns to the existing-account menu when restore fails after storage is already written", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "persisted-after-error@example.com",
					accountId: "acc_persisted_after_error",
					refreshToken: "refresh-persisted-after-error",
					accessToken: "access-persisted-after-error",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		let storageState: typeof restoredStorage | null = null;
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementationOnce(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
			throw new Error("save selected account failed");
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/persisted-after-error.json",
				fileName: "persisted-after-error.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest");
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
		expect(uiMocks.select).toHaveBeenCalledTimes(2);
		expect(errorSpy).toHaveBeenCalledWith(
			"Backup restore failed: save selected account failed",
		);
	});

	it("does not restore the latest backup when confirmation is declined", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValueOnce(null).mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/latest.json",
				fileName: "latest.json",
				accountCount: 2,
				mtimeMs: now,
			},
		]);
		uiMocks.confirm.mockResolvedValueOnce(false);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest")
			.mockResolvedValueOnce("cancel");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(uiMocks.confirm).toHaveBeenCalledWith("Load latest.json (2 accounts)?");
		expect(storageMocks.restoreAccountsFromBackup).not.toHaveBeenCalled();
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
	});

	it("does not restore a manually chosen backup when confirmation is declined", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockResolvedValueOnce(null).mockResolvedValue(null);
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/manual-choice.json",
				fileName: "manual-choice.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		uiMocks.confirm.mockResolvedValueOnce(false);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("manual")
			.mockResolvedValueOnce({
				path: "/mock/backups/manual-choice.json",
				fileName: "manual-choice.json",
				accountCount: 1,
				mtimeMs: now,
			})
			.mockResolvedValueOnce("cancel");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(uiMocks.confirm).toHaveBeenCalledWith(
			"Load manual-choice.json (1 account)?",
		);
		expect(storageMocks.restoreAccountsFromBackup).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
	});

	it("keeps manual refresh available from the existing-account menu", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "refresh@example.com",
					accountId: "acc_refresh",
					refreshToken: "refresh-old",
					accessToken: "access-old",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "manage", refreshAccountIndex: 0 })
			.mockResolvedValueOnce({ mode: "cancel" });
		uiMocks.select.mockResolvedValueOnce("manual");

		const authModule = await import("../lib/auth/auth.js");
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountId).mockReturnValueOnce("acc_refresh");
		vi.mocked(accountsModule.extractAccountEmail).mockReturnValueOnce(
			"refresh@example.com",
		);
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-manual-choice",
			refresh: "refresh-manual-choice",
			expires: now + 7_200_000,
			idToken: "id-token-manual-choice",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");
		const waitForCodeMock = vi.fn(async () => ({ code: "oauth-code" }));
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: waitForCodeMock,
			close: vi.fn(),
		});
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);
		const logSpy = silenceConsole("log");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		const renderedLogs = logSpy.mock.calls.flat().map((entry) => String(entry));

		expect(exitCode).toBe(0);
		expect(uiMocks.select).toHaveBeenCalled();
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(waitForCodeMock).not.toHaveBeenCalled();
		const signInItems = uiMocks.select.mock.calls[0]?.[0] as Array<{
			label: string;
			value?: string;
		}>;
		expect(signInItems.some((item) => item.value === "manual")).toBe(true);
		expect(
			renderedLogs.some((entry) => entry.includes("Manual mode active")),
		).toBe(true);
		expect(
			renderedLogs.some((entry) => entry.includes("No callback received")),
		).toBe(false);
		expect(logSpy).toHaveBeenCalledWith("Refreshed account 1.");
	});

	it("falls back to pasted callback input when browser launch is suppressed", async () => {
		setInteractiveTTY(true);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);
		uiMocks.select.mockResolvedValueOnce("browser");
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-suppressed",
			refresh: "refresh-suppressed",
			expires: now + 7_200_000,
			idToken: "id-token-suppressed",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		vi.mocked(browserModule.isBrowserLaunchSuppressed).mockReturnValueOnce(
			true,
		);
		const serverModule = await import("../lib/auth/server.js");
		const startLocalOAuthServerMock = vi.mocked(
			serverModule.startLocalOAuthServer,
		);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalled();
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(startLocalOAuthServerMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(1);
	});

	it("accepts manual callback input in non-tty mode when --manual is set", async () => {
		setInteractiveTTY(false);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-stdin",
			refresh: "refresh-stdin",
			expires: now + 7_200_000,
			idToken: "id-token-stdin",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		expect(exitCode).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledWith("");
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(1);
	});

	it("rejects mismatched manual callback state in non-tty mode without persisting login", async () => {
		setInteractiveTTY(false);
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=wrong-state",
		);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		const exchangeAuthorizationCodeMock = vi.mocked(
			authModule.exchangeAuthorizationCode,
		);

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		// Regression for issue #512 follow-up: a state mismatch is a validation
		// failure, not a cancellation. It must exit non-zero and surface the real
		// error instead of silently printing "Cancelled." and exiting 0.
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("OAuth state mismatch"),
		);
		expect(promptQuestionMock).toHaveBeenCalledWith("");
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(exchangeAuthorizationCodeMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(0);
		errorSpy.mockRestore();
	});

	it("rejects a malformed manual callback URL in non-tty mode without persisting login", async () => {
		setInteractiveTTY(false);
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		// Callback URL is missing the `state` parameter entirely.
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code",
		);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		const exchangeAuthorizationCodeMock = vi.mocked(
			authModule.exchangeAuthorizationCode,
		);

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		// A malformed callback (missing code/state) is a validation failure, not a
		// cancellation: it must exit non-zero and surface the `callbackInvalid`
		// message — distinct from the state-mismatch wording — instead of
		// silently printing "Cancelled." (#512 follow-up).
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("missing the code or state parameter"),
		);
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(exchangeAuthorizationCodeMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(0);
		errorSpy.mockRestore();
	});

	it("skips manual callback prompting when stdin is already closed in non-tty mode", async () => {
		setInteractiveTTY(false);
		setOpenStdinState();
		Object.defineProperty(process.stdin, "readableEnded", {
			value: true,
			configurable: true,
		});
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		const exchangeAuthorizationCodeMock = vi.mocked(
			authModule.exchangeAuthorizationCode,
		);

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		expect(exitCode).toBe(0);
		expect(promptQuestionMock).not.toHaveBeenCalled();
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(exchangeAuthorizationCodeMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(0);
	});

	it("falls back to pasted manual input when Windows-style callback bind fails", async () => {
		setInteractiveTTY(false);
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptQuestionMock.mockResolvedValueOnce(
			"http://127.0.0.1:1455/auth/callback?code=oauth-code&state=oauth-state",
		);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-eacces",
			refresh: "refresh-eacces",
			expires: now + 7_200_000,
			idToken: "id-token-eacces",
			multiAccount: true,
		});

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		expect(exitCode).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledWith("");
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(1);
	});

	it("returns to the menu when stdin closes without input in non-tty manual mode", async () => {
		setInteractiveTTY(false);
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptQuestionMock.mockRejectedValueOnce(new Error("readline was closed"));

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		const exchangeAuthorizationCodeMock = vi.mocked(
			authModule.exchangeAuthorizationCode,
		);

		const browserModule = await import("../lib/auth/browser.js");
		const openBrowserUrlMock = vi.mocked(browserModule.openBrowserUrl);
		const serverModule = await import("../lib/auth/server.js");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login", "--manual"]);

		expect(exitCode).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledWith("");
		expect(openBrowserUrlMock).not.toHaveBeenCalled();
		expect(
			vi.mocked(serverModule.startLocalOAuthServer),
		).not.toHaveBeenCalled();
		expect(exchangeAuthorizationCodeMock).not.toHaveBeenCalled();
		expect(storageState.accounts).toHaveLength(0);
	});

	it("lets onboarding open a manual backup picker before restore", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "manual@example.com",
					accountId: "acc_manual",
					refreshToken: "refresh-manual",
					accessToken: "access-manual",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		let storageState: typeof restoredStorage | null = null;
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/latest.json",
				fileName: "latest.json",
				accountCount: 4,
				mtimeMs: now,
			},
			{
				path: "/mock/backups/manual-choice.json",
				fileName: "manual-choice.json",
				accountCount: 1,
				mtimeMs: now - 60_000,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("manual")
			.mockResolvedValueOnce({
				path: "/mock/backups/manual-choice.json",
				fileName: "manual-choice.json",
				accountCount: 1,
				mtimeMs: now - 60_000,
			});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.getNamedBackups).toHaveBeenCalledTimes(1);
		expect(storageMocks.restoreAccountsFromBackup).toHaveBeenCalledWith(
			"/mock/backups/manual-choice.json",
			{ persist: false },
		);
		expect(uiMocks.confirm).toHaveBeenCalledWith(
			"Load manual-choice.json (1 account)?",
		);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_manual",
				email: "manual@example.com",
			}),
		);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
	});

	it("realigns restored family routing when a backup carries a stale active index", async () => {
		const now = Date.now();
		setInteractiveTTY(true);
		const restoredStorage = {
			version: 3 as const,
			activeIndex: 99,
			activeIndexByFamily: { codex: 99 },
			accounts: [
				{
					email: "stale@example.com",
					accountId: "acc_stale",
					refreshToken: "refresh-stale",
					accessToken: "access-stale",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "selected@example.com",
					accountId: "acc_selected",
					refreshToken: "refresh-selected",
					accessToken: "access-selected",
					expiresAt: now + 7_200_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		let storageState: typeof restoredStorage | null = null;
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/stale-index.json",
				fileName: "stale-index.json",
				accountCount: 2,
				mtimeMs: now,
			},
		]);
		storageMocks.restoreAccountsFromBackup.mockResolvedValue(
			structuredClone(restoredStorage),
		);
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);
		uiMocks.select
			.mockResolvedValueOnce("restore-backup")
			.mockResolvedValueOnce("latest");
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageState).toMatchObject({
			activeIndex: 1,
			activeIndexByFamily: { codex: 1 },
		});
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_selected",
				email: "selected@example.com",
			}),
		);
	});

	it("clears the empty onboarding snapshot after adding the first account", async () => {
		const now = Date.now();
		let storageState: {
			version: 3;
			activeIndex: number;
			activeIndexByFamily: { codex: number };
			accounts: Array<{
				email?: string;
				accountId?: string;
				refreshToken: string;
				accessToken?: string;
				expiresAt?: number;
				addedAt: number;
				lastUsed: number;
				enabled?: boolean;
			}>;
		} | null = null;
		setInteractiveTTY(true);
		storageMocks.loadAccounts.mockImplementation(async () =>
			storageState == null ? null : structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		storageMocks.getNamedBackups.mockResolvedValue([
			{
				path: "/mock/backups/latest.json",
				fileName: "latest.json",
				accountCount: 1,
				mtimeMs: now,
			},
		]);
		uiMocks.select.mockResolvedValueOnce("browser").mockResolvedValueOnce("cancel");
		promptAddAnotherAccountMock.mockResolvedValueOnce(true);
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-added",
			refresh: "refresh-added",
			expires: now + 7_200_000,
			idToken: "id-token-added",
			multiAccount: true,
		});
		const browserModule = await import("../lib/auth/browser.js");
		vi.mocked(browserModule.openBrowserUrl).mockReturnValue(true);
		const serverModule = await import("../lib/auth/server.js");
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: vi.fn(async () => ({ code: "oauth-code" })),
			close: vi.fn(),
		});
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountEmail).mockImplementationOnce(
			() => "added@example.com",
		);
		vi.mocked(accountsModule.extractAccountId).mockImplementationOnce(
			() => "acc_added",
		);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.getNamedBackups).toHaveBeenCalledTimes(1);
		const firstSignInItems = uiMocks.select.mock.calls[0]?.[0] as Array<{
			label: string;
			value?: string;
		}>;
		const secondSignInItems = uiMocks.select.mock.calls[1]?.[0] as Array<{
			label: string;
			value?: string;
		}>;
		expect(
			firstSignInItems.some((item) => item.value === "restore-backup"),
		).toBe(true);
		expect(
			secondSignInItems.some((item) => item.value === "restore-backup"),
		).toBe(false);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(1);
	});
	it("preserves distinct same-email workspaces when oauth login reuses a refresh token", async () => {
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "user@example.com",
					accountId: "workspace-alpha",
					accountIdSource: "org",
					accountLabel: "Workspace Alpha [id:alpha]",
					refreshToken: "shared-refresh",
					accessToken: "access-alpha",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "add" })
			.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-beta",
			refresh: "shared-refresh",
			expires: now + 7_200_000,
			idToken: "id-token-beta",
			multiAccount: true,
		});
		const browserModule = await import("../lib/auth/browser.js");
		vi.mocked(browserModule.openBrowserUrl).mockReturnValue(true);
		const serverModule = await import("../lib/auth/server.js");
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: vi.fn(async () => ({ code: "oauth-code" })),
			close: vi.fn(),
		});
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountEmail).mockImplementationOnce(
			() => "user@example.com",
		);
		vi.mocked(accountsModule.getAccountIdCandidates).mockReturnValueOnce([
			{
				accountId: "workspace-beta",
				source: "org",
				label: "Workspace Beta [id:beta]",
			},
		]);
		vi.mocked(accountsModule.getAccountIdCandidates).mockReturnValueOnce([
			{
				accountId: "workspace-beta",
				source: "org",
				label: "Workspace Beta [id:beta]",
			},
		]);
		vi.mocked(accountsModule.selectBestAccountCandidate).mockImplementationOnce(
			(candidates) => candidates[0] ?? null,
		);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageState.accounts).toHaveLength(2);
		expect(
			storageState.accounts.map((account) => ({
				accountId: account.accountId,
				accountIdSource: account.accountIdSource,
				accountLabel: account.accountLabel,
				email: account.email,
				refreshToken: account.refreshToken,
			})),
		).toEqual([
			{
				accountId: "workspace-alpha",
				accountIdSource: "org",
				accountLabel: "Workspace Alpha [id:alpha]",
				email: "user@example.com",
				refreshToken: "shared-refresh",
			},
			{
				accountId: "workspace-beta",
				accountIdSource: "org",
				accountLabel: "Workspace Beta [id:beta]",
				email: "user@example.com",
				refreshToken: "shared-refresh",
			},
		]);
		expect(storageState.activeIndex).toBe(1);
		expect(storageState.activeIndexByFamily.codex).toBe(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
	});

	it("persists tracked workspaces when logging in with an explicit --org override (#512)", async () => {
		const now = Date.now();
		let storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [] as Array<Record<string, unknown>>,
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		// First login starts with an empty pool, so the dashboard menu is
		// skipped and sign-in runs directly. After the account is saved and the
		// user declines "add another", the flow re-enters with one account and
		// shows the menu — answer `cancel` there to exit.
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-org",
			refresh: "refresh-org",
			expires: now + 7_200_000,
			idToken: "id-token-org",
			multiAccount: true,
		});
		const browserModule = await import("../lib/auth/browser.js");
		vi.mocked(browserModule.openBrowserUrl).mockReturnValue(true);
		const serverModule = await import("../lib/auth/server.js");
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: vi.fn(async () => ({ code: "oauth-code" })),
			close: vi.fn(),
		});
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountEmail).mockImplementationOnce(
			() => "user@example.com",
		);
		// The token exposes two same-email orgs; the user pins the non-default
		// one via --org. Before the fix the override path returned early and
		// persisted workspaces: undefined, leaving `workspace <account>` unusable.
		vi.mocked(accountsModule.getAccountIdCandidates).mockReturnValueOnce([
			{
				accountId: "org-default",
				source: "org",
				label: "Default Workspace [id:efault]",
				isDefault: true,
			},
			{
				accountId: "org-personal",
				source: "org",
				label: "Personal Workspace [id:rsonal]",
			},
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"login",
			"--org",
			"org-personal",
		]);

		expect(exitCode).toBe(0);
		expect(storageState.accounts).toHaveLength(1);
		const saved = storageState.accounts[0];
		// The explicit binding is honored...
		expect(saved?.accountId).toBe("org-personal");
		expect(saved?.accountIdSource).toBe("manual");
		// ...and both workspaces are tracked so `workspace <account>` works.
		expect(
			(saved?.workspaces as Array<{ id: string }> | undefined)?.map(
				(workspace) => workspace.id,
			),
		).toEqual(["org-default", "org-personal"]);
	});

	it("updates a unique shared-accountId login when the email claim is missing", async () => {
		const now = Date.now();
		let storageState: {
			version: 3;
			activeIndex: number;
			activeIndexByFamily: Record<string, number>;
			accounts: Array<Record<string, unknown>>;
		} = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					accountId: "acc_test",
					refreshToken: "refresh-old",
					accessToken: "access-old",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "add" })
			.mockResolvedValueOnce({ mode: "cancel" });
		promptAddAnotherAccountMock.mockResolvedValue(false);

		const authModule = await import("../lib/auth/auth.js");
		const accountsModule = await import("../lib/accounts.js");
		const browserModule = await import("../lib/auth/browser.js");
		const serverModule = await import("../lib/auth/server.js");
		vi.mocked(accountsModule.extractAccountId).mockImplementation(
			() => "acc_test",
		);
		vi.mocked(authModule.createAuthorizationFlow).mockResolvedValueOnce({
			pkce: { challenge: "pkce-challenge", verifier: "pkce-verifier" },
			state: "oauth-state",
			url: "https://auth.openai.com/mock",
		});
		vi.mocked(authModule.exchangeAuthorizationCode).mockResolvedValueOnce({
			type: "success",
			access: "access-new",
			refresh: "refresh-new",
			expires: now + 7_200_000,
			idToken: undefined,
			multiAccount: true,
		});
		vi.mocked(browserModule.openBrowserUrl).mockReturnValue(true);
		vi.mocked(serverModule.startLocalOAuthServer).mockResolvedValueOnce({
			ready: true,
			waitForCode: vi.fn(async () => ({ code: "oauth-code" })),
			close: vi.fn(),
		});

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageState.accounts).toHaveLength(1);
		expect(storageState.accounts[0]).toEqual(
			expect.objectContaining({
				accountId: "acc_test",
				refreshToken: "refresh-new",
			}),
		);
		expect(storageState.activeIndex).toBe(0);
		expect(storageState.activeIndexByFamily.codex).toBe(0);
	});

	it("runs full refresh test from login menu deep-check mode", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "deep-check" })
			.mockResolvedValueOnce({ mode: "cancel" });
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-a-next",
			refresh: "refresh-a-next",
			expires: now + 7_200_000,
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(3);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("full refresh test"),
			),
		).toBe(true);
	});

	it("deep-check counts a refresh failure with a still-valid session as signed-in-only", async () => {
		// forceRefresh + liveProbe + queuedRefresh failure while the session token is
		// still usable must take the "refresh failed but works right now" path and
		// land in the live summary as "signed in only", not "need re-login".
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					// Unexpired access token => hasUsableAccessToken() true =>
					// sessionLikelyValid true.
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "deep-check" })
			.mockResolvedValueOnce({ mode: "cancel" });
		// Refresh fails transiently (NOT a hard/revoked failure) so the session
		// stays valid and the account is signed-in-only, not need-re-login.
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "error",
			reason: "network",
			message: "temporary network failure",
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
		// Per-account warning row.
		expect(output).toContain("refresh failed");
		expect(output).toContain("but this account still works right now");
		// Live summary: signed-in-only, not need-re-login.
		expect(output).toContain("signed in only");
		expect(output).not.toContain("1 need re-login");
	});

	it("runs quick check from login menu with live probe", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "check" })
			.mockResolvedValueOnce({ mode: "cancel" });
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(3);
		expect(refreshQueueMocks.queuedRefresh).not.toHaveBeenCalled();
	});

	it("runs verify-flagged from the login menu", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		storageMocks.loadFlaggedAccounts.mockResolvedValue({
			version: 1,
			accounts: [
				{
					refreshToken: "flagged-refresh",
					accountId: "acc_flagged",
					email: "flagged@example.com",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					flaggedAt: now - 5_000,
				},
			],
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "verify-flagged" })
			.mockResolvedValueOnce({ mode: "cancel" });
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "invalid_grant",
			message: "token expired",
		});
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(storageMocks.withAccountAndFlaggedStorageTransaction).toHaveBeenCalledTimes(
			1,
		);
		expect(storageMocks.saveFlaggedAccounts).toHaveBeenCalledTimes(1);
	});

	it("auto-refreshes cached limits on menu open", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: false,
			menuSortMode: "manual",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_a: {
					updatedAt: expect.any(Number),
					status: 200,
					model: DEFAULT_MODEL,
					planType: undefined,
					primary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
					secondary: {
						usedPercent: undefined,
						windowMinutes: undefined,
						resetAtMs: undefined,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("writes shared workspace quota cache entries by email without reusing bare accountId keys", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "beta@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: false,
			menuSortMode: "manual",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {},
			byEmail: {
				"alpha@example.com": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"beta@example.com": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 70,
						windowMinutes: 300,
						resetAtMs: now + 3_000,
					},
					secondary: {
						usedPercent: 40,
						windowMinutes: 10080,
						resetAtMs: now + 4_000,
					},
				},
			},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("writes multi-workspace quota cache entries by accountId when one email spans multiple workspaces", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "owner@example.com",
					accountId: "workspace-alpha",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					accountId: "workspace-beta",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: false,
			menuSortMode: "manual",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenNthCalledWith(1, {
			accountId: "workspace-alpha",
			accessToken: "access-alpha",
			model: DEFAULT_PROBE_MODEL,
		});
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenNthCalledWith(2, {
			accountId: "workspace-beta",
			accessToken: "access-beta",
			model: DEFAULT_PROBE_MODEL,
		});
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				"workspace-alpha": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"workspace-beta": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 70,
						windowMinutes: 300,
						resetAtMs: now + 3_000,
					},
					secondary: {
						usedPercent: 40,
						windowMinutes: 10080,
						resetAtMs: now + 4_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("skips live probe when same-email workspaces still lack stored accountIds", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "owner@example.com",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: false,
			menuSortMode: "manual",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"owner@example.com": {
					updatedAt: now - 5_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 99,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 99,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha") return "workspace-alpha";
			if (accessToken === "access-beta") return "workspace-beta";
			return "acc_test";
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

			expect(exitCode).toBe(0);
			expect(quotaProbeMocks.fetchCodexQuotaSnapshot).not.toHaveBeenCalled();
			expect(quotaCacheMocks.saveQuotaCache).not.toHaveBeenCalled();
		} finally {
			extractAccountIdMock.mockReset();
			extractAccountIdMock.mockImplementation(() => "acc_test");
		}
	});

	it("does not reuse email-scoped quota cache entries for mixed same-email accountId rows", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "owner@example.com",
					accountId: "workspace-alpha",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: false,
			menuSortMode: "manual",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"owner@example.com": {
					updatedAt: now - 5_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 99,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 99,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		extractAccountIdMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha") return "workspace-alpha";
			if (accessToken === "access-beta") return "workspace-beta";
			return "acc_test";
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

			expect(exitCode).toBe(0);
			expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(1);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
				byAccountId: {
					"workspace-alpha": {
						updatedAt: expect.any(Number),
						status: 200,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 20,
							windowMinutes: 300,
							resetAtMs: now + 1_000,
						},
						secondary: {
							usedPercent: 10,
							windowMinutes: 10080,
							resetAtMs: now + 2_000,
						},
					},
				},
				byEmail: {},
			}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		} finally {
			extractAccountIdMock.mockReset();
			extractAccountIdMock.mockImplementation(() => "acc_test");
		}
	});

	it("keeps login loop running when settings action is selected", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "settings" })
			.mockResolvedValueOnce({ mode: "cancel" });
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(2);
	});

	it("passes smart-sorted accounts to auth menu while preserving source index mapping", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 2,
			activeIndexByFamily: { codex: 2 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
					enabled: true,
				},
				{
					email: "b@example.com",
					accountId: "acc_b",
					refreshToken: "refresh-b",
					accessToken: "access-b",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "c@example.com",
					accountId: "acc_c",
					refreshToken: "refresh-c",
					accessToken: "access-c",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: false,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"a@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 80,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 80,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"b@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"c@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 60,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 60,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			index: number;
			sourceIndex?: number;
			quickSwitchNumber?: number;
			isCurrentAccount?: boolean;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"b@example.com",
			"c@example.com",
			"a@example.com",
		]);
		expect(firstCallAccounts.map((account) => account.index)).toEqual([
			0, 1, 2,
		]);
		expect(firstCallAccounts.map((account) => account.sourceIndex)).toEqual([
			1, 2, 0,
		]);
		expect(
			firstCallAccounts.map((account) => account.quickSwitchNumber),
		).toEqual([1, 2, 3]);
		expect(firstCallAccounts[0]?.isCurrentAccount).toBe(false);
		expect(firstCallAccounts[1]?.isCurrentAccount).toBe(true);
	});

	it("syncs Codex CLI active account before rendering the login account list", async () => {
		const now = Date.now();
		const storage = {
			version: 3,
			activeIndex: 1,
			activeIndexByFamily: { codex: 1 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "b@example.com",
					accountId: "acc_b",
					refreshToken: "refresh-b",
					accessToken: "access-b",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockResolvedValue(storage);
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: false,
			menuSortEnabled: false,
		});
		codexCliStateMocks.loadCodexCliState.mockResolvedValue({
			path: "/mock/.codex/accounts.json",
			accounts: [],
			activeAccountId: "acc_a",
			activeEmail: "a@example.com",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValue(true);
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledWith(
			expect.objectContaining({
				accountId: "acc_b",
				email: "b@example.com",
				accessToken: "access-b",
				refreshToken: "refresh-b",
				expiresAt: now + 3_600_000,
			}),
		);
		const syncCallOrder =
			codexCliWriterMocks.setCodexCliActiveSelection.mock.invocationCallOrder[0];
		const renderCallOrder = promptLoginModeMock.mock.invocationCallOrder[0];
		expect(syncCallOrder).toBeLessThan(renderCallOrder);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			isCurrentAccount?: boolean;
		}>;
		expect(firstCallAccounts[1]?.email).toBe("b@example.com");
		expect(firstCallAccounts[1]?.isCurrentAccount).toBe(true);
	});

	it("marks runtime in-use account separately from stored selected account", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "selected@example.com",
					accountId: "acc_selected",
					refreshToken: "refresh-selected",
					accessToken: "access-selected",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "runtime@example.com",
					accountId: "acc_runtime",
					refreshToken: "refresh-runtime",
					accessToken: "access-runtime",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({ menuSortEnabled: false }),
		);
		runtimeObservabilityMocks.loadPersistedRuntimeObservabilitySnapshot.mockResolvedValue({
			version: 1,
			updatedAt: now,
			currentRequestId: null,
			responsesRequests: 1,
			authRefreshRequests: 0,
			diagnosticProbeRequests: 0,
			poolExhaustionCooldownUntil: null,
			serverBurstCooldownUntil: null,
			lastAccountIndex: 1,
			lastAccountId: "acc_runtime",
			lastAccountLabel: "Account 2",
			lastAccountUpdatedAt: now,
			runtimeMetrics: {},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			status?: string;
			isCurrentAccount?: boolean;
			isDefaultAccount?: boolean;
			isRuntimeCurrentAccount?: boolean;
			currentMarkers?: string[];
		}>;
		expect(firstCallAccounts[0]).toMatchObject({
			email: "selected@example.com",
			status: "ok",
			isCurrentAccount: false,
			isDefaultAccount: true,
			currentMarkers: ["selected"],
		});
		expect(firstCallAccounts[1]).toMatchObject({
			email: "runtime@example.com",
			status: "active",
			isCurrentAccount: true,
			isRuntimeCurrentAccount: true,
			currentMarkers: ["in-use"],
		});
	});

	it("does not mark runtime in-use when helper and app-bind telemetry are unavailable", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "selected@example.com",
					accountId: "acc_selected",
					refreshToken: "refresh-selected",
					accessToken: "access-selected",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "runtime@example.com",
					accountId: "acc_runtime",
					refreshToken: "refresh-runtime",
					accessToken: "access-runtime",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({ menuSortEnabled: false }),
		);
		runtimeObservabilityMocks.loadPersistedRuntimeObservabilitySnapshot.mockResolvedValue(null);
		appBindMocks.getAppBindStatus.mockResolvedValue({ running: false, router: null });
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			status?: string;
			isCurrentAccount?: boolean;
			isDefaultAccount?: boolean;
			isRuntimeCurrentAccount?: boolean;
			currentMarkers?: string[];
		}>;
		expect(firstCallAccounts[0]).toMatchObject({
			email: "selected@example.com",
			status: "active",
			isCurrentAccount: true,
			isDefaultAccount: true,
			isRuntimeCurrentAccount: false,
			currentMarkers: ["current"],
		});
		expect(firstCallAccounts[0]?.currentMarkers).not.toContain("in-use");
		expect(firstCallAccounts[1]).toMatchObject({
			email: "runtime@example.com",
			status: "ok",
			isCurrentAccount: false,
			isRuntimeCurrentAccount: false,
			currentMarkers: [],
		});
	});

	it("ignores stale runtime snapshots after the account list changes", async () => {
		const now = 2_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "selected@example.com",
					accountId: "acc_selected",
					refreshToken: "refresh-selected",
					accessToken: "access-selected",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					email: "runtime@example.com",
					accountId: "acc_runtime",
					refreshToken: "refresh-runtime",
					accessToken: "access-runtime",
					expiresAt: now + 3_600_000,
					addedAt: now - 86_400_000,
					lastUsed: now - 86_400_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({ menuSortEnabled: false }),
		);
		runtimeObservabilityMocks.loadPersistedRuntimeObservabilitySnapshot.mockResolvedValue({
			version: 1,
			updatedAt: now - 25 * 60 * 60 * 1000,
			currentRequestId: null,
			responsesRequests: 1,
			authRefreshRequests: 0,
			diagnosticProbeRequests: 0,
			poolExhaustionCooldownUntil: null,
			serverBurstCooldownUntil: null,
			lastAccountIndex: 1,
			lastAccountId: "acc_runtime",
			lastAccountLabel: "Account 2",
			lastAccountUpdatedAt: now - 25 * 60 * 60 * 1000,
			runtimeMetrics: {},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			status?: string;
			isCurrentAccount?: boolean;
			isDefaultAccount?: boolean;
			isRuntimeCurrentAccount?: boolean;
			currentMarkers?: string[];
		}>;
		expect(firstCallAccounts[0]).toMatchObject({
			email: "selected@example.com",
			status: "active",
			isCurrentAccount: true,
			isDefaultAccount: true,
			isRuntimeCurrentAccount: false,
			currentMarkers: ["current"],
		});
		expect(firstCallAccounts[1]).toMatchObject({
			email: "runtime@example.com",
			status: "ok",
			isCurrentAccount: false,
			isRuntimeCurrentAccount: false,
			currentMarkers: [],
		});
		expect(firstCallAccounts[1]?.currentMarkers).not.toContain("in-use");
	});

	it("keeps ready accounts ahead of degraded limit rows in ready-first sorting", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 3,
			activeIndexByFamily: { codex: 3 },
			accounts: [
				{
					email: "cached-limit@example.com",
					accountId: "acc_cached_limit",
					refreshToken: "refresh-cached-limit",
					accessToken: "access-cached-limit",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "cooldown@example.com",
					accountId: "acc_cooldown",
					refreshToken: "refresh-cooldown",
					accessToken: "access-cooldown",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
					coolingDownUntil: now + 90_000,
				},
				{
					email: "healthy-low@example.com",
					accountId: "acc_healthy_low",
					refreshToken: "refresh-healthy-low",
					accessToken: "access-healthy-low",
					expiresAt: now + 3_600_000,
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
					enabled: true,
				},
				{
					email: "healthy-high@example.com",
					accountId: "acc_healthy_high",
					refreshToken: "refresh-healthy-high",
					accessToken: "access-healthy-high",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "rate-limited@example.com",
					accountId: "acc_rate_limited",
					refreshToken: "refresh-rate-limited",
					accessToken: "access-rate-limited",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
					rateLimitResetTimes: { codex: now + 60_000 },
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings(),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"cached-limit@example.com": {
					updatedAt: now,
					status: 429,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"cooldown@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 20,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"healthy-low@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 75,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 75,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"healthy-high@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 10,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"rate-limited@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 5,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 5,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			sourceIndex?: number;
			quotaRateLimited?: boolean;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"healthy-high@example.com",
			"healthy-low@example.com",
			"cached-limit@example.com",
			"rate-limited@example.com",
			"cooldown@example.com",
		]);
		expect(firstCallAccounts.map((account) => account.sourceIndex)).toEqual([
			3, 2, 0, 4, 1,
		]);
		expect(firstCallAccounts[2]?.quotaRateLimited).toBe(true);
	});

	it("keeps exhausted quota below balanced ready accounts in ready-first sorting", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "weekly-empty@example.com",
					accountId: "acc_weekly_empty",
					refreshToken: "refresh-weekly-empty",
					accessToken: "access-weekly-empty",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "balanced@example.com",
					accountId: "acc_balanced",
					refreshToken: "refresh-balanced",
					accessToken: "access-balanced",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings(),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"weekly-empty@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 100,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 100,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"balanced@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 20,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			status?: string;
			quotaExhausted?: boolean;
			quota5hLeftPercent?: number;
			quota7dLeftPercent?: number;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"balanced@example.com",
			"weekly-empty@example.com",
		]);
		expect(
			firstCallAccounts.map((account) => account.quota5hLeftPercent),
		).toEqual([80, 0]);
		expect(
			firstCallAccounts.map((account) => account.quota7dLeftPercent),
		).toEqual([80, 0]);
		expect(firstCallAccounts[1]?.status).toBe("quota-exhausted");
		expect(firstCallAccounts[1]?.quotaExhausted).toBe(true);
	});

	it("treats missing quota windows as the lowest ready-first floor", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "partial-window@example.com",
					accountId: "acc_partial_window",
					refreshToken: "refresh-partial-window",
					accessToken: "access-partial-window",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "balanced-window@example.com",
					accountId: "acc_balanced_window",
					refreshToken: "refresh-balanced-window",
					accessToken: "access-balanced-window",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings(),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"partial-window@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 10,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {},
				},
				"balanced-window@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 20,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			quota5hLeftPercent?: number;
			quota7dLeftPercent?: number;
			quotaSummary?: string;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"balanced-window@example.com",
			"partial-window@example.com",
		]);
		expect(
			firstCallAccounts.map((account) => account.quota5hLeftPercent),
		).toEqual([80, 90]);
		expect(
			firstCallAccounts.map((account) => account.quota7dLeftPercent),
		).toEqual([80, undefined]);
		expect(firstCallAccounts[1]?.quotaSummary).toBe("5h 90%");
	});

	it("surfaces persisted account rate limits when quota cache is empty", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "rate-limited@example.com",
					accountId: "acc_rate_limited",
					refreshToken: "refresh-rate-limited",
					accessToken: "access-rate-limited",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
					rateLimitResetTimes: {
						codex: now + 60_000,
					},
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({ menuAutoFetchLimits: false }),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({ byAccountId: {}, byEmail: {} });
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			quotaRateLimited?: boolean;
			quota5hResetAtMs?: number;
			quotaSummary?: string;
			status?: string;
		}>;
		expect(firstCallAccounts[0]?.email).toBe("rate-limited@example.com");
		expect(firstCallAccounts[0]?.quotaRateLimited).toBe(true);
		expect(firstCallAccounts[0]?.quota5hResetAtMs).toBe(now + 60_000);
		expect(firstCallAccounts[0]?.quotaSummary).toBe("rate-limited");
		expect(firstCallAccounts[0]?.status).toBe("rate-limited");
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).not.toHaveBeenCalled();
	});

	it("treats accounts with no quota windows as the lowest ready-first floor", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "missing-window@example.com",
					accountId: "acc_missing_window",
					refreshToken: "refresh-missing-window",
					accessToken: "access-missing-window",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "full-window@example.com",
					accountId: "acc_full_window",
					refreshToken: "refresh-full-window",
					accessToken: "access-full-window",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings(),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"missing-window@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {},
					secondary: {},
				},
				"full-window@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 20,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			quota5hLeftPercent?: number;
			quota7dLeftPercent?: number;
			quotaSummary?: string;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"full-window@example.com",
			"missing-window@example.com",
		]);
		expect(
			firstCallAccounts.map((account) => account.quota5hLeftPercent),
		).toEqual([80, undefined]);
		expect(
			firstCallAccounts.map((account) => account.quota7dLeftPercent),
		).toEqual([80, undefined]);
	});

	it("re-sorts ready-first rows after async menu quota refresh changes which row is degraded", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "becomes-degraded@example.com",
					accountId: "acc_becomes_degraded",
					refreshToken: "refresh-becomes-degraded",
					accessToken: "access-becomes-degraded",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "becomes-healthy@example.com",
					accountId: "acc_becomes_healthy",
					refreshToken: "refresh-becomes-healthy",
					accessToken: "access-becomes-healthy",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});

		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({
				menuAutoFetchLimits: true,
				menuQuotaTtlMs: 0,
				menuShowFetchStatus: true,
			}),
		);

		let quotaCacheState = {
			byAccountId: {},
			byEmail: {
				"becomes-degraded@example.com": {
					updatedAt: now - 10_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 10,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"becomes-healthy@example.com": {
					updatedAt: now - 10_000,
					status: 429,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		};
		quotaCacheMocks.loadQuotaCache.mockImplementation(async () =>
			structuredClone(quotaCacheState),
		);

		const releaseFirstRefresh = createDeferred<void>();
		quotaCacheMocks.saveQuotaCache.mockImplementation(async (nextCache) => {
			quotaCacheState = structuredClone(nextCache);
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockImplementation(
			async ({ accountId }: { accountId?: string }) => {
				if (accountId === "acc_becomes_degraded") {
					await releaseFirstRefresh.promise;
					return {
						status: 429,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 0,
							windowMinutes: 300,
							resetAtMs: now + 3_000,
						},
						secondary: {
							usedPercent: 0,
							windowMinutes: 10080,
							resetAtMs: now + 4_000,
						},
					};
				}
				if (accountId === "acc_becomes_healthy") {
					return {
						status: 200,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 20,
							windowMinutes: 300,
							resetAtMs: now + 5_000,
						},
						secondary: {
							usedPercent: 20,
							windowMinutes: 10080,
							resetAtMs: now + 6_000,
						},
					};
				}
				throw new Error(`unexpected probe target: ${String(accountId)}`);
			},
		);

		let promptCallCount = 0;
		promptLoginModeMock
			.mockImplementationOnce(async (accounts, options) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(1);
				expect(
					accounts.map((account: { email?: string }) => account.email),
				).toEqual([
					"becomes-degraded@example.com",
					"becomes-healthy@example.com",
				]);
				expect(
					accounts.map(
						(account: { quotaRateLimited?: boolean }) =>
							account.quotaRateLimited,
					),
				).toEqual([false, true]);
				expect(typeof options?.statusMessage?.()).toBe("string");

				releaseFirstRefresh.resolve();
				await vi.waitFor(() => {
					expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
				});
				return { mode: "manage", deleteAccountIndex: 99 };
			})
			.mockImplementationOnce(async (accounts) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(2);
				expect(
					accounts.map((account: { email?: string }) => account.email),
				).toEqual([
					"becomes-healthy@example.com",
					"becomes-degraded@example.com",
				]);
				expect(
					accounts.map(
						(account: { quotaRateLimited?: boolean }) =>
							account.quotaRateLimited,
					),
				).toEqual([false, true]);
				return { mode: "cancel" };
			});

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(2);
		expect(promptCallCount).toBe(2);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(4);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(2);
	});

	it("does not let stale refresh completions re-enable the next menu auto-fetch skip", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "becomes-degraded@example.com",
					accountId: "acc_becomes_degraded",
					refreshToken: "refresh-becomes-degraded",
					accessToken: "access-becomes-degraded",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "becomes-healthy@example.com",
					accountId: "acc_becomes_healthy",
					refreshToken: "refresh-becomes-healthy",
					accessToken: "access-becomes-healthy",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});

		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({
				menuAutoFetchLimits: true,
				menuQuotaTtlMs: 0,
				menuShowFetchStatus: true,
			}),
		);

		let quotaCacheState = {
			byAccountId: {},
			byEmail: {
				"becomes-degraded@example.com": {
					updatedAt: now - 10_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 10,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"becomes-healthy@example.com": {
					updatedAt: now - 10_000,
					status: 429,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		};
		quotaCacheMocks.loadQuotaCache.mockImplementation(async () =>
			structuredClone(quotaCacheState),
		);

		const releaseFirstRefresh = createDeferred<void>();
		const releaseSecondRefresh = createDeferred<void>();
		quotaCacheMocks.saveQuotaCache.mockImplementation(async (nextCache) => {
			quotaCacheState = structuredClone(nextCache);
		});

		let degradedProbeCount = 0;
		let healthyProbeCount = 0;
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockImplementation(
			async ({ accountId }: { accountId?: string }) => {
				if (accountId === "acc_becomes_degraded") {
					degradedProbeCount += 1;
					if (degradedProbeCount === 1) {
						await releaseFirstRefresh.promise;
					} else if (degradedProbeCount === 2) {
						await releaseSecondRefresh.promise;
					}
					return {
						status: 429,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 0,
							windowMinutes: 300,
							resetAtMs: now + 3_000 + degradedProbeCount,
						},
						secondary: {
							usedPercent: 0,
							windowMinutes: 10080,
							resetAtMs: now + 4_000 + degradedProbeCount,
						},
					};
				}
				if (accountId === "acc_becomes_healthy") {
					healthyProbeCount += 1;
					return {
						status: 200,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 20,
							windowMinutes: 300,
							resetAtMs: now + 5_000 + healthyProbeCount,
						},
						secondary: {
							usedPercent: 20,
							windowMinutes: 10080,
							resetAtMs: now + 6_000 + healthyProbeCount,
						},
					};
				}
				throw new Error(`unexpected probe target: ${String(accountId)}`);
			},
		);

		let promptCallCount = 0;
		promptLoginModeMock
			.mockImplementationOnce(async (accounts, options) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(1);
				expect(
					accounts.map((account: { email?: string }) => account.email),
				).toEqual([
					"becomes-degraded@example.com",
					"becomes-healthy@example.com",
				]);

				queueMicrotask(() => {
					releaseFirstRefresh.resolve();
				});
				// Wait for the first refresh to fully settle (statusMessage clears in
				// the same .finally that releases the pending slot) so the second
				// menu pass deterministically starts its own refresh; the refresh
				// chain gained an await (the save-time cache rebase), so returning
				// immediately could reach the pass-2 guard while pass 1 is pending.
				await vi.waitFor(() => {
					expect(options?.statusMessage?.()).toBeUndefined();
				});
				return { mode: "manage", deleteAccountIndex: 99 };
			})
			.mockImplementationOnce(async (accounts, options) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(2);
				expect(
					accounts.map((account: { email?: string }) => account.email),
				).toEqual([
					"becomes-healthy@example.com",
					"becomes-degraded@example.com",
				]);
				expect(typeof options?.statusMessage?.()).toBe("string");

				releaseSecondRefresh.resolve();
				await vi.waitFor(() => {
					expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(4);
				});
				return { mode: "cancel" };
			});

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(2);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(4);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(2);
	});

	it("does not get stuck skipping menu auto-fetch when quota cache saves fail with EBUSY", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "becomes-degraded@example.com",
					accountId: "acc_becomes_degraded",
					refreshToken: "refresh-becomes-degraded",
					accessToken: "access-becomes-degraded",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "becomes-healthy@example.com",
					accountId: "acc_becomes_healthy",
					refreshToken: "refresh-becomes-healthy",
					accessToken: "access-becomes-healthy",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});

		loadDashboardDisplaySettingsMock.mockResolvedValue(
			createReadyFirstMenuSettings({
				menuAutoFetchLimits: true,
				menuQuotaTtlMs: 0,
				menuShowFetchStatus: true,
			}),
		);

		let quotaCacheState = {
			byAccountId: {},
			byEmail: {
				"becomes-degraded@example.com": {
					updatedAt: now - 10_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 10,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"becomes-healthy@example.com": {
					updatedAt: now - 10_000,
					status: 429,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		};
		quotaCacheMocks.loadQuotaCache.mockImplementation(async () =>
			structuredClone(quotaCacheState),
		);

		const releaseFirstRefresh = createDeferred<void>();
		const releaseSecondRefresh = createDeferred<void>();
		let saveAttemptCount = 0;
		quotaCacheMocks.saveQuotaCache.mockImplementation(async (nextCache) => {
			saveAttemptCount += 1;
			if (saveAttemptCount === 1) {
				throw makeErrnoError("quota cache busy", "EBUSY");
			}
			quotaCacheState = structuredClone(nextCache);
		});

		let degradedProbeCount = 0;
		let healthyProbeCount = 0;
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockImplementation(
			async ({ accountId }: { accountId?: string }) => {
				if (accountId === "acc_becomes_degraded") {
					degradedProbeCount += 1;
					if (degradedProbeCount === 1) {
						await releaseFirstRefresh.promise;
					} else if (degradedProbeCount === 2) {
						await releaseSecondRefresh.promise;
					}
					return {
						status: 429,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 0,
							windowMinutes: 300,
							resetAtMs: now + 3_000 + degradedProbeCount,
						},
						secondary: {
							usedPercent: 0,
							windowMinutes: 10080,
							resetAtMs: now + 4_000 + degradedProbeCount,
						},
					};
				}
				if (accountId === "acc_becomes_healthy") {
					healthyProbeCount += 1;
					return {
						status: 200,
						model: "gpt-5-codex",
						primary: {
							usedPercent: 20,
							windowMinutes: 300,
							resetAtMs: now + 5_000 + healthyProbeCount,
						},
						secondary: {
							usedPercent: 20,
							windowMinutes: 10080,
							resetAtMs: now + 6_000 + healthyProbeCount,
						},
					};
				}
				throw new Error(`unexpected probe target: ${String(accountId)}`);
			},
		);

		let promptCallCount = 0;
		promptLoginModeMock
			.mockImplementationOnce(async (_accounts, options) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(1);

				queueMicrotask(() => {
					releaseFirstRefresh.resolve();
				});
				// See the stale-refresh test above: settle pass 1's refresh before
				// returning so pass 2's auto-fetch guard sees a free slot.
				await vi.waitFor(() => {
					expect(options?.statusMessage?.()).toBeUndefined();
				});
				return { mode: "manage", deleteAccountIndex: 99 };
			})
			.mockImplementationOnce(async (_accounts, options) => {
				promptCallCount += 1;
				expect(promptCallCount).toBe(2);
				expect(typeof options?.statusMessage?.()).toBe("string");

				releaseSecondRefresh.resolve();
				await vi.waitFor(() => {
					expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(4);
				});
				return { mode: "cancel" };
			});

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(promptLoginModeMock).toHaveBeenCalledTimes(2);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(4);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(2);
	});

	it("prefers email-scoped quota cache entries for shared workspace accounts", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "beta@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: false,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: false,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {
				"shared-workspace": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 99,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 99,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {
				"alpha@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 80,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 80,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"beta@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"beta@example.com",
			"alpha@example.com",
		]);
	});

	it("prefers accountId-scoped quota cache entries when one email spans multiple workspaces", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "owner@example.com",
					accountId: "workspace-alpha",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					accountId: "workspace-beta",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: false,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: false,
			menuSortQuickSwitchVisibleRow: true,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {
				"workspace-alpha": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 80,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 80,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"workspace-beta": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {
				"owner@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 99,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 99,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			accountId?: string;
			quota5hLeftPercent?: number;
		}>;
		expect(firstCallAccounts.map((account) => account.accountId)).toEqual([
			"workspace-beta",
			"workspace-alpha",
		]);
		expect(
			firstCallAccounts.map((account) => account.quota5hLeftPercent),
		).toEqual([100, 20]);
	});

	it("uses source-number quick switch mapping when visible-row quick switch is disabled", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "a@example.com",
					accountId: "acc_a",
					refreshToken: "refresh-a",
					accessToken: "access-a",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					email: "b@example.com",
					accountId: "acc_b",
					refreshToken: "refresh-b",
					accessToken: "access-b",
					expiresAt: now + 3_600_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
			],
		});
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			menuAutoFetchLimits: false,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: false,
			menuSortQuickSwitchVisibleRow: false,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"a@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 80,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 80,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"b@example.com": {
					updatedAt: now,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 0,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 0,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		promptLoginModeMock.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		const firstCallAccounts = promptLoginModeMock.mock.calls[0]?.[0] as Array<{
			email?: string;
			quickSwitchNumber?: number;
		}>;
		expect(firstCallAccounts.map((account) => account.email)).toEqual([
			"b@example.com",
			"a@example.com",
		]);
		expect(
			firstCallAccounts.map((account) => account.quickSwitchNumber),
		).toEqual([2, 1]);
	});

	it("runs doctor command in json mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "real@example.net",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "doctor", "--json"]);
		expect(exitCode).toBe(0);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			summary: { ok: number; warn: number; error: number };
			checks: Array<{ key: string }>;
		};
		expect(payload.command).toBe("doctor");
		expect(payload.summary.error).toBe(0);
		expect(payload.checks.some((check) => check.key === "active-index")).toBe(
			true,
		);
	});

	it("runs doctor command in json mode with malformed token rows", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "real@example.net",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
				},
				{
					email: "broken@example.net",
					refreshToken: null as unknown as string,
					addedAt: now - 500,
					lastUsed: now - 500,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "doctor", "--json"]);
		expect(exitCode).toBe(0);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			summary: { ok: number; warn: number; error: number };
			checks: Array<{ key: string; severity: string }>;
		};
		expect(payload.command).toBe("doctor");
		expect(payload.summary.error).toBe(0);
		expect(payload.checks).toContainEqual(
			expect.objectContaining({
				key: "duplicate-refresh-token",
				severity: "ok",
			}),
		);
	});

	it("runs doctor --fix in dry-run mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 4,
			activeIndexByFamily: { codex: 4 },
			accounts: [
				{
					email: "account1@example.com",
					accessToken: "access-a",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
				{
					email: "account2@example.com",
					accessToken: "access-b",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"doctor",
			"--fix",
			"--dry-run",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			fix: {
				enabled: boolean;
				dryRun: boolean;
				changed: boolean;
				actions: Array<{ key: string }>;
			};
		};
		expect(payload.fix.enabled).toBe(true);
		expect(payload.fix.dryRun).toBe(true);
		expect(payload.fix.changed).toBe(true);
		expect(payload.fix.actions.length).toBeGreaterThan(0);
	});

	it("runs doctor --fix apply mode in a single storage transaction", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 4,
			activeIndexByFamily: { codex: 4 },
			accounts: [
				{
					email: "account1@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
				{
					email: "account2@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-doctor-next",
			refresh: "refresh-doctor-next",
			expires: now + 3_600_000,
			idToken: "id-doctor-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"doctor",
			"--fix",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).toHaveBeenCalledTimes(1);
		expect(storageState.activeIndex).toBe(1);
		expect(storageState.activeIndexByFamily.codex).toBe(1);
		expect(storageState.accounts[1]?.enabled).toBe(true);
		expect(storageState.accounts[1]?.refreshToken).toBe("refresh-doctor-next");

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			fix: {
				changed: boolean;
				actions: Array<{ key: string }>;
			};
		};
		expect(payload.fix.changed).toBe(true);
		expect(payload.fix.actions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "doctor-refresh" }),
				expect.objectContaining({ key: "codex-active-sync" }),
			]),
		);
	});

	it("preserves concurrently added accounts during doctor --fix persistence", async () => {
		const now = Date.now();
		const initialStorage = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "doctor@example.com",
					accountId: "doctor-account",
					accountIdSource: "manual",
					refreshToken: "doctor-refresh",
					accessToken: "doctor-access",
					expiresAt: now - 60_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
			],
		};
		let storageState = {
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "doctor@example.com",
					accountId: "doctor-account",
					accountIdSource: "manual",
					refreshToken: "doctor-refresh",
					accessToken: "doctor-access",
					expiresAt: now - 60_000,
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "concurrent@example.com",
					accountId: "concurrent-account",
					accountIdSource: "manual",
					refreshToken: "concurrent-refresh",
					accessToken: "concurrent-access",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts
			.mockResolvedValueOnce(structuredClone(initialStorage))
			.mockImplementation(async () => structuredClone(storageState));
		storageMocks.saveAccounts.mockImplementation(async (nextStorage) => {
			storageState = structuredClone(nextStorage);
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "doctor-access-next",
			refresh: "doctor-refresh-next",
			expires: now + 3_600_000,
			idToken: "doctor-id-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"doctor",
			"--fix",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts).toHaveBeenCalledWith(
			expect.objectContaining({
				accounts: expect.arrayContaining([
					expect.objectContaining({
						accountId: "doctor-account",
						refreshToken: "doctor-refresh-next",
						accessToken: "doctor-access-next",
					}),
					expect.objectContaining({
						accountId: "concurrent-account",
						refreshToken: "concurrent-refresh",
						accessToken: "concurrent-access",
					}),
				]),
			}),
		);
	});

	it("skips doctor --fix Codex sync when active refresh fails", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "doctor@example.com",
					accountId: "workspace-doctor",
					accountIdSource: "org",
					refreshToken: "refresh-doctor",
					accessToken: "access-doctor",
					expiresAt: now - 60_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "http_error",
			statusCode: 401,
			message: "refresh expired",
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"doctor",
			"--fix",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(storageMocks.withAccountStorageTransaction).not.toHaveBeenCalled();
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			checks: Array<{ key: string; severity: string; message: string }>;
			fix: {
				changed: boolean;
				actions: Array<{ key: string }>;
			};
		};
		expect(payload.fix.changed).toBe(false);
		expect(payload.fix.actions).not.toContainEqual(
			expect.objectContaining({ key: "codex-active-sync" }),
		);
		expect(payload.checks).toContainEqual(
			expect.objectContaining({
				key: "doctor-refresh",
				severity: "warn",
				message: "Unable to refresh active account before Codex sync",
			}),
		);
	});

	it("preserves pre-fix storage when doctor --fix transaction save fails", async () => {
		const now = Date.now();
		let storageState = {
			version: 3,
			activeIndex: 4,
			activeIndexByFamily: { codex: 4 },
			accounts: [
				{
					email: "account1@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
				{
					email: "account2@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		storageMocks.saveAccounts.mockRejectedValueOnce(
			new Error("transaction save failed"),
		);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-doctor-next",
			refresh: "refresh-doctor-next",
			expires: now + 3_600_000,
			idToken: "id-doctor-next",
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValueOnce(true);

		const originalStorage = structuredClone(storageState);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(
			runCodexMultiAuthCli(["auth", "doctor", "--fix", "--json"]),
		).rejects.toThrow("transaction save failed");
		expect(storageMocks.withAccountStorageTransaction).toHaveBeenCalledTimes(1);
		expect(codexCliWriterMocks.setCodexCliActiveSelection).not.toHaveBeenCalled();
		expect(storageState).toEqual(originalStorage);
	});

	it("dispatches why-selected --json command", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					email: "beta@example.com",
					refreshToken: "refresh-b",
					addedAt: now - 500,
					lastUsed: now - 500,
					enabled: true,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"why-selected",
			"--json",
		]);
		expect(exitCode).toBe(0);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			mode: string;
			selected: { index: number } | null;
			candidates: Array<{ index: number }>;
		};
		expect(payload.command).toBe("why-selected");
		expect(payload.mode).toBe("now");
		expect(payload.selected?.index).toBeDefined();
		expect(payload.candidates.length).toBe(2);
	});

	it("dispatches verify --paths --json command", async () => {
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"verify",
			"--paths",
			"--json",
		]);
		expect([0, 1]).toContain(exitCode);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			mode: string;
			paths: {
				steps: Array<{ name: string }>;
				sandboxTests: Array<{ name: string }>;
			};
		};
		expect(payload.command).toBe("verify");
		expect(payload.paths.steps.map((step) => step.name)).toContain(
			"process.cwd",
		);
		expect(
			payload.paths.sandboxTests.some(
				(test) => test.name === "sandbox-reject-escape",
			),
		).toBe(true);
	});

	it("runs report command in json mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "real@example.net",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
				{
					email: "other@example.net",
					refreshToken: "refresh-b",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: false,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "report", "--json"]);

		expect(exitCode).toBe(0);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			command: string;
			accounts: { total: number; enabled: number; disabled: number };
			modelSelection: {
				requested: string;
				normalized: string;
				remapped: boolean;
				promptFamily: string;
				capabilities: {
					toolSearch: boolean;
					computerUse: boolean;
					compaction: boolean;
				};
			};
		};
		expect(payload.command).toBe("report");
		expect(payload.accounts.total).toBe(2);
		expect(payload.accounts.enabled).toBe(1);
		expect(payload.accounts.disabled).toBe(1);
		expect(payload.modelSelection).toEqual({
			requested: "gpt-5.6-sol",
			normalized: "gpt-5.6-sol",
			remapped: false,
			promptFamily: "gpt-5.2",
			capabilities: {
				toolSearch: true,
				computerUse: true,
				compaction: true,
			},
		});
	});

	it("reports normalized model routing and capabilities for remapped report probes", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "real@example.net",
					refreshToken: "refresh-a",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"report",
			"--json",
			"--model",
			"gpt-5.4-mini",
		]);

		expect(exitCode).toBe(0);
		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			modelSelection: {
				requested: string;
				normalized: string;
				remapped: boolean;
				promptFamily: string;
				capabilities: {
					toolSearch: boolean;
					computerUse: boolean;
					compaction: boolean;
				};
			};
		};
		// Retired gpt-5.4-mini runs on GPT-6 Luna, its named replacement.
		expect(payload.modelSelection).toEqual({
			requested: "gpt-5.4-mini",
			normalized: "gpt-6-luna",
			remapped: true,
			promptFamily: "gpt-5.2",
			capabilities: {
				toolSearch: true,
				computerUse: true,
				compaction: true,
			},
		});
	});

	it("uses the same normalized backend model for live probes across report, forecast, best, and fix", async () => {
		const now = Date.now();
		const storageState = {
			version: 3 as const,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "probe@example.com",
					accountId: "acc_probe",
					refreshToken: "refresh-probe",
					accessToken: "access-probe",
					expiresAt: now + 3_600_000,
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		};
		storageMocks.loadAccounts.mockImplementation(async () =>
			structuredClone(storageState),
		);
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({ byAccountId: {}, byEmail: {} });
		quotaCacheMocks.saveQuotaCache.mockResolvedValue(undefined);
		refreshQueueMocks.queuedRefresh.mockResolvedValue({
			type: "success",
			access: "access-probe-refresh",
			refresh: "refresh-probe-refresh",
			expires: now + 7_200_000,
			idToken: "id-probe-refresh",
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValue({
			status: 200,
			model: "gpt-6-luna",
			primary: {
				usedPercent: 10,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 5,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		codexCliWriterMocks.setCodexCliActiveSelection.mockResolvedValue(true);
		const logSpy = silenceConsole("log");
		const warnSpy = silenceConsole("warn");
		const errorSpy = silenceConsole("error");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const commands = [
			["auth", "report", "--live", "--json", "--model", "gpt-5.4-mini-high"],
			["auth", "forecast", "--live", "--json", "--model", "gpt-5.4-mini-high"],
			["auth", "best", "--live", "--model", "gpt-5.4-mini-high"],
			["auth", "fix", "--live", "--json", "--model", "gpt-5.4-mini-high"],
		];

		for (const command of commands) {
			quotaProbeMocks.fetchCodexQuotaSnapshot.mockClear();
			const exitCode = await runCodexMultiAuthCli(command);

			expect(exitCode).toBe(0);
			expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalled();
			// Retired gpt-5.4-mini-high resolves to its replacement, GPT-6 Luna.
			for (const [request] of quotaProbeMocks.fetchCodexQuotaSnapshot.mock.calls) {
				expect(request).toMatchObject({ model: "gpt-6-luna" });
			}
		}

		expect(errorSpy).not.toHaveBeenCalled();
		errorSpy.mockRestore();
		warnSpy.mockRestore();
		logSpy.mockRestore();
	});

	it("drives interactive settings hub across sections and persists dashboard/backend changes", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));

		const selectSequence = queueSettingsSelectSequence([
			{ type: "account-list" },
			{ type: "toggle", key: "menuShowStatusBadge" },
			{ type: "cycle-sort-mode" },
			{ type: "cycle-layout-mode" },
			{ type: "save" },
			{ type: "summary-fields" },
			{ type: "move-down", key: "last-used" },
			{ type: "toggle", key: "status" },
			{ type: "save" },
			{ type: "behavior" },
			{ type: "toggle-pause" },
			{ type: "toggle-menu-limit-fetch" },
			{ type: "set-menu-quota-ttl", ttlMs: 300_000 },
			{ type: "set-delay", delayMs: 1_000 },
			{ type: "save" },
			{ type: "theme" },
			{ type: "set-palette", palette: "blue" },
			{ type: "set-accent", accent: "cyan" },
			{ type: "save" },
			{ type: "backend" },
			{ type: "open-category", key: "rotation-quota" },
			{ type: "toggle", key: "preemptiveQuotaEnabled" },
			{ type: "bump", key: "preemptiveQuotaRemainingPercent5h", direction: 1 },
			{ type: "back" },
			{ type: "save" },
			{ type: "back" },
		]);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(readSettingsHubPanelContract()).toEqual(SETTINGS_HUB_MENU_ORDER);
		expect(selectSequence.remaining()).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalled();
		expect(savePluginConfigMock).toHaveBeenCalledTimes(1);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				preemptiveQuotaEnabled: expect.any(Boolean),
				preemptiveQuotaRemainingPercent5h: expect.any(Number),
			}),
		);
	});

	it("shows experimental settings in the settings hub", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		queueSettingsSelectSequence([{ type: "back" }]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(readSettingsHubPanelContract()).toEqual(SETTINGS_HUB_MENU_ORDER);
	});

	it("runs experimental oc sync with mandatory preview before apply", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "ready",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: {
				payload: { version: 3, accounts: [], activeIndex: 0 },
				merged: { version: 3, accounts: [], activeIndex: 0 },
				toAdd: [{ refreshTokenLast4: "1234" }],
				toUpdate: [],
				toSkip: [],
				unchangedDestinationOnly: [],
				activeSelectionBehavior: "preserve-destination",
			},
			payload: { version: 3, accounts: [], activeIndex: 0 },
			destination: null,
		});
		applyOcChatgptSyncMock.mockResolvedValue({
			kind: "applied",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: { merged: { version: 3, accounts: [], activeIndex: 0 } },
			merged: { version: 3, accounts: [], activeIndex: 0 },
			destination: null,
			persistedPath: "C:/target/openai-codex-accounts.json",
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "sync" },
			{ type: "apply" },
			{ type: "back" },
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(uiMocks.select).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					label: expect.stringContaining(
						"Active selection: preserve-destination",
					),
				}),
			]),
			expect.any(Object),
		);
	});

	it("supports sync hotkeys from experimental menu through preview and applied status", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "ready",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: {
				payload: { version: 3, accounts: [], activeIndex: 0 },
				merged: { version: 3, accounts: [], activeIndex: 0 },
				toAdd: [{ refreshTokenLast4: "1234" }],
				toUpdate: [],
				toSkip: [],
				unchangedDestinationOnly: [],
				activeSelectionBehavior: "preserve-destination",
			},
			payload: { version: 3, accounts: [], activeIndex: 0 },
			destination: null,
		});
		applyOcChatgptSyncMock.mockResolvedValue({
			kind: "applied",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: { merged: { version: 3, accounts: [], activeIndex: 0 } },
			merged: { version: 3, accounts: [], activeIndex: 0 },
			destination: null,
			persistedPath: "C:/target/openai-codex-accounts.json",
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			requireSettingsHotkey("1", { type: "sync" }),
			requireSettingsHotkey("A", { type: "apply" }),
			requireSettingsHotkey("Q", { type: "back" }),
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).toHaveBeenCalledOnce();
	});

	it("shows guidance when experimental oc sync target is ambiguous or unreadable", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "blocked-ambiguous",
			detection: {
				kind: "ambiguous",
				reason: "multiple targets",
				candidates: [],
			},
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "sync" },
			{ type: "back" },
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).not.toHaveBeenCalled();
	});

	it("exports named pool backup from experimental settings", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		promptQuestionMock.mockResolvedValueOnce("backup-2026-03-10");
		runNamedBackupExportMock.mockResolvedValueOnce({
			kind: "exported",
			path: "/mock/backups/backup-2026-03-10.json",
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "backup" },
			{ type: "back" },
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledOnce();
		expect(runNamedBackupExportMock).toHaveBeenCalledWith({
			name: "backup-2026-03-10",
		});
	});

	it("supports backup hotkeys from experimental menu through result status", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		promptQuestionMock.mockResolvedValueOnce("backup-2026-03-11");
		runNamedBackupExportMock.mockResolvedValueOnce({
			kind: "exported",
			path: "/mock/backups/backup-2026-03-11.json",
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			requireSettingsHotkey("2", { type: "backup" }),
			requireSettingsHotkey("Q", { type: "back" }),
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledOnce();
		expect(runNamedBackupExportMock).toHaveBeenCalledWith({
			name: "backup-2026-03-11",
		});
	});

	it("rejects invalid or colliding experimental backup filenames", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		promptQuestionMock.mockResolvedValueOnce("../bad-name");
		runNamedBackupExportMock.mockResolvedValueOnce({
			kind: "collision",
			path: "/mock/backups/bad-name.json",
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "backup" },
			{ type: "back" },
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(promptQuestionMock).toHaveBeenCalledOnce();
		expect(runNamedBackupExportMock).toHaveBeenCalledWith({
			name: "../bad-name",
		});
	});

	it("backs out of experimental sync preview without applying", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		storageMocks.normalizeAccountStorage.mockReturnValue({
			version: 3,
			accounts: [],
			activeIndex: 0,
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "ready",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: {
				payload: { version: 3, accounts: [], activeIndex: 0 },
				merged: { version: 3, accounts: [], activeIndex: 0 },
				toAdd: [],
				toUpdate: [],
				toSkip: [],
				unchangedDestinationOnly: [],
				activeSelectionBehavior: "preserve-destination",
			},
			payload: { version: 3, accounts: [], activeIndex: 0 },
			destination: { version: 3, accounts: [], activeIndex: 0 },
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "sync" },
			{ type: "back" },
			{ type: "back" },
			{ type: "back" },
		]);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).not.toHaveBeenCalled();
	});

	it("supports experimental submenu hotkeys for guardian controls", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		const configModule = await import("../lib/config.js");
		const defaults = {
			...configModule.getDefaultPluginConfig(),
			proactiveRefreshGuardian: false,
			proactiveRefreshIntervalMs: 180_000,
		};
		loadPluginConfigMock.mockReturnValue(structuredClone(defaults));
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			requireSettingsHotkey("3", { type: "toggle-refresh-guardian" }),
			requireSettingsHotkey("[", { type: "decrease-refresh-interval" }),
			requireSettingsHotkey("-", { type: "decrease-refresh-interval" }),
			requireSettingsHotkey("+", { type: "increase-refresh-interval" }),
			requireSettingsHotkey("S", { type: "save" }),
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		// settings-hub-01: the interval step is the backend schema's value (not a test
		// literal) so this stays aligned if the schema step changes.
		const { BACKEND_NUMBER_OPTION_BY_KEY } = await import(
			"../lib/codex-manager/backend-settings-schema.js"
		);
		const intervalStep = BACKEND_NUMBER_OPTION_BY_KEY.get(
			"proactiveRefreshIntervalMs",
		)?.step;

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				proactiveRefreshGuardian: !(defaults.proactiveRefreshGuardian ?? false),
				// Two decreases + one increase = net one decrease step, pulled from the
				// backend schema: 180000 - step.
				proactiveRefreshIntervalMs: 180_000 - (intervalStep ?? 5_000),
			}),
		);
	});

	it("supports q hotkey on experimental sync status screens", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "blocked-ambiguous",
			detection: {
				kind: "ambiguous",
				reason: "multiple targets",
				candidates: [],
			},
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "sync" },
			requireSettingsHotkey("Q", { type: "back" }),
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).not.toHaveBeenCalled();
	});

	it("supports q hotkey to back out of experimental sync preview", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		detectOcChatgptMultiAuthTargetMock.mockReturnValue({
			kind: "target",
			descriptor: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
		});
		planOcChatgptSyncMock.mockResolvedValue({
			kind: "ready",
			target: {
				scope: "global",
				root: "C:/target",
				accountPath: "C:/target/openai-codex-accounts.json",
				backupRoot: "C:/target/backups",
				source: "default-global",
				resolution: "accounts",
			},
			preview: {
				payload: { version: 3, accounts: [], activeIndex: 0 },
				merged: { version: 3, accounts: [], activeIndex: 0 },
				toAdd: [],
				toUpdate: [],
				toSkip: [],
				unchangedDestinationOnly: [],
				activeSelectionBehavior: "preserve-destination",
			},
			payload: { version: 3, accounts: [], activeIndex: 0 },
			destination: { version: 3, accounts: [], activeIndex: 0 },
		});
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			requireSettingsHotkey("1", { type: "sync" }),
			requireSettingsHotkey("Q", { type: "back" }),
			{ type: "back" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(planOcChatgptSyncMock).toHaveBeenCalledOnce();
		expect(applyOcChatgptSyncMock).not.toHaveBeenCalled();
	});

	it("cancels experimental backup prompt on blank or q input", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		promptQuestionMock.mockResolvedValueOnce("q");
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "backup" },
			{ type: "back" },
			{ type: "back" },
		]);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);
		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(runNamedBackupExportMock).not.toHaveBeenCalled();
	});
	it("drives current settings panels through representative hotkeys and persists each section", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "hotkey-settings@example.com",
				accountId: "acc_hotkey_settings",
				refreshToken: "refresh-hotkey-settings",
				accessToken: "access-hotkey-settings",
			}),
		);
		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			actionAutoReturnMs: 2_000,
			actionPauseOnKey: true,
			menuAutoFetchLimits: true,
			menuQuotaTtlMs: 300_000,
			menuShowStatusBadge: true,
			menuShowCurrentBadge: true,
			menuShowLastUsed: true,
			menuShowQuotaSummary: true,
			menuShowQuotaCooldown: true,
			menuShowFetchStatus: true,
			menuHighlightCurrentRow: true,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
			menuStatuslineFields: ["last-used", "limits", "status"],
			uiThemePreset: "green",
			uiAccentColor: "green",
		});
		loadPluginConfigMock.mockReturnValue({
			preemptiveQuotaEnabled: false,
			preemptiveQuotaRemainingPercent5h: 40,
		});

		const selectSequence = queueSettingsSelectSequence([
			{ type: "account-list" },
			triggerSettingsHotkey("1"),
			triggerSettingsHotkey("m"),
			triggerSettingsHotkey("s"),
			{ type: "summary-fields" },
			triggerSettingsHotkey("]"),
			triggerSettingsHotkey("s"),
			{ type: "behavior" },
			triggerSettingsHotkey("p"),
			triggerSettingsHotkey("l"),
			triggerSettingsHotkey("1"),
			triggerSettingsHotkey("t"),
			triggerSettingsHotkey("s"),
			{ type: "theme" },
			triggerSettingsHotkey("2"),
			{ type: "set-accent", accent: "cyan" },
			triggerSettingsHotkey("s"),
			{ type: "backend" },
			triggerSettingsHotkey("2"),
			triggerSettingsHotkey("1"),
			triggerSettingsHotkey("]"),
			triggerSettingsHotkey("q", { type: "back" }),
			triggerSettingsHotkey("s"),
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(readSettingsHubPanelContract()).toEqual(SETTINGS_HUB_MENU_ORDER);
		expect(selectSequence.remaining()).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalledTimes(4);
		expect(saveDashboardDisplaySettingsMock.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				menuShowStatusBadge: false,
				menuSortMode: "manual",
			}),
		);
		expect(saveDashboardDisplaySettingsMock.mock.calls[1]?.[0]).toEqual(
			expect.objectContaining({
				menuStatuslineFields: ["limits", "last-used", "status"],
			}),
		);
		expect(saveDashboardDisplaySettingsMock.mock.calls[2]?.[0]).toEqual(
			expect.objectContaining({
				actionPauseOnKey: false,
				menuAutoFetchLimits: false,
				actionAutoReturnMs: 1_000,
				menuQuotaTtlMs: 600_000,
			}),
		);
		expect(saveDashboardDisplaySettingsMock.mock.calls[3]?.[0]).toEqual(
			expect.objectContaining({
				uiThemePreset: "blue",
				uiAccentColor: "cyan",
			}),
		);
		expect(savePluginConfigMock).toHaveBeenCalledTimes(1);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				preemptiveQuotaEnabled: true,
				preemptiveQuotaRemainingPercent5h: 41,
			}),
		);
	});

	it("moves guardian controls into experimental settings", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(createSettingsStorage(now));
		const configModule = await import("../lib/config.js");
		const defaults = configModule.getDefaultPluginConfig();
		loadPluginConfigMock.mockReturnValue(structuredClone(defaults));
		const selectSequence = queueSettingsSelectSequence([
			{ type: "experimental" },
			{ type: "toggle-refresh-guardian" },
			{ type: "increase-refresh-interval" },
			{ type: "save" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		// settings-hub-01: pull the increase step from the backend schema rather than a
		// literal so the experimental and backend panels stay unified automatically.
		const { BACKEND_NUMBER_OPTION_BY_KEY } = await import(
			"../lib/codex-manager/backend-settings-schema.js"
		);
		const intervalStep =
			BACKEND_NUMBER_OPTION_BY_KEY.get("proactiveRefreshIntervalMs")?.step ??
			5_000;

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				proactiveRefreshGuardian: !(defaults.proactiveRefreshGuardian ?? false),
				// One increase = one backend-schema step above the default.
				proactiveRefreshIntervalMs:
					(defaults.proactiveRefreshIntervalMs ?? 60000) + intervalStep,
			}),
		);
	});

	it("persists representative backend edits across all current backend categories", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "backend-groups@example.com",
				accountId: "acc_backend_groups",
				refreshToken: "refresh-backend-groups",
				accessToken: "access-backend-groups",
			}),
		);
		const configModule = await import("../lib/config.js");
		const defaults = configModule.getDefaultPluginConfig();
		loadPluginConfigMock.mockReturnValue(structuredClone(defaults));

		const selectSequence = queueSettingsSelectSequence([
			{ type: "backend" },
			{ type: "open-category", key: "session-sync" },
			{ type: "toggle", key: "liveAccountSync" },
			{ type: "bump", key: "liveAccountSyncDebounceMs", direction: 1 },
			{ type: "back" },
			{ type: "open-category", key: "rotation-quota" },
			{ type: "toggle", key: "preemptiveQuotaEnabled" },
			{
				type: "bump",
				key: "preemptiveQuotaRemainingPercent5h",
				direction: 1,
			},
			{ type: "back" },
			{ type: "open-category", key: "refresh-recovery" },
			{ type: "toggle", key: "storageBackupEnabled" },
			{ type: "bump", key: "tokenRefreshSkewMs", direction: 1 },
			{ type: "back" },
			{ type: "open-category", key: "performance-timeouts" },
			{ type: "toggle", key: "parallelProbing" },
			{ type: "bump", key: "fetchTimeoutMs", direction: 1 },
			{ type: "back" },
			{ type: "save" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(savePluginConfigMock).toHaveBeenCalledTimes(1);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				liveAccountSync: !(defaults.liveAccountSync ?? false),
				liveAccountSyncDebounceMs:
					(defaults.liveAccountSyncDebounceMs ?? 50) + 50,
				preemptiveQuotaEnabled: !(defaults.preemptiveQuotaEnabled ?? false),
				preemptiveQuotaRemainingPercent5h:
					(defaults.preemptiveQuotaRemainingPercent5h ?? 0) + 1,
				storageBackupEnabled: !(defaults.storageBackupEnabled ?? false),
				tokenRefreshSkewMs: (defaults.tokenRefreshSkewMs ?? 60_000) + 10_000,
				parallelProbing: !(defaults.parallelProbing ?? false),
				fetchTimeoutMs: (defaults.fetchTimeoutMs ?? 60_000) + 5_000,
			}),
		);
	});

	it("clamps out-of-range backend numbers across all current categories before save", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "backend-clamp@example.com",
				accountId: "acc_backend_clamp",
				refreshToken: "refresh-backend-clamp",
				accessToken: "access-backend-clamp",
			}),
		);
		const configModule = await import("../lib/config.js");
		const defaults = configModule.getDefaultPluginConfig();
		loadPluginConfigMock.mockReturnValue({
			...structuredClone(defaults),
			liveAccountSyncDebounceMs: 0,
			preemptiveQuotaRemainingPercent5h: 999,
			proactiveRefreshBufferMs: 0,
			fetchTimeoutMs: 999_999,
		});

		const selectSequence = queueSettingsSelectSequence([
			{ type: "backend" },
			{ type: "open-category", key: "session-sync" },
			{ type: "bump", key: "liveAccountSyncDebounceMs", direction: -1 },
			{ type: "back" },
			{ type: "open-category", key: "rotation-quota" },
			{
				type: "bump",
				key: "preemptiveQuotaRemainingPercent5h",
				direction: 1,
			},
			{ type: "back" },
			{ type: "open-category", key: "refresh-recovery" },
			{ type: "bump", key: "proactiveRefreshBufferMs", direction: -1 },
			{ type: "back" },
			{ type: "open-category", key: "performance-timeouts" },
			{ type: "bump", key: "fetchTimeoutMs", direction: 1 },
			{ type: "back" },
			{ type: "save" },
			{ type: "back" },
		]);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(selectSequence.remaining()).toBe(0);
		expect(savePluginConfigMock).toHaveBeenCalledTimes(1);
		expect(savePluginConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({
				liveAccountSyncDebounceMs: 50,
				preemptiveQuotaRemainingPercent5h: 100,
				proactiveRefreshBufferMs: 30_000,
				fetchTimeoutMs: 600_000,
			}),
		);
	});

	for (const { panel, mode } of SETTINGS_CANCEL_MATRIX) {
		it(`keeps no-save-on-cancel contract for panel=${panel} mode=${mode}`, async () => {
			const now = Date.now();
			let originalRuntimeTheme: {
				v2Enabled: boolean;
				colorProfile: string;
				glyphMode: string;
				palette: string;
				accent: string;
				colorMode: string;
			} | null = null;
			if (panel === "theme") {
				const runtime = await import("../lib/ui/runtime.js");
				runtime.resetUiRuntimeOptions();
				const snapshot = runtime.getUiRuntimeOptions();
				originalRuntimeTheme = {
					v2Enabled: snapshot.v2Enabled,
					colorProfile: snapshot.colorProfile,
					glyphMode: snapshot.glyphMode,
					palette: snapshot.palette,
					accent: snapshot.accent,
					colorMode: snapshot.colorMode,
				};
			}
			setupInteractiveSettingsLogin(
				createSettingsStorage(now, {
					email: "cancel-settings@example.com",
					accountId: "acc_cancel_settings",
					refreshToken: "refresh-cancel-settings",
					accessToken: "access-cancel-settings",
				}),
			);

			if (mode === "windows-ebusy") {
				const busy = makeErrnoError("busy", "EBUSY");
				saveDashboardDisplaySettingsMock.mockRejectedValue(busy);
				savePluginConfigMock.mockRejectedValue(busy);
			}
			if (mode === "concurrent-save-ordering") {
				const dashboardDeferred = createDeferred<void>();
				const pluginDeferred = createDeferred<void>();
				saveDashboardDisplaySettingsMock.mockImplementation(
					async () => dashboardDeferred.promise,
				);
				savePluginConfigMock.mockImplementation(
					async () => pluginDeferred.promise,
				);
				queueMicrotask(() => {
					dashboardDeferred.resolve(undefined);
					pluginDeferred.resolve(undefined);
				});
			}
			if (mode === "token-refresh-race") {
				const refreshDeferred = createDeferred<{
					type: "success";
					access: string;
					refresh: string;
					expires: number;
				}>();
				refreshQueueMocks.queuedRefresh.mockImplementation(
					async () => refreshDeferred.promise,
				);
				queueMicrotask(() => {
					refreshDeferred.resolve({
						type: "success",
						access: "race-access",
						refresh: "race-refresh",
						expires: now + 3_600_000,
					});
				});
			}

			queueSettingsSelectSequence(createSettingsCancelSequence(panel));

			const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
			const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

			expect(exitCode).toBe(0);
			expect(saveDashboardDisplaySettingsMock).not.toHaveBeenCalled();
			expect(savePluginConfigMock).not.toHaveBeenCalled();
			if (panel === "theme") {
				const runtime = await import("../lib/ui/runtime.js");
				const restored = runtime.getUiRuntimeOptions();
				expect({
					v2Enabled: restored.v2Enabled,
					colorProfile: restored.colorProfile,
					glyphMode: restored.glyphMode,
					palette: restored.palette,
					accent: restored.accent,
					colorMode: restored.colorMode,
				}).toEqual(originalRuntimeTheme);
			}
		});
	}

	it("retries transient EBUSY dashboard save and keeps settings flow alive", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "retry-dashboard@example.com",
				accountId: "acc_retry_dashboard",
				refreshToken: "refresh-retry-dashboard",
				accessToken: "access-retry-dashboard",
			}),
		);

		queueSettingsSelectSequence([
			{ type: "behavior" },
			{ type: "toggle-pause" },
			{ type: "save" },
			{ type: "back" },
		]);

		saveDashboardDisplaySettingsMock
			.mockRejectedValueOnce(makeErrnoError("dashboard busy", "EBUSY"))
			.mockResolvedValueOnce(undefined);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalledTimes(2);
		expect(savePluginConfigMock).not.toHaveBeenCalled();
	});

	it("retries transient 429-like backend save and keeps settings flow alive", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "retry-backend@example.com",
				accountId: "acc_retry_backend",
				refreshToken: "refresh-retry-backend",
				accessToken: "access-retry-backend",
			}),
		);

		queueSettingsSelectSequence([
			{ type: "backend" },
			{ type: "open-category", key: "rotation-quota" },
			{ type: "toggle", key: "preemptiveQuotaEnabled" },
			{ type: "back" },
			{ type: "save" },
			{ type: "back" },
		]);

		const rateLimitError = Object.assign(new Error("rate limited"), {
			status: 429,
			retryAfterMs: 1,
		});
		savePluginConfigMock
			.mockRejectedValueOnce(rateLimitError)
			.mockResolvedValueOnce(undefined);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(savePluginConfigMock).toHaveBeenCalledTimes(2);
	});

	it("does not abort settings flow when dashboard saves keep failing after retries", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "retry-exhausted@example.com",
				accountId: "acc_retry_exhausted",
				refreshToken: "refresh-retry-exhausted",
				accessToken: "access-retry-exhausted",
			}),
		);

		queueSettingsSelectSequence([
			{ type: "theme" },
			{ type: "set-palette", palette: "blue" },
			{ type: "save" },
			{ type: "back" },
		]);

		const rateLimitError = Object.assign(new Error("slow down"), {
			statusCode: 429,
			retryAfterMs: 1,
		});
		saveDashboardDisplaySettingsMock.mockRejectedValue(rateLimitError);
		const warnSpy = silenceConsole("warn");

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalledTimes(4);
		expect(warnSpy).toHaveBeenCalled();
	});

	it("merges behavior edits with latest disk settings to avoid stale overwrite", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "merge-settings@example.com",
				accountId: "acc_merge_settings",
				refreshToken: "refresh-merge-settings",
				accessToken: "access-merge-settings",
			}),
		);
		const initialSettings = {
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			actionAutoReturnMs: 2_000,
			actionPauseOnKey: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
			uiThemePreset: "green",
			uiAccentColor: "green",
		} as const;
		let settingsReadCount = 0;
		loadDashboardDisplaySettingsMock.mockImplementation(async () => {
			settingsReadCount += 1;
			if (settingsReadCount >= 3) {
				return {
					...initialSettings,
					uiThemePreset: "blue",
					uiAccentColor: "cyan",
				};
			}
			return initialSettings;
		});

		queueSettingsSelectSequence([
			{ type: "behavior" },
			{ type: "toggle-pause" },
			{ type: "save" },
			{ type: "back" },
		]);

		saveDashboardDisplaySettingsMock.mockResolvedValue(undefined);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalledWith(
			expect.objectContaining({
				uiThemePreset: "blue",
				uiAccentColor: "cyan",
				actionPauseOnKey: false,
			}),
		);
	});

	it("resets only focused panel fields and preserves unrelated draft settings", async () => {
		const now = Date.now();
		setupInteractiveSettingsLogin(
			createSettingsStorage(now, {
				email: "panel-reset@example.com",
				accountId: "acc_panel_reset",
				refreshToken: "refresh-panel-reset",
				accessToken: "access-panel-reset",
			}),
		);

		loadDashboardDisplaySettingsMock.mockResolvedValue({
			showPerAccountRows: true,
			showQuotaDetails: true,
			showForecastReasons: true,
			showRecommendations: true,
			showLiveProbeNotes: true,
			actionAutoReturnMs: 2_000,
			actionPauseOnKey: true,
			menuAutoFetchLimits: true,
			menuSortEnabled: true,
			menuSortMode: "ready-first",
			menuSortPinCurrent: true,
			menuSortQuickSwitchVisibleRow: true,
			menuShowStatusBadge: false,
			uiThemePreset: "blue",
			uiAccentColor: "cyan",
		});

		queueSettingsSelectSequence([
			{ type: "account-list" },
			{ type: "reset" },
			{ type: "save" },
			{ type: "back" },
		]);

		saveDashboardDisplaySettingsMock.mockResolvedValue(undefined);

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(saveDashboardDisplaySettingsMock).toHaveBeenCalledWith(
			expect.objectContaining({
				uiThemePreset: "blue",
				uiAccentColor: "cyan",
			}),
		);
	});

	it("keeps last account enabled during fix to avoid lockout", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "solo@example.com",
					refreshToken: "refresh-solo",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "failed",
			reason: "http_error",
			statusCode: 401,
			message: "unauthorized",
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--json"]);
		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.enabled).toBe(
			true,
		);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			reports: Array<{ outcome: string; message: string }>;
		};
		expect(payload.reports[0]?.outcome).toBe("warning-soft-failure");
		expect(payload.reports[0]?.message).toContain("avoid lockout");
	});

	it("runs live fix path with probe success and probe fallback warning", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-ok@example.com",
					accountId: "acc_live_ok",
					refreshToken: "refresh-live-ok",
					accessToken: "access-live-ok",
					expiresAt: now + 3_600_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "live-warn@example.com",
					accountId: "acc_live_warn",
					refreshToken: "refresh-live-warn",
					accessToken: "access-live-warn",
					expiresAt: now - 5_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-live-warn-next",
			refresh: "refresh-live-warn-next",
			expires: now + 7_200_000,
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockRejectedValueOnce(new Error("live probe temporary failure"));

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"fix",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			reports: Array<{ outcome: string; message: string }>;
		};
		expect(
			payload.reports.filter((report) => report.outcome === "healthy"),
		).toHaveLength(1);
		expect(
			payload.reports.some(
				(report) =>
					report.outcome === "healthy" &&
					report.message.includes("live session OK"),
			),
		).toBe(true);
		expect(
			payload.reports.some(
				(report) =>
					report.outcome === "warning-soft-failure" &&
					report.message.includes("refresh succeeded but live probe failed"),
			),
		).toBe(true);
	});

	it("does not mutate loaded quota cache when live fix account save fails", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-fix@example.com",
					accountId: "acc_live_fix",
					refreshToken: "refresh-live-fix",
					accessToken: "access-live-fix",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-live-fix-next",
			refresh: "refresh-live-fix-next",
			expires: now + 7_200_000,
		});
		storageMocks.saveAccounts.mockRejectedValueOnce(
			makeErrnoError("save failed", "EBUSY"),
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		await expect(
			runCodexMultiAuthCli(["auth", "fix", "--live", "--json"]),
		).rejects.toMatchObject({
			code: "EBUSY",
			message: "save failed",
		});
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(quotaCacheMocks.saveQuotaCache).not.toHaveBeenCalled();
	});

	it("does not mutate loaded quota cache when live fix display save fails", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-fix@example.com",
					accountId: "acc_live_fix",
					refreshToken: "refresh-live-fix",
					accessToken: "access-live-fix",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 35,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 22,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		quotaCacheMocks.saveQuotaCache.mockRejectedValueOnce(
			makeErrnoError("save failed", "EBUSY"),
		);
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		// A failed display-mode quota cache save is now downgraded to a
		// partial-success warning (account fixes were already committed
		// when this code path runs); the run resolves to 0 instead of
		// rejecting. The loaded cache must still NOT be mutated.
		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--live"]);
		expect(exitCode).toBe(0);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_live_fix: {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					planType: undefined,
					primary: {
						usedPercent: 35,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 22,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
	});

	it("treats a quota cache save failure as a partial-success warning, not a hard failure", async () => {
		// Account-storage fixes are committed first; if saveQuotaCache then
		// hits EBUSY/EPERM on Windows the run must NOT reject — that would
		// turn a partial-success into a hard failure after the primary fix
		// already landed. Instead the run continues and surfaces the cache
		// error via quotaCacheSaveError in the JSON payload.
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-fix@example.com",
					accountId: "acc_live_fix",
					refreshToken: "refresh-live-fix",
					accessToken: "access-live-fix-stale",
					// Stale → forces a refresh → forces saveAccounts to commit
					// the new tokens BEFORE the quota cache save attempt.
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-live-fix-fresh",
			refresh: "refresh-live-fix-next",
			expires: now + 60 * 60 * 1000,
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: { usedPercent: 35, windowMinutes: 300, resetAtMs: now + 1_000 },
			secondary: { usedPercent: 22, windowMinutes: 10080, resetAtMs: now + 2_000 },
		});

		const ebusy = Object.assign(new Error("EBUSY: resource busy"), {
			code: "EBUSY",
		});
		quotaCacheMocks.saveQuotaCache.mockRejectedValueOnce(ebusy);

		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--live", "--json"]);

		// Run completes successfully even though the cache write threw.
		expect(exitCode).toBe(0);

		// Primary fix MUST have been persisted before the quota-cache failure
		// downgraded the run to partial-success. saveAccounts is called from
		// inside withAccountStorageTransaction, which runs strictly before
		// saveQuotaCache. Asserting both call counts pins that ordering.
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		const persistedAccounts = storageMocks.saveAccounts.mock.calls[0]?.[0] as {
			accounts: Array<{ accessToken?: string; refreshToken?: string }>;
		};
		expect(persistedAccounts.accounts[0]?.accessToken).toBe(
			"access-live-fix-fresh",
		);
		expect(persistedAccounts.accounts[0]?.refreshToken).toBe(
			"refresh-live-fix-next",
		);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);

		// JSON payload surfaces the cache save error so callers can act on it.
		const firstCall = logSpy.mock.calls[0]?.[0];
		const payload = JSON.parse(String(firstCall)) as {
			quotaCacheSaveError: string | null;
			quotaCacheChanged: boolean;
		};
		expect(payload.quotaCacheChanged).toBe(true);
		expect(payload.quotaCacheSaveError).toContain("EBUSY");
	});

	it("persists the working quota cache for live fix display mode", async () => {
		const now = Date.now();
		const originalQuotaCache = {
			byAccountId: {},
			byEmail: {},
		};
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "live-fix@example.com",
					accountId: "acc_live_fix",
					refreshToken: "refresh-live-fix",
					accessToken: "access-live-fix",
					expiresAt: now + 60 * 60 * 1000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValueOnce(originalQuotaCache);
		quotaProbeMocks.fetchCodexQuotaSnapshot.mockResolvedValueOnce({
			status: 200,
			model: "gpt-5-codex",
			primary: {
				usedPercent: 35,
				windowMinutes: 300,
				resetAtMs: now + 1_000,
			},
			secondary: {
				usedPercent: 22,
				windowMinutes: 10080,
				resetAtMs: now + 2_000,
			},
		});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli(["auth", "fix", "--live"]);

		expect(exitCode).toBe(0);
		expect(originalQuotaCache).toEqual({
			byAccountId: {},
			byEmail: {},
		});
		expect(storageMocks.saveAccounts).not.toHaveBeenCalled();
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				acc_live_fix: {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					planType: undefined,
					primary: {
						usedPercent: 35,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 22,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("Auto-fix scan"),
			),
		).toBe(true);
	});

	it("recomputes live quota fallback state after refresh changes a shared-workspace email", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha-stale",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"owner@example.com": {
					updatedAt: now - 5_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 95,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 95,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountId).mockImplementation(
			(accessToken?: string) => {
				if (accessToken === "access-alpha-stale") return "shared-workspace";
				if (accessToken === "access-alpha-refreshed") return "shared-workspace";
				if (accessToken === "access-beta") return "shared-workspace";
				return "acc_test";
			},
		);
		vi.mocked(accountsModule.extractAccountEmail).mockImplementation(
			(accessToken?: string) => {
				if (accessToken === "access-alpha-refreshed")
					return "owner@example.com";
				return undefined;
			},
		);
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"fix",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.email).toBe(
			"owner@example.com",
		);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			reports: Array<{ outcome: string; message: string }>;
		};
		expect(
			payload.reports.filter((report) => report.outcome === "healthy"),
		).toHaveLength(2);
	});

	it("prunes stale quota email cache entries during auth fix after refresh changes a shared-workspace email", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "alpha@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha-stale",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "beta@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"alpha@example.com": {
					updatedAt: now - 10_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 15,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 5,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});
		const accountsModule = await import("../lib/accounts.js");
		const extractAccountIdMock = vi.mocked(accountsModule.extractAccountId);
		const extractAccountEmailMock = vi.mocked(
			accountsModule.extractAccountEmail,
		);
		extractAccountIdMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-stale") return "shared-workspace";
			if (accessToken === "access-alpha-refreshed") return "shared-workspace";
			if (accessToken === "access-beta") return "shared-workspace";
			return "acc_test";
		});
		extractAccountEmailMock.mockImplementation((accessToken?: string) => {
			if (accessToken === "access-alpha-refreshed") return "owner@example.com";
			return undefined;
		});
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 25,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		try {
			const exitCode = await runCodexMultiAuthCli([
				"auth",
				"fix",
				"--live",
				"--json",
			]);

			expect(exitCode).toBe(0);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
			expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
				byAccountId: {},
				byEmail: {
					"beta@example.com": {
						updatedAt: expect.any(Number),
						status: 200,
						model: "gpt-5-codex",
						planType: undefined,
						primary: {
							usedPercent: 70,
							windowMinutes: 300,
							resetAtMs: now + 3_000,
						},
						secondary: {
							usedPercent: 40,
							windowMinutes: 10080,
							resetAtMs: now + 4_000,
						},
					},
					"owner@example.com": {
						updatedAt: expect.any(Number),
						status: 200,
						model: "gpt-5-codex",
						planType: undefined,
						primary: {
							usedPercent: 25,
							windowMinutes: 300,
							resetAtMs: now + 1_000,
						},
						secondary: {
							usedPercent: 10,
							windowMinutes: 10080,
							resetAtMs: now + 2_000,
						},
					},
				},
			}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));

			const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
				reports: Array<{ outcome: string }>;
			};
			expect(
				payload.reports.filter((report) => report.outcome === "healthy"),
			).toHaveLength(2);
		} finally {
			extractAccountIdMock.mockReset();
			extractAccountIdMock.mockImplementation(() => "acc_test");
			extractAccountEmailMock.mockReset();
			extractAccountEmailMock.mockImplementation(() => undefined);
		}
	});

	it("recomputes live quota fallback state after refresh changes accountId for the same email", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValueOnce({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "owner@example.com",
					accountId: "shared-workspace",
					refreshToken: "refresh-alpha",
					accessToken: "access-alpha-stale",
					expiresAt: now - 5_000,
					addedAt: now - 5_000,
					lastUsed: now - 5_000,
					enabled: true,
				},
				{
					email: "owner@example.com",
					accountId: "workspace-beta",
					refreshToken: "refresh-beta",
					accessToken: "access-beta",
					expiresAt: now + 3_600_000,
					addedAt: now - 4_000,
					lastUsed: now - 4_000,
					enabled: true,
				},
			],
		});
		quotaCacheMocks.loadQuotaCache.mockResolvedValue({
			byAccountId: {},
			byEmail: {
				"owner@example.com": {
					updatedAt: now - 5_000,
					status: 200,
					model: "gpt-5-codex",
					primary: {
						usedPercent: 95,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 95,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
			},
		});
		refreshQueueMocks.queuedRefresh.mockResolvedValueOnce({
			type: "success",
			access: "access-alpha-refreshed",
			refresh: "refresh-alpha-next",
			expires: now + 7_200_000,
			idToken: "id-token-alpha",
		});
		const accountsModule = await import("../lib/accounts.js");
		vi.mocked(accountsModule.extractAccountId).mockImplementation(
			(accessToken?: string) => {
				if (accessToken === "access-alpha-stale") return "shared-workspace";
				if (accessToken === "access-alpha-refreshed") return "workspace-alpha";
				if (accessToken === "access-beta") return "workspace-beta";
				return "acc_test";
			},
		);
		vi.mocked(accountsModule.extractAccountEmail).mockImplementation(
			(accessToken?: string) => {
				if (accessToken === "access-alpha-refreshed")
					return "owner@example.com";
				return undefined;
			},
		);
		quotaProbeMocks.fetchCodexQuotaSnapshot
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 20,
					windowMinutes: 300,
					resetAtMs: now + 1_000,
				},
				secondary: {
					usedPercent: 10,
					windowMinutes: 10080,
					resetAtMs: now + 2_000,
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				model: "gpt-5-codex",
				primary: {
					usedPercent: 70,
					windowMinutes: 300,
					resetAtMs: now + 3_000,
				},
				secondary: {
					usedPercent: 40,
					windowMinutes: 10080,
					resetAtMs: now + 4_000,
				},
			});
		const logSpy = silenceConsole("log");
		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");

		const exitCode = await runCodexMultiAuthCli([
			"auth",
			"fix",
			"--live",
			"--json",
		]);

		expect(exitCode).toBe(0);
		expect(refreshQueueMocks.queuedRefresh).toHaveBeenCalledTimes(1);
		expect(quotaProbeMocks.fetchCodexQuotaSnapshot).toHaveBeenCalledTimes(2);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledTimes(1);
		expect(quotaCacheMocks.saveQuotaCache).toHaveBeenCalledWith({
			byAccountId: {
				"workspace-alpha": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					planType: undefined,
					primary: {
						usedPercent: 20,
						windowMinutes: 300,
						resetAtMs: now + 1_000,
					},
					secondary: {
						usedPercent: 10,
						windowMinutes: 10080,
						resetAtMs: now + 2_000,
					},
				},
				"workspace-beta": {
					updatedAt: expect.any(Number),
					status: 200,
					model: "gpt-5-codex",
					planType: undefined,
					primary: {
						usedPercent: 70,
						windowMinutes: 300,
						resetAtMs: now + 3_000,
					},
					secondary: {
						usedPercent: 40,
						windowMinutes: 10080,
						resetAtMs: now + 4_000,
					},
				},
			},
			byEmail: {},
		}, expect.objectContaining({byAccountId: expect.any(Object), byEmail: expect.any(Object)}));
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.accountId).toBe(
			"workspace-alpha",
		);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
			reports: Array<{ outcome: string; message: string }>;
		};
		expect(
			payload.reports.filter((report) => report.outcome === "healthy"),
		).toHaveLength(2);
	});

	it("deletes an account from manage mode and persists storage", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 1,
			activeIndexByFamily: { codex: 1 },
			accounts: [
				{
					email: "first@example.com",
					refreshToken: "refresh-first",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
					enabled: true,
				},
				{
					email: "second@example.com",
					refreshToken: "refresh-second",
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "third@example.com",
					refreshToken: "refresh-third",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "manage", deleteAccountIndex: 1 })
			.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts).toHaveLength(2);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.email).toBe(
			"first@example.com",
		);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[1]?.email).toBe(
			"third@example.com",
		);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.activeIndex).toBe(1);
		expect(
			storageMocks.saveAccounts.mock.calls[0]?.[0]?.activeIndexByFamily?.codex,
		).toBe(1);
	});

	it("preserves the active selection when deleting a different account", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 2,
			activeIndexByFamily: { codex: 2 },
			accounts: [
				{
					email: "first@example.com",
					refreshToken: "refresh-first",
					addedAt: now - 3_000,
					lastUsed: now - 3_000,
					enabled: true,
				},
				{
					email: "second@example.com",
					refreshToken: "refresh-second",
					addedAt: now - 2_000,
					lastUsed: now - 2_000,
					enabled: true,
				},
				{
					email: "third@example.com",
					refreshToken: "refresh-third",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "manage", deleteAccountIndex: 1 })
			.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts).toHaveLength(2);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.activeIndex).toBe(1);
		expect(
			storageMocks.saveAccounts.mock.calls[0]?.[0]?.activeIndexByFamily?.codex,
		).toBe(1);
	});

	it("toggles account enabled state from manage mode", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue({
			version: 3,
			activeIndex: 0,
			activeIndexByFamily: { codex: 0 },
			accounts: [
				{
					email: "toggle@example.com",
					refreshToken: "refresh-toggle",
					addedAt: now - 1_000,
					lastUsed: now - 1_000,
					enabled: true,
				},
			],
		});
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "manage", toggleAccountIndex: 0 })
			.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(storageMocks.saveAccounts).toHaveBeenCalledTimes(1);
		expect(storageMocks.saveAccounts.mock.calls[0]?.[0]?.accounts?.[0]?.enabled).toBe(
			false,
		);
	});

	it("keeps settings unchanged in non-interactive mode and returns to menu", async () => {
		const now = Date.now();
		storageMocks.loadAccounts.mockResolvedValue(
			createSettingsStorage(now, {
				email: "non-tty@example.com",
				accountId: "acc_non_tty",
				refreshToken: "refresh-non-tty",
				accessToken: "access-non-tty",
			}),
		);
		promptLoginModeMock
			.mockResolvedValueOnce({ mode: "settings" })
			.mockResolvedValueOnce({ mode: "cancel" });

		const { runCodexMultiAuthCli } = await import("../lib/codex-manager.js");
		const exitCode = await runCodexMultiAuthCli(["auth", "login"]);

		expect(exitCode).toBe(0);
		expect(uiMocks.select).not.toHaveBeenCalled();
		expect(saveDashboardDisplaySettingsMock).not.toHaveBeenCalled();
		expect(savePluginConfigMock).not.toHaveBeenCalled();
	});
});
