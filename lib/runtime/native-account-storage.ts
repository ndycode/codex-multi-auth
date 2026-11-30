import { stat } from "node:fs/promises";
import { cloneTrackedAccountStorage, getStoragePath, normalizeAccountStorage, type AccountStorageV3 } from "../storage.js";
import { loadAccountsFromPath } from "../storage/storage-parser.js";
import { applyPendingAuth, getPendingAuthPath } from "../storage/pending-auth.js";
import { isRecord } from "../utils.js";
import { syncNativeLogin } from "./native-login-sync.js";

async function pendingAuthSignature(storagePath: string): Promise<string> {
	try {
		const info = await stat(getPendingAuthPath(storagePath));
		return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		return "unavailable";
	}
}

async function loadPrimaryWithPendingAuth(storagePath: string): Promise<{ storage: AccountStorageV3 | null; overlaid: AccountStorageV3 | null }> {
	const storage = (await loadAccountsFromPath(storagePath, { normalizeAccountStorage, isRecord })).normalized;
	return {
		storage,
		overlaid: storage ? await applyPendingAuth(storagePath, cloneTrackedAccountStorage(storage)) : null,
	};
}

export interface NativeAccountSnapshot {
    storage: AccountStorageV3 | null;
    verified: boolean;
    transientFailure?: boolean;
    /** Independent client auth may retain routing for at most 30 seconds. */
    routingAvailable?: boolean;
}
/** Cache parsed primary storage only; backup recovery must never resurrect revoked credentials. */
export function createNativeAccountStorageReader(read?: () => Promise<AccountStorageV3 | null>, path = getStoragePath()): () => Promise<NativeAccountSnapshot> {
    let cached: AccountStorageV3 | null = null;
    let signature: string | undefined;
    let lastSuccess = 0;
    let pending: Promise<NativeAccountSnapshot> | undefined;
    return () => {
        if (pending)
            return pending;
        pending = (async () => {
            try {
                let nextSignature: string | undefined;
                if (!read) {
                    const info = await stat(path);
                    nextSignature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
                    if (cached && nextSignature === signature && Date.now() - Math.max(info.mtimeMs, info.ctimeMs) > 2000) {
                        // Clone and overlay once per cache hit. syncNativeLogin only reads
                        // the overlaid candidate; every return path needs the same copy.
                        const pendingBeforeSync = await pendingAuthSignature(path);
                        const overlaid = await applyPendingAuth(path, cloneTrackedAccountStorage(cached));
                        let adopted = false;
                        try { adopted = path === getStoragePath() && overlaid !== null && await syncNativeLogin(overlaid); } catch { /* Keep the verified cached pool when adoption is temporarily unavailable. */ }
                        if (adopted) {
                            cached = null;
                        } else {
                        // The journal can rotate while syncNativeLogin waits on the
                        // account-file lock; never hand back pre-sync credentials then.
                        const currentOverlaid = (await pendingAuthSignature(path)) === pendingBeforeSync
                            ? overlaid
                            : (await loadPrimaryWithPendingAuth(path)).overlaid;
                        lastSuccess = Date.now();
                        return { storage: currentOverlaid, verified: true };
                        }
                    }
                }
                let storage = read ? await read() : (await loadAccountsFromPath(path, { normalizeAccountStorage, isRecord })).normalized;
                const pendingBeforeSync = !read && storage ? await pendingAuthSignature(path) : undefined;
                let overlaid = storage ? await applyPendingAuth(path, cloneTrackedAccountStorage(storage)) : null;
                let adopted = false;
                try { adopted = !read && overlaid !== null && path === getStoragePath() && await syncNativeLogin(overlaid); } catch { /* Keep the freshly loaded pool when adoption is temporarily unavailable. */ }
                if (adopted) {
                    storage = (await loadAccountsFromPath(path, { normalizeAccountStorage, isRecord })).normalized;
                    overlaid = storage ? await applyPendingAuth(path, cloneTrackedAccountStorage(storage)) : null;
                    nextSignature = undefined;
                } else if (!read && storage && pendingBeforeSync !== undefined && (await pendingAuthSignature(path)) !== pendingBeforeSync) {
                    const reloaded = await loadPrimaryWithPendingAuth(path);
                    storage = reloaded.storage;
                    overlaid = reloaded.overlaid;
                    nextSignature = undefined;
                }
                // The parsed primary is never exposed after this point: callers receive
                // the overlaid clone, so it can be retained directly as the cache base.
                cached = storage;
                signature = nextSignature;
                lastSuccess = Date.now();
                // A rotated token journaled after a locked write is newer than the
                // spent one still in the primary; syncing the raw file would revert it.
                return { storage: overlaid, verified: true };
            }
            catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (["EBUSY", "EPERM", "EACCES"].includes(code ?? "")) {
                    // Availability grace is bounded, never refreshes its own age, and cannot
                    // authenticate a managed bearer. Retry the changed file on the next request.
                    signature = undefined;
                    return { storage: Date.now() - lastSuccess < 2000 && cached ? await applyPendingAuth(path, cloneTrackedAccountStorage(cached)) : null, verified: false, transientFailure: true, routingAvailable: cached !== null && Date.now() - lastSuccess < 30000 };
                }
                cached = null;
                signature = undefined;
                return { storage: null, verified: false };
            }
        })().finally(() => { pending = undefined; });
        return pending;
    };
}
