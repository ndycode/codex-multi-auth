import { describe, expect, it, vi } from "vitest";
import { getAccountPolicyKey, type AccountPolicyStore } from "../lib/account-policy.js";
import { runAccountCommand } from "../lib/codex-manager/commands/account.js";
import type { AccountStorageV3 } from "../lib/storage.js";

function makeStorage(): AccountStorageV3 {
	return {
		version: 3,
		activeIndex: 0,
		activeIndexByFamily: { codex: 0 },
		accounts: [
			{
				email: "owner@example.com",
				accountId: "acct_1",
				refreshToken: "refresh",
				addedAt: 1,
				lastUsed: 1,
			},
		],
	};
}

function makeDeps(store: AccountPolicyStore) {
	return {
		setStoragePath: vi.fn(),
		loadAccounts: vi.fn(async () => makeStorage()),
		loadPolicyStore: vi.fn(async () => store),
		// Test seam for the mutation path: applies the caller's mutation to the
		// fixture store the way updateAccountPolicyStore does under the lock.
		updatePolicyStore: vi.fn(
			async (
				mutate: (store: AccountPolicyStore) => { result: unknown; dirty: boolean },
			) => mutate(store).result,
		),
		logInfo: vi.fn(),
		logError: vi.fn(),
		getNow: () => 123,
	};
}

describe("account command", () => {
	it("tags and pauses account policies", async () => {
		const store: AccountPolicyStore = { version: 1, accounts: {} };
		const deps = makeDeps(store);

		expect(await runAccountCommand(["tag", "1", "Team A"], deps)).toBe(0);
		expect(await runAccountCommand(["pause", "1"], deps)).toBe(0);

		const key = getAccountPolicyKey(makeStorage().accounts[0]!, 0);
		expect(store.accounts[key]).toMatchObject({
			tags: ["team-a"],
			paused: true,
			updatedAt: 123,
		});
		expect(deps.updatePolicyStore).toHaveBeenCalledTimes(2);
	});

	it("sets weight, drain state, and note", async () => {
		const store: AccountPolicyStore = { version: 1, accounts: {} };
		const deps = makeDeps(store);

		expect(await runAccountCommand(["weight", "1", "3.5"], deps)).toBe(0);
		expect(await runAccountCommand(["drain", "1"], deps)).toBe(0);
		expect(await runAccountCommand(["note", "1", "batch", "only"], deps)).toBe(0);

		const key = getAccountPolicyKey(makeStorage().accounts[0]!, 0);
		expect(store.accounts[key]).toMatchObject({
			weight: 3.5,
			drained: true,
			note: "batch only",
		});
	});

	it("lists policy state as json", async () => {
		const storage = makeStorage();
		const key = getAccountPolicyKey(storage.accounts[0]!, 0);
		const store: AccountPolicyStore = {
			version: 1,
			accounts: {
				[key]: {
					accountKey: key,
					tags: ["team-a"],
					weight: 2,
					paused: true,
					drained: false,
					note: null,
					updatedAt: 123,
				},
			},
		};
		const deps = makeDeps(store);

		expect(await runAccountCommand(["policy", "list", "--json"], deps)).toBe(0);
		const payload = JSON.parse(String(deps.logInfo.mock.calls[0]?.[0])) as {
			accounts: Array<{ accountKey: string; tags: string[]; paused: boolean }>;
		};
		expect(payload.accounts[0]).toMatchObject({
			accountKey: key,
			tags: ["team-a"],
			paused: true,
		});
		expect(JSON.stringify(payload)).not.toContain("acct_1");
		expect(JSON.stringify(payload)).not.toContain("owner@example.com");
	});

	it("rejects invalid account indexes", async () => {
		const deps = makeDeps({ version: 1, accounts: {} });
		expect(await runAccountCommand(["tag", "2", "team"], deps)).toBe(1);
		expect(String(deps.logError.mock.calls[0]?.[0])).toContain(
			"Account index is required",
		);
	});

	it("sets, reports, and clears a min-remaining floor", async () => {
		const store: AccountPolicyStore = { version: 1, accounts: {} };
		const deps = makeDeps(store);
		const key = getAccountPolicyKey(makeStorage().accounts[0]!, 0);

		expect(await runAccountCommand(["min-remaining", "1", "10"], deps)).toBe(0);
		expect(store.accounts[key]).toMatchObject({ minRemainingPercent5h: 10 });

		expect(await runAccountCommand(["min-remaining", "1", "10", "--weekly", "20"], deps)).toBe(0);
		expect(store.accounts[key]).toMatchObject({
			minRemainingPercent5h: 10,
			minRemainingPercent7d: 20,
		});

		deps.logInfo.mockClear();
		await runAccountCommand(["policy", "list", "--json"], deps);
		const listed = JSON.parse(String(deps.logInfo.mock.calls[0]?.[0])).accounts[0];
		expect(listed.minRemainingPercent5h).toBe(10);
		expect(listed.minRemainingPercent7d).toBe(20);

		expect(await runAccountCommand(["min-remaining", "1", "off"], deps)).toBe(0);
		expect(store.accounts[key]?.minRemainingPercent5h).toBeUndefined();
		expect(store.accounts[key]?.minRemainingPercent7d).toBe(20);

		expect(await runAccountCommand(["min-remaining", "1", "off", "--weekly", "off"], deps)).toBe(0);
		expect(store.accounts[key]?.minRemainingPercent7d).toBeUndefined();
	});

	it.each(["101", "-1", "1.5", "abc"])("rejects invalid min-remaining value %s", async (value) => {
		const deps = makeDeps({ version: 1, accounts: {} });
		expect(await runAccountCommand(["min-remaining", "1", value], deps)).toBe(1);
		expect(deps.updatePolicyStore).not.toHaveBeenCalled();
	});

	it("rejects min-remaining with a bare --weekly flag or extra args", async () => {
		const deps = makeDeps({ version: 1, accounts: {} });
		expect(await runAccountCommand(["min-remaining", "1", "10", "--weekly"], deps)).toBe(1);
		expect(await runAccountCommand(["min-remaining", "1", "10", "extra"], deps)).toBe(1);
		expect(await runAccountCommand(["min-remaining", "1"], deps)).toBe(1);
		expect(deps.updatePolicyStore).not.toHaveBeenCalled();
	});
});


 it("sets and reports an account priority tier",async()=>{
  const store:AccountPolicyStore={version:1,accounts:{}};const deps=makeDeps(store);
  expect(await runAccountCommand(["priority","1","2"],deps)).toBe(0);
  const key=getAccountPolicyKey(makeStorage().accounts[0]!,0);
  expect(store.accounts[key]?.priority).toBe(2);
  deps.logInfo.mockClear();await runAccountCommand(["policy","list","--json"],deps);
  expect(JSON.parse(String(deps.logInfo.mock.calls[0]?.[0])).accounts[0].priority).toBe(2);
 });
 it.each(["-1","10","1.5","2junk",""])("rejects invalid priority %s",async(value)=>{
  const deps=makeDeps({version:1,accounts:{}});
  expect(await runAccountCommand(["priority","1",value],deps)).toBe(1);
  expect(deps.updatePolicyStore).not.toHaveBeenCalled();
 });
it("configures per-account automatic priming without enabling it for other accounts",async()=>{
 const store:AccountPolicyStore={version:1,accounts:{}};const deps=makeDeps(store);
 expect(await runAccountCommand(["auto-prime","1","on"],deps)).toBe(0);
 const key=getAccountPolicyKey(makeStorage().accounts[0]!);
 expect(store.accounts[key]).toMatchObject({autoPrime:true});
 expect(await runAccountCommand(["policy","list","--json"],deps)).toBe(0);
 expect(JSON.parse(deps.logInfo.mock.calls.at(-1)![0]).accounts[0].autoPrime).toBe(true);
 expect(await runAccountCommand(["auto-prime","1","off"],deps)).toBe(0);
 expect(store.accounts[key]).toMatchObject({autoPrime:false});
 expect(await runAccountCommand(["auto-prime","1","yes"],deps)).toBe(1);
 expect(await runAccountCommand(["auto-prime","1","on","extra"],deps)).toBe(1);
});

 it("toggles and reports emergency-only without changing pause or priority", async()=>{
  const store:AccountPolicyStore={version:1,accounts:{}};const deps=makeDeps(store);
  await runAccountCommand(["priority","1","3"],deps);
  await runAccountCommand(["pause","1"],deps);
  expect(await runAccountCommand(["emergency-only","1","on"],deps)).toBe(0);
  const key=getAccountPolicyKey(makeStorage().accounts[0]!,0);
  expect(store.accounts[key]).toMatchObject({emergencyOnly:true,paused:true,priority:3});
  deps.logInfo.mockClear();await runAccountCommand(["policy","list","--json"],deps);
  expect(JSON.parse(String(deps.logInfo.mock.calls[0]?.[0])).accounts[0].emergencyOnly).toBe(true);
  expect(await runAccountCommand(["emergency-only","1","off"],deps)).toBe(0);
  expect(store.accounts[key]?.emergencyOnly).toBe(false);
  const writes=deps.updatePolicyStore.mock.calls.length;
  expect(await runAccountCommand(["emergency-only","1","yes"],deps)).toBe(1);
  expect(deps.updatePolicyStore).toHaveBeenCalledTimes(writes);
 });
