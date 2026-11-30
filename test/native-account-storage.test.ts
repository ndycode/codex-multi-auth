import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNativeAccountStorageReader } from "../lib/runtime/native-account-storage.js";
import { getPendingAuthPath, recordPendingAuth } from "../lib/storage/pending-auth.js";
import { setStoragePathDirect } from "../lib/storage.js";
import * as parser from "../lib/storage/storage-parser.js";
const syncNativeLoginMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/runtime/native-login-sync.js", () => ({
	syncNativeLogin: syncNativeLoginMock,
}));
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); syncNativeLoginMock.mockReset(); setStoragePathDirect(null); for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true }); });
it("caches settled primary storage but adopts credential revocation on change", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-cache-"));
    roots.push(root);
    const path = join(root, "accounts.json");
    const disk = { version: 3, activeIndex: 0, accounts: [{ accountId: "example", email: "example@example.test", accessToken: "fixture-access", refreshToken: "fixture-refresh", addedAt: 1, lastUsed: 1 }] };
    await writeFile(path, JSON.stringify(disk));
    await utimes(path, new Date(0), new Date(0));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3000);
    const parse = vi.spyOn(parser, "loadAccountsFromPath"), read = createNativeAccountStorageReader(undefined, path);
    const first = await read();
    expect(first.storage?.accounts[0]?.accessToken).toBe("fixture-access");
    first.storage!.accounts[0]!.accessToken = "mutated";
    expect((await read()).storage?.accounts[0]?.accessToken).toBe("fixture-access");
    expect(parse).toHaveBeenCalledTimes(1);
    await writeFile(path, JSON.stringify({ ...disk, accounts: [{ ...disk.accounts[0], accessToken: undefined, enabled: false }] }));
    const revoked = await read();
    expect(revoked.verified).toBe(true);
    expect(revoked.storage?.accounts[0]?.accessToken).toBeUndefined();
    expect(revoked.storage?.accounts[0]?.enabled).toBe(false);
    await rm(path);
    expect((await read()).storage).toBeNull();
});
it("re-reads the pending-auth journal when rotation lands during login sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-cache-journal-"));
    roots.push(root);
    const path = join(root, "accounts.json");
    setStoragePathDirect(path);
    const disk = { version: 3, activeIndex: 0, accounts: [{ accountId: "example", email: "example@example.test", accessToken: "old-access", refreshToken: "old-refresh", addedAt: 1, lastUsed: 1 }] };
    await writeFile(path, JSON.stringify(disk));
    await utimes(path, new Date(0), new Date(0));
    const testNow = Date.now() + 3000;
    vi.spyOn(Date, "now").mockImplementation(() => testNow);
    const read = createNativeAccountStorageReader(undefined, path);
    expect((await read()).storage?.accounts[0]?.accessToken).toBe("old-access");

    syncNativeLoginMock.mockImplementationOnce(async () => {
        await recordPendingAuth(path, {
            priorRefreshToken: "old-refresh",
            refreshToken: "new-refresh",
            accessToken: "new-access",
            expiresAt: Date.now() + 3_600_000,
            at: Date.now(),
        });
        return false;
    });

    const result = await read();
    expect(result.verified).toBe(true);
    expect(result.storage?.accounts[0]?.refreshToken).toBe("new-refresh");
    expect(result.storage?.accounts[0]?.accessToken).toBe("new-access");
});
it("re-reads the pending-auth journal when rotation lands during a cold-load login sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-cold-journal-"));
    roots.push(root);
    const path = join(root, "accounts.json");
    setStoragePathDirect(path);
    await writeFile(path, JSON.stringify({ version: 3, activeIndex: 0, accounts: [{ accountId: "example", email: "example@example.test", accessToken: "old-access", refreshToken: "old-refresh", addedAt: 1, lastUsed: 1 }] }));
    syncNativeLoginMock.mockImplementationOnce(async () => {
        await recordPendingAuth(path, {
            priorRefreshToken: "old-refresh",
            refreshToken: "new-refresh",
            accessToken: "new-access",
            expiresAt: Date.now() + 3_600_000,
            at: Date.now(),
        });
        return false;
    });

    const result = await createNativeAccountStorageReader(undefined, path)();
    expect(result.verified).toBe(true);
    expect(result.storage?.accounts[0]?.refreshToken).toBe("new-refresh");
    expect(result.storage?.accounts[0]?.accessToken).toBe("new-access");
});
it("reloads the primary when a concurrent save prunes the journal during login sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pruned-journal-"));
    roots.push(root);
    const path = join(root, "accounts.json");
    setStoragePathDirect(path);
    const oldRow = { accountId: "example", email: "example@example.test", accessToken: "old-access", refreshToken: "old-refresh", addedAt: 1, lastUsed: 1 };
    const newRow = { ...oldRow, accessToken: "new-access", refreshToken: "new-refresh" };
    await writeFile(path, JSON.stringify({ version: 3, activeIndex: 0, accounts: [oldRow] }));
    await recordPendingAuth(path, {
        priorRefreshToken: "old-refresh",
        refreshToken: "new-refresh",
        accessToken: "new-access",
        expiresAt: Date.now() + 3_600_000,
        at: Date.now(),
    });
    syncNativeLoginMock.mockImplementationOnce(async () => {
        await writeFile(path, JSON.stringify({ version: 3, activeIndex: 0, accounts: [newRow] }));
        await rm(getPendingAuthPath(path), { force: true });
        return false;
    });

    const result = await createNativeAccountStorageReader(undefined, path)();
    expect(result.verified).toBe(true);
    expect(result.storage?.accounts[0]?.refreshToken).toBe("new-refresh");
    expect(result.storage?.accounts[0]?.accessToken).toBe("new-access");
});
it("bounds the fallback grace and never labels cached credentials as verified", async () => {
    let now = 10000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const readFile = vi.fn().mockResolvedValueOnce({ version: 3, activeIndex: 0, accounts: [] }).mockRejectedValue(Object.assign(Error("locked"), { code: "EBUSY" }));
    const read = createNativeAccountStorageReader(readFile, "unused");
    expect((await read()).verified).toBe(true);
    expect((await read()).verified).toBe(false);
    now += 2001;
    expect((await read()).storage).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(3);
});

it("refreshes the bounded fallback age after a verified settled cache hit", async () => {
    const root=await mkdtemp(join(tmpdir(),"native-cache-age-")); roots.push(root);
    const path=join(root,"accounts.json");
    await writeFile(path,JSON.stringify({version:3,activeIndex:0,accounts:[]}));
    let now=Date.now()+3000; vi.spyOn(Date,"now").mockImplementation(()=>now);
    const parse=vi.spyOn(parser,"loadAccountsFromPath"), read=createNativeAccountStorageReader(undefined,path);
    const initial=await read(); now+=10000;
    expect((await read()).verified).toBe(true); expect(parse).toHaveBeenCalledTimes(1);
    await writeFile(path,"changed"); parse.mockRejectedValueOnce(Object.assign(Error("locked"),{code:"EBUSY"}));
    expect(await read()).toEqual({storage:initial.storage,verified:false,transientFailure:true,routingAvailable:true});
});


it("counts a verified cache hit as fresh so one EBUSY after steady traffic keeps the snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-cache-grace-"));
    roots.push(root);
    const path = join(root, "accounts.json");
    const disk = { version: 3, activeIndex: 0, accounts: [{ accountId: "example", email: "example@example.test", accessToken: "fixture-access", refreshToken: "fixture-refresh", addedAt: 1, lastUsed: 1 }] };
    await writeFile(path, JSON.stringify(disk));
    await utimes(path, new Date(0), new Date(0));
    let now = Date.now() + 3000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const read = createNativeAccountStorageReader(undefined, path);
    expect((await read()).verified).toBe(true);
    now += 10_000;
    expect((await read()).verified).toBe(true);
    now += 1_000;
    await writeFile(path, JSON.stringify({ ...disk, activeIndex: 0, accounts: [{ ...disk.accounts[0], lastUsed: 2 }] }));
    vi.spyOn(parser, "loadAccountsFromPath").mockRejectedValueOnce(Object.assign(Error("locked"), { code: "EBUSY" }));
    const busy = await read();
    expect(busy.verified).toBe(false);
    expect(busy.storage?.accounts[0]?.accessToken).toBe("fixture-access");
});
