import type { AccountManager } from "../accounts.js";
import { sanitizeEmail } from "../auth/token-utils.js";
import type { AccountStorageV3 } from "../storage.js";

type Identity = { recordId?: string; accountId?: string; email?: string; refreshToken?: string };
/**
 * The manager stores sanitized (lower-cased) emails while storage keeps the raw
 * value, so match a stored record ID first and otherwise the canonical identity.
 * Two rows with neither an accountId nor an email share no identity at all
 * (undefined === undefined), so those match only by their refresh token.
 */
export function isSameNativeAccount(account: Identity, disk: Identity | undefined): boolean {
	if (!disk) return false;
	const left = account.recordId?.trim();
	const right = disk.recordId?.trim();
	if (left && right) return left === right;
	const accountId = account.accountId?.trim() || undefined;
	const email = sanitizeEmail(account.email);
	if (!accountId && !email) {
		const token = account.refreshToken?.trim();
		return !disk.accountId?.trim() && !sanitizeEmail(disk.email) && !!token && token === disk.refreshToken?.trim();
	}
	return accountId === (disk.accountId?.trim() || undefined) && email === sanitizeEmail(disk.email);
}


function identityKey(account: Identity): string | null {
	const accountId = account.accountId?.trim() || undefined;
	const email = sanitizeEmail(account.email);
	return accountId || email ? JSON.stringify([accountId ?? null, email ?? null]) : null;
}

function addIndex(map: Map<string, number[]>, key: string, index: number): void {
	const indexes = map.get(key);
	if (indexes) indexes.push(index);
	else map.set(key, [index]);
}

function indexStorageAccounts(accounts: Identity[]): {
	byRecordId: Map<string, number[]>;
	byIdentity: Map<string, number[]>;
	byRefreshToken: Map<string, number[]>;
} {
	const byRecordId = new Map<string, number[]>();
	const byIdentity = new Map<string, number[]>();
	const byRefreshToken = new Map<string, number[]>();
	for (let index = 0; index < accounts.length; index += 1) {
		const account = accounts[index];
		if (!account) continue;
		const recordId = account.recordId?.trim();
		if (recordId) addIndex(byRecordId, recordId, index);
		const identity = identityKey(account);
		if (identity) addIndex(byIdentity, identity, index);
		else {
			const refreshToken = account.refreshToken?.trim();
			if (refreshToken) addIndex(byRefreshToken, refreshToken, index);
		}
	}
	return { byRecordId, byIdentity, byRefreshToken };
}

function firstCandidate(
	account: Identity,
	accounts: Identity[],
	indexes: Map<string, number[]>,
	key: string | null | undefined,
	best: number,
): number {
	if (!key) return best;
	for (const index of indexes.get(key) ?? []) {
		if (index < best && isSameNativeAccount(account, accounts[index])) best = index;
	}
	return best;
}

/** Adopt credentials from a re-login without resetting independent quota state. */
export function syncNativeAccountCredentials(
	manager: AccountManager,
	storage: AccountStorageV3,
): boolean {
	let changed = manager.syncWorkspaceSelections(storage);
	const indexes = indexStorageAccounts(storage.accounts);
	for (let index = 0; index < manager.getAccountCount(); index += 1) {
		const account = manager.getAccountByIndex(index);
		if (!account) continue;
		let diskIndex = firstCandidate(account, storage.accounts, indexes.byRecordId, account.recordId?.trim(), Number.POSITIVE_INFINITY);
		if (!Number.isFinite(diskIndex)) {
			diskIndex = firstCandidate(account, storage.accounts, indexes.byIdentity, identityKey(account), diskIndex);
			if (!account.accountId?.trim() && !sanitizeEmail(account.email)) {
				diskIndex = firstCandidate(account, storage.accounts, indexes.byRefreshToken, account.refreshToken?.trim(), diskIndex);
			}
		}
		const disk = Number.isFinite(diskIndex) ? storage.accounts[diskIndex] : undefined;
		if (!disk) {
			account.enabled = false;
			changed = true;
			continue;
		}
		if ((account.enabled !== false) !== (disk.enabled !== false)) {
			account.enabled = disk.enabled;
			changed = true;
		}
		if (
			disk.authInvalidatedAt &&
			disk.authInvalidatedAt !== account.authInvalidatedAt
		) {
			account.authInvalidatedAt = disk.authInvalidatedAt;
			account.authInvalidationErrorCode = disk.authInvalidationErrorCode;
			changed = true;
		}
		if (
			disk.accessToken === account.access &&
			disk.refreshToken === account.refreshToken &&
			disk.expiresAt === account.expires
		)
			continue;
		account.access = disk.accessToken;
		account.refreshToken = disk.refreshToken;
		account.expires = disk.expiresAt;
		if (disk.accessToken && disk.refreshToken && !disk.authInvalidatedAt) {
			delete account.authInvalidatedAt;
			delete account.authInvalidationErrorCode;
			if (account.cooldownReason === "auth-failure")
				manager.clearAccountCooldown(account);
		}
		changed = true;
	}
	return changed;
}
