import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeWithRetry } from "./helpers/remove-with-retry.js";

describe("usage ledger core", () => {
	let tempDir: string;
	let originalDir: string | undefined;

	beforeEach(async () => {
		originalDir = process.env.CODEX_MULTI_AUTH_DIR;
		tempDir = await fs.mkdtemp(join(tmpdir(), "codex-usage-ledger-"));
		process.env.CODEX_MULTI_AUTH_DIR = tempDir;
		vi.resetModules();
	});

	afterEach(async () => {
		if (originalDir === undefined) {
			delete process.env.CODEX_MULTI_AUTH_DIR;
		} else {
			process.env.CODEX_MULTI_AUTH_DIR = originalDir;
		}
		await removeWithRetry(tempDir, { recursive: true, force: true });
	});

	it("appends normalized JSONL rows without raw email or account identifiers", async () => {
		const {
			appendUsageLedgerRow,
			getUsageLedgerPaths,
			readUsageLedgerRows,
		} = await import("../lib/usage/index.js");

		const row = await appendUsageLedgerRow({
			id: "row-1",
			createdAt: 1_700_000_000_000,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: " gpt-5.3-codex ",
			accountId: "acct_sensitive_123",
			email: "Owner@Example.com",
			accountIndex: 2,
			requestId: "req_123",
			statusCode: 200,
			durationMs: 123.9,
			inputTokens: 1_000,
			outputTokens: 200,
			cachedInputTokens: 50,
			reasoningTokens: 25,
		});

		expect(row.model).toBe("gpt-5.3-codex");
		expect(row.account?.accountHash).toMatch(/^sha256:/);
		expect(row.account?.emailHash).toMatch(/^sha256:/);
		expect(row.account?.index).toBe(2);
		expect(row.tokens.totalTokens).toBe(1_225);
		expect(row.tokens.cachedInputTokens).toBe(50);
		expect(row.costUsd).toBeGreaterThan(0);

		const raw = await fs.readFile(getUsageLedgerPaths().current, "utf8");
		expect(raw).toContain('"version":1');
		expect(raw).not.toContain("acct_sensitive_123");
		expect(raw).not.toContain("Owner@Example.com");
		expect(raw).not.toContain("owner@example.com");

		await expect(readUsageLedgerRows()).resolves.toEqual([row]);
	});

	it("isolates cached ledger rows from caller mutation", async () => {
		const { appendUsageLedgerRow, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const row = await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
			inputTokens: 1,
			outputTokens: 1,
		});

		const first = await readUsageLedgerRows();
		first[0]!.model = "mutated";
		first[0]!.tokens.totalTokens = 999_999;
		if (first[0]!.account) first[0]!.account.index = 99;

		expect(await readUsageLedgerRows()).toEqual([row]);
	});

	it("observes appended rows without re-reading unchanged archived rows", async () => {
		const { appendUsageLedgerRow, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const first = await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual([first.id]);
		const second = await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual([first.id, second.id]);
	});

	it("extends the parsed-row cache after in-process appends", async () => {
		const { appendUsageLedgerRow, readUsageLedgerRows } = await import("../lib/usage/index.js");
		await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});
		await readUsageLedgerRows();
		const readSpy = vi.spyOn(fs, "readFile");
		try {
			const second = await appendUsageLedgerRow({
				source: "runtime-proxy",
				operation: "responses",
				outcome: "success",
				model: "gpt-5.3-codex",
			});
			expect((await readUsageLedgerRows()).at(-1)?.id).toBe(second.id);
			expect(readSpy).not.toHaveBeenCalled();
		} finally {
			readSpy.mockRestore();
		}
	});

	it("reparses the ledger after an external append instead of extending a stale cache", async () => {
		const { appendUsageLedgerRow, getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});
		await readUsageLedgerRows();
		const external = `${JSON.stringify({
			version: 1,
			id: "external-row",
			createdAt: 2,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`;
		await fs.appendFile(getUsageLedgerPaths().current, external, "utf8");
		await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});

		expect((await readUsageLedgerRows()).map((row) => row.id)).toContain("external-row");
	});

	it("does not extend stale rows after ledger rotation recreates the current file", async () => {
		const { appendUsageLedgerRow, getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const makeLine = (id: string) => `${JSON.stringify({
			version: 1,
			id,
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`;
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		const firstLine = makeLine("rotated-row");
		await fs.writeFile(current, firstLine);
		await readUsageLedgerRows({ includeArchives: true });
		await fs.rename(current, join(dir, "usage-ledger.20240101T000000000Z.jsonl"));

		let replacementId = "r";
		while (makeLine(replacementId).length < firstLine.length) {
			replacementId += "x";
		}
		expect(makeLine(replacementId).length).toBe(firstLine.length);
		await fs.writeFile(current, makeLine(replacementId));
		const appended = await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});

		const rows = await readUsageLedgerRows({ includeArchives: true });
		expect(rows.filter((row) => row.id === "rotated-row")).toHaveLength(1);
		expect(rows.some((row) => row.id === replacementId)).toBe(true);
		expect(rows.some((row) => row.id === appended.id)).toBe(true);
	});

	it("does not extend the cache onto an unterminated partial row", async () => {
		const { appendUsageLedgerRow, getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const partialLine = JSON.stringify({
			version: 1,
			id: "partial-row",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		});
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(current, partialLine);
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual(["partial-row"]);
		const appended = await appendUsageLedgerRow({
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5.3-codex",
		});

		const ids = (await readUsageLedgerRows()).map((row) => row.id);
		expect(ids).not.toContain("partial-row");
		expect(ids).not.toContain(appended.id);
	});

	it("retries transient stat failures before reading ledger rows", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(current, `${JSON.stringify({
			version: 1,
			id: "transient-stat-row",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`);
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual(["transient-stat-row"]);
		const statSpy = vi.spyOn(fs, "stat");
		statSpy.mockImplementationOnce(async () => {
			const error = new Error("busy") as NodeJS.ErrnoException;
			error.code = "EPERM";
			throw error;
		});
		try {
			expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual(["transient-stat-row"]);
		} finally {
			statSpy.mockRestore();
		}
	});

	it("does not retain parsed rows for ledgers beyond the cache byte budget", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		const row = {
			version: 1,
			id: "oversized-ledger-row",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		};
		await fs.writeFile(current, `${JSON.stringify(row)}
`.repeat(50_000));
		const first = await readUsageLedgerRows();
		first[0]!.id = "mutated-caller-row";
		const second = await readUsageLedgerRows();
		expect(second[0]?.id).toBe("oversized-ledger-row");
	});

	it("rescans archives when rotation replaces the active ledger before read", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		const line = `${JSON.stringify({
			version: 1,
			id: "rotated-before-replacement-read",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}\n`;
		await fs.writeFile(current, line);
		const originalOpen = fs.open;
		let injectedRotation = false;
		const openSpy = vi.spyOn(fs, "open");
		openSpy.mockImplementationOnce(async (path, flags) => {
			if (String(path) === current && !injectedRotation) {
				injectedRotation = true;
				await fs.rename(current, join(dir, "usage-ledger.20240101T000000000Z.jsonl"));
				await fs.writeFile(current, "");
			}
			return originalOpen(path, flags);
		});
		try {
			expect((await readUsageLedgerRows({ includeArchives: true })).map((row) => row.id)).toEqual([
				"rotated-before-replacement-read",
			]);
			expect(injectedRotation).toBe(true);
		} finally {
			openSpy.mockRestore();
		}
	});

	it("does not double count rows when rotation follows a successful active read", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(current, `${JSON.stringify({
			version: 1,
			id: "read-before-rotation",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}\n`);
		const originalOpen = fs.open;
		let injectedRotation = false;
		const openSpy = vi.spyOn(fs, "open");
		openSpy.mockImplementationOnce(async (path, flags) => {
			const handle = await originalOpen(path, flags);
			if (String(path) === current) {
				const originalHandleReadFile = handle.readFile.bind(handle);
				handle.readFile = async (options?: never) => {
					const content = await originalHandleReadFile(options);
					if (!injectedRotation) {
						injectedRotation = true;
						await fs.rename(current, join(dir, "usage-ledger.20240101T000000000Z.jsonl"));
					}
					return content;
				};
			}
			return handle;
		});
		try {
			expect((await readUsageLedgerRows({ includeArchives: true })).map((row) => row.id)).toEqual([
				"read-before-rotation",
			]);
			expect(injectedRotation).toBe(true);
		} finally {
			openSpy.mockRestore();
		}
	});

	it("rescans archives when rotation hides the active ledger mid-read", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(current, `${JSON.stringify({
			version: 1,
			id: "rotated-during-read",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`);
		const originalStat = fs.stat;
		const statSpy = vi.spyOn(fs, "stat");
		statSpy.mockImplementationOnce(async (path, options) => {
			if (String(path) === current) {
				await fs.rename(current, join(dir, "usage-ledger.20240101T000000000Z.jsonl"));
				const error = new Error("missing") as NodeJS.ErrnoException;
				error.code = "ENOENT";
				throw error;
			}
			return originalStat(path, options);
		});
		try {
			expect((await readUsageLedgerRows({ includeArchives: true })).map((row) => row.id)).toEqual([
				"rotated-during-read",
			]);
		} finally {
			statSpy.mockRestore();
		}
	});

	it("keeps cached archived rows usable when a scan exceeds the cache capacity", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		await fs.mkdir(dir, { recursive: true });
		const line = `${JSON.stringify({
			version: 1,
			id: "row",
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`;
		for (let index = 0; index < 33; index += 1) {
			await fs.writeFile(join(dir, `usage-ledger.20240101T00000${String(index).padStart(2, "0")}Z.jsonl`), line);
		}
		await fs.writeFile(current, line);

		await readUsageLedgerRows({ includeArchives: true });
		const readSpy = vi.spyOn(fs, "readFile");
		try {
			await readUsageLedgerRows({ includeArchives: true });
			expect(readSpy.mock.calls.length).toBeLessThan(10);
		} finally {
			readSpy.mockRestore();
		}
	});

	it("detects atomic ledger replacement even when row sizes match", async () => {
		const { getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		const makeRow = (id: string) => `${JSON.stringify({
			version: 1,
			id,
			createdAt: 1,
			source: "runtime-proxy",
			operation: "responses",
			outcome: "success",
			model: "gpt-5",
			projectKey: null,
			account: null,
			requestId: null,
			statusCode: 200,
			errorCode: null,
			durationMs: 1,
			tokens: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 2 },
			costUsd: 0,
		})}
`;
		const first = makeRow("same-size-row-a");
		const second = makeRow("same-size-row-b");
		expect(second.length).toBe(first.length);
		const { current } = getUsageLedgerPaths();
		await fs.mkdir(join(tempDir, "usage"), { recursive: true });
		await fs.writeFile(current, first);
		expect((await readUsageLedgerRows())[0]?.id).toBe("same-size-row-a");
		const replacement = `${current}.replacement`;
		await fs.writeFile(replacement, second);
		await fs.rename(replacement, current);
		expect((await readUsageLedgerRows())[0]?.id).toBe("same-size-row-b");
	});

	it("round-trips image accounting without storing request bodies or raw identity", async () => {
		const { appendUsageLedgerRow, readUsageLedgerRows, getUsageLedgerPaths } = await import("../lib/usage/index.js");
		const row = await appendUsageLedgerRow({
			source: "runtime-proxy", operation: "images", outcome: "success",
			model: "gpt-image-2", statusCode: 200, accountId: "synthetic-image-account",
			email: "image@example.test", accountIndex: 0,
		});
		expect(row.operation).toBe("images");
		await expect(readUsageLedgerRows()).resolves.toEqual([row]);
		const raw = await fs.readFile(getUsageLedgerPaths().current, "utf8");
		expect(raw).not.toContain("synthetic-image-account");
		expect(raw).not.toContain("image@example.test");
		expect(raw).not.toContain("b64_json");
	});

	it("summarizes usage by model and applies date filters", async () => {
		const { appendUsageLedgerRow, summarizeUsageLedger } = await import(
			"../lib/usage/index.js"
		);

		await appendUsageLedgerRow({
			id: "old",
			createdAt: 100,
			outcome: "success",
			model: "gpt-5.3-codex",
			inputTokens: 100,
			outputTokens: 10,
		});
		await appendUsageLedgerRow({
			id: "new-success",
			createdAt: 200,
			outcome: "success",
			model: "gpt-5.3-codex",
			inputTokens: 200,
			outputTokens: 20,
		});
		await appendUsageLedgerRow({
			id: "new-failure",
			createdAt: 300,
			outcome: "failure",
			model: "gpt-5.5",
			inputTokens: 50,
			outputTokens: 5,
		});

		const summary = await summarizeUsageLedger({ since: 150, by: "model" });

		expect(summary.totals.requests).toBe(2);
		expect(summary.totals.successes).toBe(1);
		expect(summary.totals.failures).toBe(1);
		expect(summary.totals.inputTokens).toBe(250);
		expect(summary.buckets.map((bucket) => bucket.key)).toEqual([
			"gpt-5.3-codex",
			"gpt-5.5",
		]);
		expect(summary.buckets[0]?.requests).toBe(1);
	});

	it("rotates the current ledger and can include archived rows", async () => {
		const {
			appendUsageLedgerRow,
			getUsageLedgerPaths,
			readUsageLedgerRows,
			rotateUsageLedger,
		} = await import("../lib/usage/index.js");

		await appendUsageLedgerRow({
			id: "before-rotate",
			createdAt: 100,
			outcome: "success",
			model: "gpt-5.3-codex",
		});
		const lockPath = `${getUsageLedgerPaths().current}.lock`;
		await fs.writeFile(lockPath, "stale\n", "utf8");
		const staleDate = new Date(Date.now() - 60_000);
		await fs.utimes(lockPath, staleDate, staleDate);

		const rotated = await rotateUsageLedger({
			now: Date.UTC(2026, 0, 2, 3, 4, 5, 6),
		});

		expect(rotated).toContain("usage-ledger.20260102T030405006Z.jsonl");
		await expect(fs.stat(lockPath)).rejects.toThrow();
		await expect(fs.stat(getUsageLedgerPaths().current)).rejects.toThrow();

		await appendUsageLedgerRow({
			id: "after-rotate",
			createdAt: 200,
			outcome: "success",
			model: "gpt-5.5",
		});

		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual([
			"after-rotate",
		]);
		expect(
			(await readUsageLedgerRows({ includeArchives: true })).map(
				(row) => row.id,
			),
		).toEqual(["before-rotate", "after-rotate"]);
	});

	it("recreates a prepared directory removed before the next append", async () => {
		const { appendUsageLedgerRow, getUsageLedgerPaths, readUsageLedgerRows } = await import("../lib/usage/index.js");
		await appendUsageLedgerRow({ id: "before-remove", outcome: "success" });
		await removeWithRetry(getUsageLedgerPaths().dir, { recursive: true, force: true });
		await appendUsageLedgerRow({ id: "after-remove", outcome: "success" });
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual(["after-remove"]);
	});

	it("rotation tolerates a prepared directory removed before locking", async () => {
		const { appendUsageLedgerRow, getUsageLedgerPaths, rotateUsageLedger } = await import("../lib/usage/index.js");
		await appendUsageLedgerRow({ id: "before-remove", outcome: "success" });
		await removeWithRetry(getUsageLedgerPaths().dir, { recursive: true, force: true });
		await expect(rotateUsageLedger()).resolves.toBeNull();
	});

	it("skips rotation when below the configured byte threshold", async () => {
		const { appendUsageLedgerRow, rotateUsageLedger } = await import(
			"../lib/usage/index.js"
		);

		await appendUsageLedgerRow({
			id: "small",
			createdAt: 100,
			outcome: "success",
		});

		await expect(
			rotateUsageLedger({ ifLargerThanBytes: 1_000_000 }),
		).resolves.toBeNull();
	});

	it("retries transient lock close failures before removing the lock", async () => {
		const realOpen = fs.open.bind(fs);
		const openSpy = vi.spyOn(fs, "open");
		openSpy.mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
			const handle = await realOpen(...args);
			let closeAttempts = 0;
			return new Proxy(handle, {
				get(target, property, receiver) {
					if (property === "close") {
						return async () => {
							closeAttempts += 1;
							if (closeAttempts === 1) {
								throw Object.assign(new Error("close busy"), { code: "EBUSY" });
							}
							return target.close();
						};
					}
					return Reflect.get(target, property, receiver);
				},
			}) as Awaited<ReturnType<typeof fs.open>>;
		});
		const { appendUsageLedgerRow, getUsageLedgerPaths } = await import(
			"../lib/usage/index.js"
		);

		await appendUsageLedgerRow({ id: "close-retry", outcome: "success" });

		const paths = getUsageLedgerPaths();
		await expect(fs.access(`${paths.current}.lock`)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("exports pricing helpers with deterministic estimates", async () => {
		const { estimateUsageCostUsd, getUsageModelPricing, listUsageModelPricing } =
			await import("../lib/usage/index.js");

		expect(Object.keys(listUsageModelPricing())).toContain("gpt-6.1-sol");
		// Bare aliases reach the ledger raw (the proxy records the client's model
		// string verbatim) but price through their canonical card — an unresolved
		// alias would read as unpriced and fail a cost budget closed.
		expect(getUsageModelPricing("gpt-6.1")).toEqual(
			getUsageModelPricing("gpt-6.1-sol"),
		);
		expect(getUsageModelPricing("gpt-6")).toEqual(
			getUsageModelPricing("gpt-6-astra"),
		);
		expect(getUsageModelPricing("gpt-5.6")).toEqual(
			getUsageModelPricing("gpt-5.6-sol"),
		);
		expect(getUsageModelPricing("gpt-6.1-sol-max")).toEqual(
			getUsageModelPricing("gpt-6.1-sol"),
		);
		expect(
			estimateUsageCostUsd("gpt-6.1", {
				inputTokens: 100_000,
				outputTokens: 1_000_000,
				cachedInputTokens: 0,
				reasoningTokens: 0,
				totalTokens: 1_100_000,
			}),
		).toBeCloseTo(10.2, 10);
		// GPT-6.2 Sol has an explicit pricing card; unknown ids still price as
		// unknown rather than at the default's rate.
		expect(getUsageModelPricing("gpt-6.2-sol")?.inputUsdPerMillion).toBe(2);
		// Retired gpt-5.5 prices through its replacement card (gpt-6-sol);
		// 1M input crosses the 272K long-context threshold ($4/$15/$0.40).
		expect(
			estimateUsageCostUsd("gpt-5.5", {
				inputTokens: 1_000_000,
				outputTokens: 1_000_000,
				cachedInputTokens: 1_000_000,
				reasoningTokens: 1_000_000,
				totalTokens: 4_000_000,
			}),
		).toBe(30.4);
		expect(
			estimateUsageCostUsd("gpt-5.5", {
				inputTokens: 1_000,
				outputTokens: 200,
				cachedInputTokens: 50,
				reasoningTokens: 25,
				totalTokens: 1_225,
			}),
		).toBe(0.00416);
		expect(
			estimateUsageCostUsd(null, {
				inputTokens: 1,
				outputTokens: 1,
				cachedInputTokens: 0,
				reasoningTokens: 0,
				totalTokens: 2,
			}),
		).toBeNull();
		expect(
			estimateUsageCostUsd("unknown-model", {
				inputTokens: 1,
				outputTokens: 1,
				cachedInputTokens: 0,
				reasoningTokens: 0,
				totalTokens: 2,
			}),
		).toBeNull();
	});

	it("counts token-consuming rows it cannot price", async () => {
		const { summarizeUsageRows } = await import("../lib/usage/index.js");

		const baseRow = {
			version: 1 as const,
			createdAt: 1_700_000_000_000,
			source: "runtime-proxy" as const,
			operation: "responses" as const,
			outcome: "success" as const,
			projectKey: undefined,
			account: undefined,
			requestId: undefined,
			statusCode: 200,
			errorCode: undefined,
			durationMs: 10,
		};
		const tokens = (total: number) => ({
			inputTokens: total,
			outputTokens: 0,
			cachedInputTokens: 0,
			reasoningTokens: 0,
			totalTokens: total,
		});

		const summary = summarizeUsageRows([
			// Priced: contributes real cost, not counted as unpriced.
			{ ...baseRow, id: "a", model: "gpt-5.3-codex", tokens: tokens(1000), costUsd: 0.00125 },
			// Unpriced but consumed tokens: cost is an under-count, so flag it.
			{ ...baseRow, id: "b", model: "gpt-5.5-pro", tokens: tokens(2000), costUsd: null },
			// Unpriced and consumed nothing (e.g. a blocked request): must NOT make
			// a cost budget unevaluable.
			{ ...baseRow, id: "c", model: "gpt-5.5-pro", tokens: tokens(0), costUsd: null },
		] as Parameters<typeof summarizeUsageRows>[0]);

		expect(summary.totals.unpricedRequests).toBe(1);
		expect(summary.totals.requests).toBe(3);
		expect(summary.totals.costUsd).toBe(0.00125);
	});

	it("retries transient append failures", async () => {
		const { appendUsageLedgerRow } = await import("../lib/usage/index.js");
		const realAppend = fs.appendFile.bind(fs);
		const appendSpy = vi.spyOn(fs, "appendFile");
		let attempts = 0;
		appendSpy.mockImplementation(async (...args) => {
			attempts += 1;
			if (attempts === 1) {
				const error = new Error("busy") as NodeJS.ErrnoException;
				error.code = "EBUSY";
				throw error;
			}
			return realAppend(...args);
		});

		try {
			await appendUsageLedgerRow({
				id: "retry",
				outcome: "success",
			});
			expect(attempts).toBe(2);
		} finally {
			appendSpy.mockRestore();
		}
	});

	it("removes stale append locks before writing", async () => {
		const {
			appendUsageLedgerRow,
			getUsageLedgerPaths,
			readUsageLedgerRows,
		} = await import("../lib/usage/index.js");
		const { dir, current } = getUsageLedgerPaths();
		const lockPath = `${current}.lock`;
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(lockPath, "stale\n", "utf8");
		const staleDate = new Date(Date.now() - 60_000);
		await fs.utimes(lockPath, staleDate, staleDate);

		await appendUsageLedgerRow({
			id: "after-stale-lock",
			outcome: "success",
		});

		await expect(fs.stat(lockPath)).rejects.toThrow();
		expect((await readUsageLedgerRows()).map((row) => row.id)).toEqual([
			"after-stale-lock",
		]);
	});
});

