import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as codexPrompts from '../lib/prompts/codex.js';
import * as hostPrompts from '../lib/prompts/host-codex-prompt.js';
import * as refreshQueueModule from '../lib/refresh-queue.js';
import {
    shouldRefreshToken,
    refreshAndUpdateToken,
    extractRequestUrl,
    rewriteUrlForCodex,
    resolveProxyUrlForRequest,
    applyProxyCompatibleInit,
    closeSharedProxyDispatchers,
    createCodexHeaders,
    handleErrorResponse,
    handleSuccessResponse,
    isEntitlementError,
    isWorkspaceDisabledError,
    createEntitlementErrorResponse,
	getUnsupportedCodexModelInfo,
	resolveUnsupportedCodexFallbackModel,
	extractUnsupportedCodexModelFromText,
	shouldFallbackToGpt52OnUnsupportedGpt53,
} from '../lib/request/fetch-helpers.js';
import * as loggerModule from '../lib/logger.js';
import type { Auth } from '../lib/types.js';
import type { CreateCodexHeadersParams } from '../lib/request/fetch-helpers.js';
import { URL_PATHS, OPENAI_HEADERS, OPENAI_HEADER_VALUES, CODEX_BASE_URL } from '../lib/constants.js';
import { CodexAuthError } from '../lib/errors.js';

describe('Fetch Helpers Module', () => {
        afterEach(async () => {
                await closeSharedProxyDispatchers();
                vi.restoreAllMocks();
        });

	describe('shouldRefreshToken', () => {
		it('should return true for non-oauth auth', () => {
			const auth: Auth = { type: 'api', key: 'test-key' };
			expect(shouldRefreshToken(auth)).toBe(true);
		});

		it('should return true when access token is missing', () => {
			const auth: Auth = { type: 'oauth', access: '', refresh: 'refresh-token', expires: Date.now() + 1000 };
			expect(shouldRefreshToken(auth)).toBe(true);
		});

		it('should return true when token is expired', () => {
			const auth: Auth = {
				type: 'oauth',
				access: 'access-token',
				refresh: 'refresh-token',
				expires: Date.now() - 1000 // expired
			};
			expect(shouldRefreshToken(auth)).toBe(true);
		});

		it('should return false for valid oauth token', () => {
			const auth: Auth = {
				type: 'oauth',
				access: 'access-token',
				refresh: 'refresh-token',
				expires: Date.now() + 10000 // valid for 10 seconds
			};
			expect(shouldRefreshToken(auth)).toBe(false);
		});

		it('should refresh token early when within skew window', () => {
			vi.spyOn(Date, 'now').mockReturnValue(1_000);
			const auth: Auth = {
				type: 'oauth',
				access: 'access-token',
				refresh: 'refresh-token',
				expires: 1_500,
			};
			expect(shouldRefreshToken(auth, 500)).toBe(true);
			expect(shouldRefreshToken(auth, 400)).toBe(false);
			expect(shouldRefreshToken(auth, -1)).toBe(false);
		});
	});

	describe('refreshAndUpdateToken', () => {
		it('throws when client auth setter is missing', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'oldr', expires: 0 };
			const client = {} as any;
			const refreshSpy = vi.spyOn(refreshQueueModule, 'queuedRefresh');

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(false);
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it('throws when client auth.set is not a function', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'oldr', expires: 0 };
			const client = { auth: { set: 'bad' } } as any;
			const refreshSpy = vi.spyOn(refreshQueueModule, 'queuedRefresh');

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(false);
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it.each(['network_error', 'coordination_error'] as const)('throws retryable auth errors for transient refresh failures: %s', async (reason) => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'bad', expires: 0 };
			const client = { auth: { set: vi.fn() } } as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'failed',
				reason,
				message: 'temporary network issue',
			} as any);

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(true);
		});

		it('throws terminal auth errors for explicit invalid-refresh responses', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'bad', expires: 0 };
			const client = { auth: { set: vi.fn() } } as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'failed',
				reason: 'http_error',
				statusCode: 401,
				message: 'refresh token rejected',
			} as any);

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(false);
		});

		it('treats missing refresh tokens as terminal auth errors', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: '', expires: 0 };
			const client = { auth: { set: vi.fn() } } as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'failed',
				reason: 'missing_refresh',
				message: 'missing refresh token',
			} as any);

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(false);
		});

		it('updates stored auth on success', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'oldr', expires: 0 };
			const client = { auth: { set: vi.fn() } } as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'success',
				access: 'new',
				refresh: 'newr',
				expires: 123,
			} as any);

			const updated = await refreshAndUpdateToken(auth, client);

		expect(client.auth.set).toHaveBeenCalledWith({
			path: { id: 'openai' },
			body: {
				type: 'oauth',
				access: 'new',
				refresh: 'newr',
				expires: 123,
				multiAccount: true,
			},
		});
			expect(updated.access).toBe('new');
			expect(updated.refresh).toBe('newr');
			expect(updated.expires).toBe(123);
		});

		it('throws retryable auth errors when auth persistence fails', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'oldr', expires: 0 };
			const client = {
				auth: {
					set: vi.fn().mockRejectedValue(
						Object.assign(new Error('persist failed'), { code: 'EBUSY' }),
					),
				},
			} as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'success',
				access: 'new',
				refresh: 'newr',
				expires: 123,
			} as any);

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(true);
		});

		it('throws terminal auth errors when auth persistence fails permanently', async () => {
			const auth: Auth = { type: 'oauth', access: 'old', refresh: 'oldr', expires: 0 };
			const client = {
				auth: {
					set: vi.fn().mockRejectedValue(
						Object.assign(new Error('persist failed'), { code: 'EACCES' }),
					),
				},
			} as any;
			vi.spyOn(refreshQueueModule, 'queuedRefresh').mockResolvedValue({
				type: 'success',
				access: 'new',
				refresh: 'newr',
				expires: 123,
			} as any);

			const error = await refreshAndUpdateToken(auth, client).catch(
				(err) => err as CodexAuthError,
			);
			expect(error).toBeInstanceOf(CodexAuthError);
			expect(error.retryable).toBe(false);
		});
	});

	describe('extractRequestUrl', () => {
		it('should extract URL from string', () => {
			const url = 'https://example.com/test';
			expect(extractRequestUrl(url)).toBe(url);
		});

		it('should extract URL from URL object', () => {
			const url = new URL('https://example.com/test');
			expect(extractRequestUrl(url)).toBe('https://example.com/test');
		});

		it('should extract URL from Request object', () => {
			const request = new Request('https://example.com/test');
			expect(extractRequestUrl(request)).toBe('https://example.com/test');
		});
	});

	describe('rewriteUrlForCodex', () => {
		it('should rewrite /responses to /codex/responses', () => {
			const url = 'https://chatgpt.com/backend-api/responses';
			expect(rewriteUrlForCodex(url)).toBe('https://chatgpt.com/backend-api/codex/responses');
		});

		it('should preserve response subresource paths for background polling and cancel routes', () => {
			const retrieveUrl = 'https://api.openai.com/v1/responses/resp_123';
			const cancelUrl = 'https://api.openai.com/v1/responses/resp_123/cancel';

			expect(rewriteUrlForCodex(retrieveUrl)).toBe(
				'https://chatgpt.com/backend-api/v1/codex/responses/resp_123',
			);
			expect(rewriteUrlForCodex(cancelUrl)).toBe(
				'https://chatgpt.com/backend-api/v1/codex/responses/resp_123/cancel',
			);
		});

		it('should keep backend-api paths when URL is already on codex origin', () => {
			const url = 'https://chatgpt.com/backend-api/other';
			expect(rewriteUrlForCodex(url)).toBe(url);
		});

		it('should force codex origin and preserve query params', () => {
			const url = 'https://example.com/backend-api/responses?foo=bar';
			const result = rewriteUrlForCodex(url);
			expect(result).toBe('https://chatgpt.com/backend-api/codex/responses?foo=bar');
		});

		it('should prefix backend-api path when request path is outside backend-api', () => {
			const url = 'https://chatgpt.com/v1/other';
			const result = rewriteUrlForCodex(url);
			expect(result).toBe(`${CODEX_BASE_URL}/v1/other`);
		});

		it('should throw for invalid URL input', () => {
			expect(() => rewriteUrlForCodex('not-a-valid-url')).toThrow(TypeError);
		});
	});

	describe('proxy-compatible init helpers', () => {
		it('prefers lowercase proxy env values over uppercase ones', () => {
			const env = {
				HTTPS_PROXY: 'http://uppercase-proxy:8080',
				https_proxy: 'http://lowercase-proxy:8080',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('https://api.openai.com/v1/chat', env)).toBe(
				'http://lowercase-proxy:8080',
			);
		});

		it('falls back to HTTP_PROXY for https requests when HTTPS_PROXY is unset', () => {
			const env = {
				HTTP_PROXY: 'http://shared-proxy:8080',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('https://api.openai.com/v1/chat', env)).toBe(
				'http://shared-proxy:8080',
			);
		});

		it('returns undefined for http requests when only HTTPS_PROXY is configured', () => {
			const env = {
				HTTPS_PROXY: 'http://https-only-proxy:8080',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('http://api.openai.com/v1/chat', env)).toBeUndefined();
		});

		it('prefers HTTP_PROXY for http requests even when HTTPS_PROXY is also set', () => {
			const env = {
				HTTP_PROXY: 'http://http-proxy:8080',
				HTTPS_PROXY: 'http://https-proxy:8080',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('http://api.openai.com/v1/chat', env)).toBe(
				'http://http-proxy:8080',
			);
		});

		it('bypasses the proxy when NO_PROXY matches the request host', () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
				NO_PROXY: 'api.openai.com,.internal.example',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('https://api.openai.com/v1/chat', env)).toBeUndefined();
			expect(resolveProxyUrlForRequest('https://service.internal.example/v1/chat', env)).toBeUndefined();
		});

		it('treats wildcard entries inside NO_PROXY lists as an explicit global bypass', () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
				NO_PROXY: 'api.openai.com,*,.internal.example',
			} as NodeJS.ProcessEnv;

			expect(resolveProxyUrlForRequest('https://unlisted.example/v1/chat', env)).toBeUndefined();
		});

		it('attaches a shared dispatcher when proxy env is configured', () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
			} as NodeJS.ProcessEnv;

			const first = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
				method: 'POST',
			}, env);
			const second = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
				method: 'POST',
			}, env);

			expect(first.dispatcher).toBeDefined();
			expect(second.dispatcher).toBe(first.dispatcher);
		});

		it('closes cached proxy dispatchers and recreates them after cleanup', async () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
			} as NodeJS.ProcessEnv;

			const first = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
				method: 'POST',
			}, env);

			await closeSharedProxyDispatchers();

			const second = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
				method: 'POST',
			}, env);

			expect(first.dispatcher).toBeDefined();
			expect(second.dispatcher).toBeDefined();
			expect(second.dispatcher).not.toBe(first.dispatcher);
		});

		it('drains proxy dispatchers created while shutdown cleanup is in flight', async () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
			} as NodeJS.ProcessEnv;
			const first = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
				method: 'POST',
			}, env);
			const lateClose = vi.fn(async () => {});
			const firstDispatcher = first.dispatcher as {
				close?: () => Promise<void> | void;
			};

			expect(firstDispatcher).toBeDefined();
			firstDispatcher.close = vi.fn(async () => {
				const lateInit = applyProxyCompatibleInit('https://api.openai.com/v1/chat', {
					method: 'POST',
				}, env);
				const lateDispatcher = lateInit.dispatcher as {
					close?: () => Promise<void> | void;
				};
				expect(lateDispatcher).toBeDefined();
				expect(lateDispatcher).not.toBe(first.dispatcher);
				lateDispatcher.close = lateClose;
			});

			await closeSharedProxyDispatchers();

			expect(firstDispatcher.close).toHaveBeenCalledTimes(1);
			expect(lateClose).toHaveBeenCalledTimes(1);
		});

		it('preserves an explicit dispatcher without replacing it', () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
			} as NodeJS.ProcessEnv;
			const dispatcher = { dispatch: vi.fn() } as unknown as RequestInit['dispatcher'];

			const result = applyProxyCompatibleInit(
				'https://api.openai.com/v1/chat',
				{
					method: 'POST',
					dispatcher,
				},
				env,
			);

			expect(result.dispatcher).toBe(dispatcher);
		});

		it('does not override an explicit agent flag with proxy transport', () => {
			const env = {
				HTTPS_PROXY: 'http://proxy.example:8080',
			} as NodeJS.ProcessEnv;
			const agent = { kind: 'custom-agent' };

			const result = applyProxyCompatibleInit(
				'https://api.openai.com/v1/chat',
				{
					method: 'POST',
					agent,
				},
				env,
			);

			expect(result.agent).toBe(agent);
			expect(result.dispatcher).toBeUndefined();
		});
	});

		describe('createCodexHeaders', () => {
	const accountId = 'test-account-123';
	const accessToken = 'test-access-token';

		it('should create headers with all required fields when cache key provided', () => {
	    const headers = createCodexHeaders(undefined, accountId, accessToken, { model: 'gpt-5-codex', promptCacheKey: 'session-1' });

	    expect(headers.get('Authorization')).toBe(`Bearer ${accessToken}`);
	    expect(headers.get(OPENAI_HEADERS.ACCOUNT_ID)).toBe(accountId);
	    expect(headers.get(OPENAI_HEADERS.BETA)).toBe(OPENAI_HEADER_VALUES.BETA_RESPONSES);
	    expect(headers.get(OPENAI_HEADERS.ORIGINATOR)).toBe(OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	    expect(headers.get(OPENAI_HEADERS.SESSION_ID)).toBe('session-1');
	    expect(headers.get(OPENAI_HEADERS.CONVERSATION_ID)).toBe('session-1');
	    expect(headers.get('accept')).toBe('text/event-stream');
    });

		it('maps usage-limit 404 errors to 429', async () => {
			const body = {
				error: {
					code: 'usage_limit_reached',
					message: 'limit reached',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: mapped, rateLimit } = await handleErrorResponse(resp);
			expect(mapped.status).toBe(429);
			const json = await mapped.json() as any;
			expect(json.error.code).toBe('usage_limit_reached');
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('maps usage-limit 404 errors to 429 when the signal comes from error.type', async () => {
			const body = {
				error: {
					type: 'usage_limit_reached',
					message: 'limit reached',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: mapped, rateLimit } = await handleErrorResponse(resp);
			expect(mapped.status).toBe(429);
			const json = await mapped.json() as { error: { type?: string } };
			expect(json.error.type).toBe('usage_limit_reached');
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('maps usage-limit 404 errors to 429 when code and type disagree', async () => {
			const body = {
				error: {
					code: 'rate_limit_exceeded',
					type: 'usage_limit_reached',
					message: 'limit reached',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: mapped, rateLimit } = await handleErrorResponse(resp);
			expect(mapped.status).toBe(429);
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('maps entitlement-style 404 errors to 403 when only error.type carries the signal', async () => {
			const body = {
				error: {
					code: 'not_found',
					type: 'usage_not_included',
					message: 'Not included in your plan',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: mapped, rateLimit } = await handleErrorResponse(resp);
			expect(mapped.status).toBe(403);
			const json = await mapped.json() as { error: { code?: string; message?: string } };
			expect(json.error.code).toBe('usage_not_included');
			expect(json.error.message).toContain('not included');
			expect(rateLimit).toBeUndefined();
		});

		it('prioritizes entitlement over rate-limit when signals conflict', async () => {
			const body = {
				error: {
					code: 'usage_not_included',
					type: 'usage_limit_reached',
					message: 'mixed signals',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: mapped, rateLimit } = await handleErrorResponse(resp);
			expect(mapped.status).toBe(403);
			expect(rateLimit).toBeUndefined();
		});

		it('leaves non-usage 404 errors unchanged', async () => {
			const body = { error: { code: 'not_found', message: 'nope' } };
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: result, rateLimit } = await handleErrorResponse(resp);
			expect(result.status).toBe(404);
			const json = await result.json() as any;
			expect(json.error.code).toBe('not_found');
			expect(rateLimit).toBeUndefined();
		});

		it('should remove x-api-key header', () => {
			const init = { headers: { 'x-api-key': 'should-be-removed' } } as any;
			const headers = createCodexHeaders(init, accountId, accessToken, {
				model: 'gpt-5',
				promptCacheKey: 'session-2',
			});

			expect(headers.has('x-api-key')).toBe(false);
		});

		it('should preserve other existing headers', () => {
        const init = { headers: { 'Content-Type': 'application/json' } } as any;
        const headers = createCodexHeaders(init, accountId, accessToken, { model: 'gpt-5', promptCacheKey: 'session-3' });

			expect(headers.get('Content-Type')).toBe('application/json');
		});

		it('should use provided promptCacheKey for both conversation_id and session_id', () => {
			const key = 'ses_abc123';
			const headers = createCodexHeaders(undefined, accountId, accessToken, { promptCacheKey: key });
			expect(headers.get(OPENAI_HEADERS.CONVERSATION_ID)).toBe(key);
			expect(headers.get(OPENAI_HEADERS.SESSION_ID)).toBe(key);
		});

		it('does not set conversation/session headers when no promptCacheKey provided', () => {
			const headers = createCodexHeaders(undefined, accountId, accessToken, { model: 'gpt-5' });
			expect(headers.get(OPENAI_HEADERS.CONVERSATION_ID)).toBeNull();
			expect(headers.get(OPENAI_HEADERS.SESSION_ID)).toBeNull();
		});

		it('supports named-parameter options form', () => {
			const positional = createCodexHeaders(undefined, accountId, accessToken, {
				model: 'gpt-5',
				promptCacheKey: 'session-named',
			});
			const named = createCodexHeaders({
				init: undefined,
				accountId,
				accessToken,
				opts: { model: 'gpt-5', promptCacheKey: 'session-named' },
			});

			expect(named.get('Authorization')).toBe(positional.get('Authorization'));
			expect(named.get(OPENAI_HEADERS.ACCOUNT_ID)).toBe(positional.get(OPENAI_HEADERS.ACCOUNT_ID));
			expect(named.get(OPENAI_HEADERS.SESSION_ID)).toBe(positional.get(OPENAI_HEADERS.SESSION_ID));
			expect(named.get(OPENAI_HEADERS.CONVERSATION_ID)).toBe(positional.get(OPENAI_HEADERS.CONVERSATION_ID));
			expect(named.get(OPENAI_HEADERS.BETA)).toBe(positional.get(OPENAI_HEADERS.BETA));
			expect(named.get(OPENAI_HEADERS.ORIGINATOR)).toBe(positional.get(OPENAI_HEADERS.ORIGINATOR));
			expect(named.get('accept')).toBe(positional.get('accept'));
			expect(named.get('content-type')).toBe(positional.get('content-type'));
			expect(named.has('x-api-key')).toBe(false);
		});

		it('does not treat RequestInit-like objects as named params when keys are spread accidentally', () => {
			const accidentalRequestInit = {
				headers: { 'content-type': 'application/json' },
				accountId: 'accidental-account',
				accessToken: 'accidental-token',
			};

			expect(() =>
				createCodexHeaders(accidentalRequestInit as unknown as CreateCodexHeadersParams),
			).toThrow('createCodexHeaders requires accountId and accessToken');
		});

		it('maps usage_not_included 404 to 403 entitlement error, not rate limit', async () => {
			const body = {
				error: {
					code: 'usage_not_included',
					message: 'Usage not included in your plan',
				},
			};
			const resp = new Response(JSON.stringify(body), { status: 404 });
			const { response: result, rateLimit } = await handleErrorResponse(resp);
			expect(result.status).toBe(403);
			expect(rateLimit).toBeUndefined();
			const json = await result.json() as any;
			expect(json.error.type).toBe('entitlement_error');
			expect(json.error.message).toContain('not included in your ChatGPT subscription');
		});
    });

	describe('isEntitlementError', () => {
		it('returns true for usage_not_included code', () => {
			expect(isEntitlementError('usage_not_included', '')).toBe(true);
		});

		it('returns true when body contains "not included in your plan"', () => {
			expect(isEntitlementError('', 'Usage not included in your plan')).toBe(true);
		});

		it('returns false for usage_limit_reached (rate limit)', () => {
			expect(isEntitlementError('usage_limit_reached', '')).toBe(false);
		});

		it('returns false for rate_limit_exceeded', () => {
			expect(isEntitlementError('rate_limit_exceeded', '')).toBe(false);
		});

	it('returns false for generic errors', () => {
		expect(isEntitlementError('not_found', 'Resource not found')).toBe(false);
	});
});

describe('isWorkspaceDisabledError', () => {
	it('returns true for 403 with workspace disabled message', () => {
		expect(isWorkspaceDisabledError(403, '', 'Your workspace has been disabled')).toBe(true);
	});

	it('returns true for 403 with workspace expired message', () => {
		expect(isWorkspaceDisabledError(403, '', 'Workspace expired')).toBe(true);
	});

	it('returns true for 403 with account disabled message', () => {
		expect(isWorkspaceDisabledError(403, '', 'Account has been deactivated')).toBe(true);
	});

	it('returns true for workspace_disabled error code', () => {
		expect(isWorkspaceDisabledError(403, 'workspace_disabled', '')).toBe(true);
	});

	it('returns true for workspace_expired error code', () => {
		expect(isWorkspaceDisabledError(403, 'workspace_expired', 'Some message')).toBe(true);
	});

	it('returns true for account_disabled error code', () => {
		expect(isWorkspaceDisabledError(403, 'account_disabled', '')).toBe(true);
	});

	it('returns true for organization_disabled error code', () => {
		expect(isWorkspaceDisabledError(403, 'organization_disabled', '')).toBe(true);
	});

	it('matches wrapped workspace error tokens but not partial token text', () => {
		expect(isWorkspaceDisabledError(403, 'error.workspace_disabled', '')).toBe(true);
		expect(isWorkspaceDisabledError(403, 'workspace_expired:error', '')).toBe(true);
		expect(isWorkspaceDisabledError(403, 'error.usage_not_included', '')).toBe(false);
	});

	it('returns true for 402 deactivated_workspace signals', () => {
		expect(isWorkspaceDisabledError(402, 'deactivated_workspace', '')).toBe(true);
		expect(isWorkspaceDisabledError(402, 'error.deactivated_workspace', '')).toBe(true);
		expect(
			isWorkspaceDisabledError(402, '', '{"error":{"code":"deactivated_workspace"}}'),
		).toBe(true);
	});

	it('returns false for statuses without supported disabled signals', () => {
		expect(isWorkspaceDisabledError(400, '', 'Your workspace has been disabled')).toBe(false);
		expect(isWorkspaceDisabledError(401, '', 'Your workspace has been disabled')).toBe(false);
		expect(isWorkspaceDisabledError(500, '', 'Your workspace has been disabled')).toBe(false);
		expect(isWorkspaceDisabledError(400, 'workspace_disabled', '')).toBe(false);
		expect(isWorkspaceDisabledError(402, 'payment_required', '')).toBe(false);
		expect(isWorkspaceDisabledError(402, '', 'Your workspace has been disabled')).toBe(false);
	});

	it('returns false for 403 with unrelated messages', () => {
		expect(isWorkspaceDisabledError(403, '', 'Permission denied')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'Not authorized')).toBe(false);
	});

	it('returns false for entitlement errors', () => {
		expect(isWorkspaceDisabledError(403, 'usage_not_included', 'Not in your plan')).toBe(false);
	});

	it('uses body text to classify numeric error codes', () => {
		expect(isWorkspaceDisabledError(403, 402, 'Workspace disabled')).toBe(true);
		expect(isWorkspaceDisabledError(403, 402, 'Billing failed for your subscription')).toBe(false);
		expect(isWorkspaceDisabledError(403, 0, '')).toBe(false);
	});

	it('returns false for billing-style 403 codes without workspace or account disable signals', () => {
		expect(isWorkspaceDisabledError(403, 'billing_failed', '')).toBe(false);
		expect(isWorkspaceDisabledError(403, 'payment_required', '')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'Payment required to continue')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'Billing failed for your plan')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'Your billing account has expired')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'service account terminated')).toBe(false);
		expect(isWorkspaceDisabledError(403, '', 'team plan inactive')).toBe(false);
	});
});

describe('createEntitlementErrorResponse', () => {
		it('returns 403 status with user-friendly message', async () => {
			const resp = createEntitlementErrorResponse('original body');
			expect(resp.status).toBe(403);
			expect(resp.statusText).toBe('Forbidden');
			const json = await resp.json() as any;
			expect(json.error.type).toBe('entitlement_error');
			expect(json.error.code).toBe('usage_not_included');
			expect(json.error.message).toContain('ChatGPT subscription');
		});
	});

	describe('gpt-5.3 unsupported model handling', () => {
		it('normalizes ChatGPT model-not-supported 400 to actionable entitlement error', async () => {
			const body = {
				detail: "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.",
			};
			const response = new Response(JSON.stringify(body), { status: 400, statusText: 'Bad Request' });

			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as {
				error: {
					message: string;
					type?: string;
					code?: string;
					unsupported_model?: string;
				};
			};

			expect(json.error.type).toBe('entitlement_error');
			expect(json.error.code).toBe('model_not_supported_with_chatgpt_account');
			expect(json.error.message).toContain("'gpt-5.3-codex'");
			expect(json.error.message).toContain('CODEX_AUTH_FALLBACK_UNSUPPORTED_MODEL');
			expect(json.error.unsupported_model).toBe('gpt-5.3-codex');
		});

		it('no longer flags the legacy gpt-5.2-codex edge now that gpt-5.3-codex steps to its replacement', () => {
			// The default chain row for retired gpt-5.3-codex is its replacement
			// (gpt-5.6-sol), so the legacy gpt-5.3 -> gpt-5.2 edge is never live.
			const shouldFallback = shouldFallbackToGpt52OnUnsupportedGpt53('gpt-5.3-codex', {
				error: {
					code: 'model_not_supported_with_chatgpt_account',
					message: 'not supported when using Codex with a ChatGPT account',
				},
			});

			expect(shouldFallback).toBe(false);
		});

		it('does not flag fallback for other models or errors', () => {
			expect(
				shouldFallbackToGpt52OnUnsupportedGpt53('gpt-5.2-codex', {
					error: { code: 'model_not_supported_with_chatgpt_account' },
				}),
			).toBe(false);
			expect(
				shouldFallbackToGpt52OnUnsupportedGpt53('gpt-5.3-codex', {
					error: { code: 'usage_not_included' },
				}),
			).toBe(false);
		});

		it('extracts unsupported model from upstream and normalized error messages', () => {
			expect(
				extractUnsupportedCodexModelFromText(
					"The 'gpt-5.3-codex-spark' model is not supported when using Codex with a ChatGPT account.",
				),
			).toBe('gpt-5.3-codex-spark');
			expect(
				extractUnsupportedCodexModelFromText(
					"The model 'gpt-5.3-codex' is not currently available for this ChatGPT account when using Codex OAuth.",
				),
			).toBe('gpt-5.3-codex');
			expect(
				extractUnsupportedCodexModelFromText(
					"The model `gpt-5.5` does not exist or you do not have access to it.",
				),
			).toBe('gpt-5.5');
		});

		it('returns unsupported model info from normalized error payload', () => {
			const info = getUnsupportedCodexModelInfo({
				error: {
					code: 'model_not_supported_with_chatgpt_account',
					message: "The model 'gpt-5.3-codex-spark' is not currently available for this ChatGPT account when using Codex OAuth.",
					unsupported_model: 'gpt-5.3-codex-spark',
				},
			});

			expect(info.isUnsupported).toBe(true);
			expect(info.unsupportedModel).toBe('gpt-5.3-codex-spark');
		});

		it('flags normalized "not currently available" wording as unsupported in the nested-error branch', () => {
			// request-fetch: the nested-error message uses the normalized
			// "not currently available for this chatgpt account" wording without the
			// unsupported code; it must still be classified as unsupported (not a
			// transient error) so model fallback engages.
			const info = getUnsupportedCodexModelInfo({
				error: {
					message:
						"The model 'gpt-5.3-codex' is not currently available for this chatgpt account.",
				},
			});

			expect(info.isUnsupported).toBe(true);
			expect(info.unsupportedModel).toBe('gpt-5.3-codex');
		});

		it('flags normalized "not currently available" wording as unsupported in the flat-detail branch', () => {
			// Same wording delivered via the flat `{ detail: "..." }` envelope used by
			// the quota endpoint must also be treated as unsupported.
			const info = getUnsupportedCodexModelInfo({
				detail:
					"The model 'gpt-5.3-codex' is not currently available for this chatgpt account.",
			});

			expect(info.isUnsupported).toBe(true);
			expect(info.unsupportedModel).toBe('gpt-5.3-codex');
		});

		it('resolves retired Spark to its replacement, then walks that model row', () => {
			const errorBody = {
				error: {
					code: 'model_not_supported_with_chatgpt_account',
					message:
						"The 'gpt-5.3-codex-spark' model is not supported when using Codex with a ChatGPT account.",
				},
			};

			const first = resolveUnsupportedCodexFallbackModel({
				requestedModel: 'gpt-5.3-codex-spark',
				errorBody,
				attemptedModels: ['gpt-5.3-codex-spark'],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: true,
			});
			expect(first).toBe('gpt-5.6-sol');

			const second = resolveUnsupportedCodexFallbackModel({
				requestedModel: 'gpt-5.6-sol',
				errorBody: {
					error: {
						code: 'model_not_supported_with_chatgpt_account',
						message:
							"The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
					},
				},
				attemptedModels: ['gpt-5.3-codex-spark', 'gpt-5.6-sol'],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: true,
			});
			expect(second).toBe('gpt-6-luna');
		});

		it('respects legacy gpt-5.3 -> gpt-5.2 toggle when disabled', () => {
			const errorBody = {
				error: {
					code: 'model_not_supported_with_chatgpt_account',
					message:
						"The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.",
				},
			};
			// The default row no longer carries the legacy edge, so the toggle has
			// nothing to suppress: the retired id steps to its replacement.
			const canonicalFallback = resolveUnsupportedCodexFallbackModel({
				requestedModel: 'gpt-5.3-codex',
				errorBody,
				attemptedModels: ['gpt-5.3-codex'],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: false,
			});
			expect(canonicalFallback).toBe('gpt-5.6-sol');

			// A user chain that still lists the legacy edge has it suppressed.
			const legacyEdgeFallback = resolveUnsupportedCodexFallbackModel({
				requestedModel: 'gpt-5.3-codex',
				errorBody,
				attemptedModels: ['gpt-5.3-codex'],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: false,
				customChain: { 'gpt-5.3-codex': ['gpt-5.2-codex'] },
			});
			expect(legacyEdgeFallback).toBeUndefined();

			const skipsToNextTarget = resolveUnsupportedCodexFallbackModel({
				requestedModel: 'gpt-5.3-codex',
				errorBody,
				attemptedModels: ['gpt-5.3-codex'],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: false,
				customChain: { 'gpt-5.3-codex': ['gpt-5.2-codex', 'gpt-5.6-sol'] },
			});
			expect(skipsToNextTarget).toBe('gpt-5.6-sol');

			// With the toggle on, the same user chain takes the legacy edge.
			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5.3-codex',
					errorBody,
					attemptedModels: ['gpt-5.3-codex'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
					customChain: { 'gpt-5.3-codex': ['gpt-5.2-codex'] },
				}),
			).toBe('gpt-5.2-codex');
		});

		it('steps retired GPT-5.5-era ids to their named replacements', () => {
			const errorBody = {
				error: {
					code: 'model_not_supported_with_chatgpt_account',
					message:
						"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.",
				},
			};

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5.5',
					errorBody,
					attemptedModels: ['gpt-5.5'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBe('gpt-6-sol');

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5.5-pro-2026-04-23',
					errorBody: {
						error: {
							code: 'model_not_supported_with_chatgpt_account',
							message:
								"The 'gpt-5.5-pro-2026-04-23' model is not supported when using Codex with a ChatGPT account.",
						},
					},
					attemptedModels: ['gpt-5.5-pro-2026-04-23'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBe('gpt-6-astra');

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5.5',
					errorBody: {
						error: {
							message:
								'The model `gpt-5.5` does not exist or you do not have access to it.',
						},
					},
					attemptedModels: ['gpt-5.5'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBe('gpt-6-sol');
		});

		it('resolves stale bare GPT-5 and retired Codex aliases to their replacements', () => {
			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5',
					errorBody: {
						error: {
							code: 'model_not_supported_with_chatgpt_account',
							message:
								"The 'gpt-5' model is not supported when using Codex with a ChatGPT account.",
						},
					},
					attemptedModels: ['gpt-5'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBe('gpt-5.6-sol');

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: 'gpt-5.1-codex-mini',
					errorBody: {
						error: {
							code: 'model_not_supported_with_chatgpt_account',
							message:
								"The 'gpt-5.1-codex-mini' model is not supported when using Codex with a ChatGPT account.",
						},
					},
					attemptedModels: ['gpt-5.1-codex-mini'],
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBe('gpt-5.6-terra');
		});
	});

	describe('handleSuccessResponse', () => {
		it('logs warning when Deprecation header is present', async () => {
			const warnSpy = vi.spyOn(loggerModule, 'logWarn');
			const headers = new Headers({ 'Deprecation': 'true' });
			const response = new Response('{}', { status: 200, headers });
			
			await handleSuccessResponse(response, false);
			
			expect(warnSpy).toHaveBeenCalledWith('API deprecation notice', { deprecation: 'true', sunset: null });
		});

		it('logs warning when Sunset header is present', async () => {
			const warnSpy = vi.spyOn(loggerModule, 'logWarn');
			const headers = new Headers({ 'Sunset': 'Sat, 01 Jan 2030 00:00:00 GMT' });
			const response = new Response('{}', { status: 200, headers });
			
			await handleSuccessResponse(response, false);
			
			expect(warnSpy).toHaveBeenCalledWith('API deprecation notice', { deprecation: null, sunset: 'Sat, 01 Jan 2030 00:00:00 GMT' });
		});

		it('does not log warning when no deprecation headers present', async () => {
			const warnSpy = vi.spyOn(loggerModule, 'logWarn');
			const response = new Response('{}', { status: 200 });

			await handleSuccessResponse(response, false);

			expect(warnSpy).not.toHaveBeenCalled();
		});

		// request-01: deprecation/sunset headers must also be logged on the ERROR
		// path (e.g. a sunset endpoint returning 4xx), not only on success.
		it('logs deprecation/sunset headers on the error response path', async () => {
			const warnSpy = vi.spyOn(loggerModule, 'logWarn');
			const headers = new Headers({ Sunset: 'Sat, 01 Jan 2030 00:00:00 GMT' });
			const response = new Response('{"error":{"message":"gone"}}', {
				status: 410,
				headers,
			});

			await handleErrorResponse(response);

			expect(warnSpy).toHaveBeenCalledWith('API deprecation notice', {
				deprecation: null,
				sunset: 'Sat, 01 Jan 2030 00:00:00 GMT',
			});
		});

		it('returns stream as-is for streaming requests', async () => {
			const response = new Response('stream body', { status: 200 });
			
			const result = await handleSuccessResponse(response, true);
			
			expect(result.status).toBe(200);
			const text = await result.text();
			expect(text).toBe('stream body');
		});

		it('reports streaming usage only once the body is consumed', async () => {
			const onUsage = vi.fn();
			const response = new Response(
				[
					'data: {"type":"response.output_text.delta","delta":"hi"}',
					'',
					'data: {"type":"response.completed","response":{"usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":400},"output_tokens":500,"output_tokens_details":{"reasoning_tokens":200},"total_tokens":1500}}}',
					'',
				].join('\n'),
				{ status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }) },
			);

			const result = await handleSuccessResponse(response, true, { onUsage });

			// The tee only sees bytes the client pulls, so nothing is known yet.
			// This is why the plugin host defers its usage-ledger row instead of
			// writing it when the handler returns.
			expect(onUsage).not.toHaveBeenCalled();

			const text = await result.text();

			// The stream is passed through untouched.
			expect(text).toContain('response.output_text.delta');
			expect(onUsage).toHaveBeenCalledTimes(1);
			expect(onUsage).toHaveBeenCalledWith({
				inputTokens: 1000,
				// reasoning_tokens is a SUBSET of output_tokens upstream, but
				// estimateUsageCostUsd prices the two buckets as disjoint, so it is
				// subtracted out or every reasoning request is billed twice.
				outputTokens: 300,
				cachedInputTokens: 400,
				reasoningTokens: 200,
				totalTokens: 1500,
			});
		});

		it('reports non-streaming usage before returning, from the assembled response', async () => {
			const onUsage = vi.fn();
			const response = new Response(
				[
					'data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":10,"output_tokens":4,"total_tokens":14}}}',
					'',
				].join('\n'),
				{ status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }) },
			);

			await handleSuccessResponse(response, false, { onUsage });

			// The non-streaming branch already holds the whole response, so the
			// caller can fold the counts straight into its ledger row.
			expect(onUsage).toHaveBeenCalledWith(
				expect.objectContaining({ inputTokens: 10, outputTokens: 4, totalTokens: 14 }),
			);
		});

		it('leaves the stream untouched when no usage callback is supplied', async () => {
			const body = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":1}}}\n\n';
			const response = new Response(body, {
				status: 200,
				headers: new Headers({ 'content-type': 'text/event-stream' }),
			});

			const result = await handleSuccessResponse(response, true);

			expect(await result.text()).toBe(body);
		});

		it('captures response ids from streaming semantic SSE without rewriting the stream', async () => {
			const onResponseId = vi.fn();
			const response = new Response(
				[
					'data: {"type":"response.created","response":{"id":"resp_stream_123"}}',
					'',
					'data: {"type":"response.done","response":{"id":"resp_stream_123"}}',
					'',
				].join('\n'),
				{ status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }) },
			);

			const result = await handleSuccessResponse(response, true, { onResponseId });
			const text = await result.text();

			expect(text).toContain('"resp_stream_123"');
			expect(onResponseId).toHaveBeenCalledWith('resp_stream_123');
			expect(onResponseId).toHaveBeenCalledTimes(1);
		});
	});

	describe('handleErrorResponse error normalization', () => {
		it('extracts nested error.message', async () => {
			const body = { error: { message: 'nested error message', type: 'test_type', code: 'test_code' } };
			const response = new Response(JSON.stringify(body), { status: 500 });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { message: string; type?: string; code?: string } };
			
			expect(json.error.message).toBe('nested error message');
			expect(json.error.type).toBe('test_type');
			expect(json.error.code).toBe('test_code');
		});

		it('extracts top-level message', async () => {
			const body = { message: 'top-level message' };
			const response = new Response(JSON.stringify(body), { status: 500 });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('top-level message');
		});

		it('uses trimmed body text when JSON parses to non-record (line 463 coverage)', async () => {
			const response = new Response('"just a string"', { status: 500 });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('"just a string"');
		});

		it('uses body text when no structured error', async () => {
			const response = new Response('plain text error', { status: 500 });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('plain text error');
		});

		it('uses statusText when body is empty', async () => {
			const response = new Response('', { status: 500, statusText: 'Internal Server Error' });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('Internal Server Error');
		});

	it('uses fallback message when everything is empty', async () => {
		const response = new Response('', { status: 500, statusText: '' });
		
		const { response: result } = await handleErrorResponse(response);
		const json = await result.json() as { error: { message: string } };
		
		expect(json.error.message).toBe('Request failed');
	});

		it('handles numeric error codes', async () => {
			const body = { error: { message: 'error', code: 12345 } };
			const response = new Response(JSON.stringify(body), { status: 500 });
			
			const { response: result } = await handleErrorResponse(response);
			const json = await result.json() as { error: { code?: string | number } };
			
			expect(json.error.code).toBe(12345);
		});

		it('includes 401 diagnostics from response headers', async () => {
			const body = { error: { message: 'Unauthorized' } };
			const headers = new Headers({
				'cf-ray': 'abc123-def',
				'x-request-id': 'req_123',
			});
			const response = new Response(JSON.stringify(body), { status: 401, headers });

			const { response: result } = await handleErrorResponse(response, {
				requestCorrelationId: 'corr-1',
				threadId: 'thread-1',
			});
			const json = await result.json() as {
				error: {
					message: string;
					diagnostics?: {
						cfRay?: string;
						requestId?: string;
						correlationId?: string;
						threadId?: string;
						httpStatus?: number;
					};
				};
			};

			expect(json.error.message).toContain('codex-multi-auth login');
			expect(json.error.diagnostics).toEqual(
				expect.objectContaining({
					cfRay: 'abc123-def',
					requestId: 'req_123',
					correlationId: 'corr-1',
					threadId: 'thread-1',
					httpStatus: 401,
				}),
			);
		});

		it('rewrites normalized "not currently available" 400 wording as an entitlement error', async () => {
			// request-fetch: a 400 body using the normalized
			// "not currently available for this chatgpt account" wording (without the
			// legacy "not supported when using codex" phrasing) must still trigger the
			// entitlement-error rewrite + fallback guidance, matching
			// getUnsupportedCodexModelInfo.
			const response = new Response(
				"The model 'gpt-5.3-codex' is not currently available for this chatgpt account.",
				{ status: 400 },
			);

			const { response: result } = await handleErrorResponse(response);
			const json = (await result.json()) as {
				error: { message: string; type?: string; code?: string; unsupported_model?: string };
			};

			expect(json.error.type).toBe('entitlement_error');
			expect(json.error.code).toBe('model_not_supported_with_chatgpt_account');
			expect(json.error.unsupported_model).toBe('gpt-5.3-codex');
			expect(json.error.message).toContain('entitlement gate');
		});
	});

	describe('handleErrorResponse edge cases', () => {
		it('does not remap 404s with free-text usage-limit messages', async () => {
			const response = new Response('usage limit exceeded - please try again', { status: 404 });
			
			const { response: result, rateLimit } = await handleErrorResponse(response);
			
			expect(result.status).toBe(404);
			expect(rateLimit).toBeUndefined();
		});

		it('remaps structured 404s with rate_limit_exceeded codes', async () => {
			const response = new Response(
				JSON.stringify({
					error: {
						code: 'rate_limit_exceeded',
						message: 'upstream overloaded',
					},
				}),
				{ status: 404 },
			);

			const { response: result, rateLimit } = await handleErrorResponse(response);

			expect(result.status).toBe(429);
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('does not remap 404s with malformed json bodies', async () => {
			const response = new Response('{ invalid json', { status: 404 });

			const { response: result, rateLimit } = await handleErrorResponse(response);

			expect(result.status).toBe(404);
			expect(rateLimit).toBeUndefined();
		});

		it('does not treat non-429 rate-limit text as a cooldown signal', async () => {
			const response = new Response('rate_limit_exceeded - upstream overloaded', {
				status: 500,
			});

			const { response: result, rateLimit } = await handleErrorResponse(response);

			expect(result.status).toBe(500);
			expect(rateLimit).toBeUndefined();
		});

		it('handles 429 with entitlement error code (should not be rate limit)', async () => {
			const body = { error: { code: 'usage_not_included', message: 'Not included' } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { response: result, rateLimit } = await handleErrorResponse(response);
			
			expect(result.status).toBe(429);
			expect(rateLimit).toBeUndefined();
		});

		it('handles 429 with entitlement text pattern (should not be rate limit)', async () => {
			const body = { error: { message: 'Usage not included in your plan' } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { response: result, rateLimit } = await handleErrorResponse(response);
			
			expect(result.status).toBe(429);
			expect(rateLimit).toBeUndefined();
		});

		it('handles Response that throws on clone (safeReadBody catch)', async () => {
			const response = new Response('test', { status: 500 });
			const originalClone = response.clone.bind(response);
			let cloneCallCount = 0;
			response.clone = () => {
				cloneCallCount++;
				if (cloneCallCount === 1) {
					throw new Error('Clone failed');
				}
				return originalClone();
			};
			
			const { response: result } = await handleErrorResponse(response);
			
			expect(result.status).toBe(500);
			const json = await result.json() as { error: { message: string } };
			expect(json.error.message).toBe('Request failed');
		});
	});

	describe('handleErrorResponse rate limit parsing', () => {
	it('parses retryAfterMs from body', async () => {
		const body = { error: { message: 'rate limited', retry_after_ms: 5000 } };
		const response = new Response(JSON.stringify(body), { status: 429 });
		
		const { rateLimit } = await handleErrorResponse(response);
		
		expect(rateLimit).toBeDefined();
		expect(rateLimit?.retryAfterMs).toBe(5000);
	});

		it('parses retry-after-ms header', async () => {
			const headers = new Headers({ 'retry-after-ms': '3000' });
			const response = new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit).toBeDefined();
			expect(rateLimit?.retryAfterMs).toBe(3000);
		});

		it('parses retry-after header (seconds)', async () => {
			const headers = new Headers({ 'retry-after': '10' });
			const response = new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit).toBeDefined();
			expect(rateLimit?.retryAfterMs).toBe(10000);
		});

		it('parses retry-after header (http date)', async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date('2026-04-05T00:00:00.000Z'));
				const headers = new Headers({
					'retry-after': new Date('2026-04-05T00:01:30.000Z').toUTCString(),
				});
				const response = new Response(
					JSON.stringify({ error: { message: 'rate limited' } }),
					{ status: 429, headers },
				);

				const { rateLimit } = await handleErrorResponse(response);

				expect(rateLimit).toBeDefined();
				expect(rateLimit?.retryAfterMs).toBe(90_000);
			} finally {
				vi.useRealTimers();
			}
		});

		it('parses x-ratelimit-reset header (unix timestamp)', async () => {
			const futureTimestamp = Math.floor(Date.now() / 1000) + 60;
			const headers = new Headers({ 'x-ratelimit-reset': String(futureTimestamp) });
			const response = new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit).toBeDefined();
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
			expect(rateLimit?.retryAfterMs).toBeLessThanOrEqual(60000);
		});

		it('parses resetsAt from body', async () => {
			const futureTimestamp = Math.floor(Date.now() / 1000) + 30;
			const body = { error: { message: 'rate limited' }, resetsAt: futureTimestamp };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit).toBeDefined();
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('prefers the longest reset hint across reset-after-seconds and date-form reset-at headers', async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date('2026-04-05T00:00:00.000Z'));
				const headers = new Headers({
					'x-codex-primary-reset-after-seconds': '60',
					'x-codex-secondary-reset-at': new Date('2026-04-05T01:30:00.000Z').toUTCString(),
				});
				const response = new Response(
					JSON.stringify({ error: { message: 'rate limited' } }),
					{ status: 429, headers },
				);

				const { rateLimit } = await handleErrorResponse(response);

				expect(rateLimit?.retryAfterMs).toBe(90 * 60 * 1000);
			} finally {
				vi.useRealTimers();
			}
		});

		it('keeps retry_after_ms values in milliseconds', async () => {
			const body = { error: { message: 'rate limited', retry_after_ms: 5 } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit?.retryAfterMs).toBe(5);
		});

		it('interprets retry_after values as seconds', async () => {
			const body = { error: { message: 'rate limited', retry_after: 5 } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit?.retryAfterMs).toBe(5000);
		});

		it('falls back to retry-after headers when body retry values are invalid', async () => {
			const body = { error: { message: 'rate limited', retry_after_ms: -1 } };
			const headers = new Headers({ 'retry-after-ms': '2500' });
			const response = new Response(JSON.stringify(body), { status: 429, headers });

			const { rateLimit } = await handleErrorResponse(response);

			expect(rateLimit?.retryAfterMs).toBe(2500);
		});

		it('parses natural-language retry times from usage-limit messages', async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date(2026, 2, 22, 4, 0, 0, 0));
				const response = new Response(
					"You've hit your usage limit. To get more access now, send a request to your admin or try again at 6:26 AM.",
					{ status: 429 },
				);

				const { rateLimit } = await handleErrorResponse(response);

				expect(rateLimit?.retryAfterMs).toBe((2 * 60 + 26) * 60 * 1000);
			} finally {
				vi.useRealTimers();
			}
		});

		it('parses natural-language retry durations from usage-limit messages', async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date('2026-04-05T00:00:00.000Z'));
				const response = new Response(
					"You've hit your usage limit. Please try again in 2 hours.",
					{ status: 429 },
				);

				const { rateLimit } = await handleErrorResponse(response);

				expect(rateLimit?.retryAfterMs).toBe(2 * 60 * 60 * 1000);
			} finally {
				vi.useRealTimers();
			}
		});

		it('caps retryAfterMs at 7 days', async () => {
			const body = { error: { message: 'rate limited', retry_after_ms: 10 * 24 * 60 * 60 * 1000 } };
			const response = new Response(JSON.stringify(body), { status: 429 });

			const { rateLimit } = await handleErrorResponse(response);

			expect(rateLimit?.retryAfterMs).toBe(7 * 24 * 60 * 60 * 1000);
		});

		it('caps retry-after-ms header values at 7 days', async () => {
			const headers = new Headers({
				'retry-after-ms': String(10 * 24 * 60 * 60 * 1000),
			});
			const response = new Response(
				JSON.stringify({ error: { message: 'rate limited' } }),
				{ status: 429, headers },
			);

			const { rateLimit } = await handleErrorResponse(response);

			expect(rateLimit?.retryAfterMs).toBe(7 * 24 * 60 * 60 * 1000);
		});

		it('caps reset timestamp hints at 7 days', async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date('2026-04-05T00:00:00.000Z'));
				const resetAtSeconds =
					Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60;
				const headers = new Headers({
					'x-ratelimit-reset': String(resetAtSeconds),
				});
				const response = new Response(
					JSON.stringify({ error: { message: 'rate limited' } }),
					{ status: 429, headers },
				);

				const { rateLimit } = await handleErrorResponse(response);

				expect(rateLimit?.retryAfterMs).toBe(7 * 24 * 60 * 60 * 1000);
			} finally {
				vi.useRealTimers();
			}
		});

	it('handles invalid retry-after header with default fallback', async () => {
		const headers = new Headers({ 'retry-after': 'invalid' });
		const response = new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers });
		
		const { rateLimit } = await handleErrorResponse(response);
		
		expect(rateLimit?.retryAfterMs).toBe(60000);
	});

		it('handles millisecond unix timestamp in reset header', async () => {
			const futureTimestampMs = Date.now() + 45000;
			const headers = new Headers({ 'x-ratelimit-reset': String(futureTimestampMs) });
			const response = new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
		});

		it('parses resetsAt in milliseconds format from body (already in ms)', async () => {
			const futureTimestampMs = Date.now() + 30000;
			const body = { error: { message: 'rate limited', resets_at: futureTimestampMs } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit).toBeDefined();
			expect(rateLimit?.retryAfterMs).toBeGreaterThan(0);
			expect(rateLimit?.retryAfterMs).toBeLessThanOrEqual(30000);
		});

		it('handles resetsAt in the past (delta <= 0)', async () => {
			const pastTimestamp = Math.floor(Date.now() / 1000) - 60;
			const body = { error: { message: 'rate limited', resets_at: pastTimestamp } };
			const response = new Response(JSON.stringify(body), { status: 429 });
			
			const { rateLimit } = await handleErrorResponse(response);
			
			expect(rateLimit?.retryAfterMs).toBe(60000);
		});

		it('falls back to statusText when body is empty', async () => {
			const response = new Response('', { status: 500, statusText: 'Internal Server Error' });
			
			const { response: errorResponse } = await handleErrorResponse(response);
			const json = await errorResponse.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('Internal Server Error');
		});

		it('falls back to default message when body and statusText are empty', async () => {
			const response = new Response('', { status: 500, statusText: '' });
			
			const { response: errorResponse } = await handleErrorResponse(response);
			const json = await errorResponse.json() as { error: { message: string } };
			
			expect(json.error.message).toBe('Request failed');
		});
	});

	describe('transformRequestForCodex', () => {
		beforeEach(() => {
			// Exercise request transformation, not availability of GitHub prompt files.
			vi.spyOn(codexPrompts, 'getCodexInstructions').mockResolvedValue('Synthetic Codex instructions');
			vi.spyOn(hostPrompts, 'getHostCodexPrompt').mockResolvedValue('Synthetic host instructions');
		});
		it('returns undefined when init is undefined (line 166 coverage)', async () => {
			const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
			const result = await transformRequestForCodex(undefined, 'https://example.com', { global: {}, models: {} });
			expect(result).toBeUndefined();
		});

		it('returns undefined when init.body is undefined (line 166 coverage)', async () => {
			const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
			const result = await transformRequestForCodex({}, 'https://example.com', { global: {}, models: {} });
			expect(result).toBeUndefined();
		});

			it('returns undefined when init.body is not a string (line 167 coverage)', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
				const result = await transformRequestForCodex(
					{ body: new Blob(['test']) as unknown as BodyInit },
				'https://example.com',
				{ global: {}, models: {} }
				);
				expect(result).toBeUndefined();
			});

			it('transforms request when parsedBody is provided even if init.body is not a string', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
				const parsedBody = {
					model: 'gpt-5.6-sol',
					input: [{ type: 'message', role: 'user', content: 'hi' }],
				};
				const result = await transformRequestForCodex(
					{ body: new Blob(['ignored']) as unknown as BodyInit },
					'https://example.com',
					{ global: {}, models: {} },
					true,
					parsedBody,
					{ fastSession: true, fastSessionStrategy: 'always', fastSessionMaxInputItems: 12 },
				);

				expect(result).toBeDefined();
				expect(result?.body.model).toBe('gpt-5.6-sol');
				expect(typeof result?.updatedInit.body).toBe('string');
			});

			it('rethrows background-mode compatibility errors instead of falling back to the raw request', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');

				await expect(
					transformRequestForCodex(
						{
							body: JSON.stringify({
								model: 'gpt-5.4',
								background: true,
								input: [{ type: 'message', role: 'user', content: 'hello' }],
							}),
						},
						'https://example.com',
						{ global: {}, models: {} },
					),
				).rejects.toThrow(
					'Responses background mode is disabled. Enable pluginConfig.backgroundResponses or CODEX_AUTH_BACKGROUND_RESPONSES=1 to opt in.',
				);
			});

			it('suppresses deferred fast-session trimming for allowed background requests', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');

				const result = await transformRequestForCodex(
					{
						body: JSON.stringify({
							model: 'gpt-5.4',
							background: true,
							input: [
								{ id: 'msg_1', type: 'message', role: 'user', content: 'hello' },
								{ id: 'msg_2', type: 'message', role: 'assistant', content: 'hi' },
							],
						}),
					},
					'https://example.com',
					{ global: {}, models: {} },
					true,
					undefined,
					{
						fastSession: true,
						fastSessionStrategy: 'always',
						fastSessionMaxInputItems: 1,
						deferFastSessionInputTrimming: true,
						allowBackgroundResponses: true,
					},
				);

				expect(result).toBeDefined();
				expect(result?.body.background).toBe(true);
				expect(result?.deferredFastSessionInputTrim).toBeUndefined();
			});

			it('suppresses deferred fast-session trimming when config selects persistent', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
				const input = [
					{ id: 'msg_1', type: 'message', role: 'user', content: 'hello' },
					{ id: 'msg_2', type: 'message', role: 'assistant', content: 'hi' },
				];
				const options = {
					fastSession: true,
					fastSessionStrategy: 'always' as const,
					fastSessionMaxInputItems: 1,
					deferFastSessionInputTrimming: true,
				};
				const persistent = await transformRequestForCodex(
					{ body: JSON.stringify({ model: 'gpt-6.3-astra', input }) },
					'https://example.com',
					{ global: {}, models: { 'gpt-6.3-astra': { options: { reasoningEffort: 'persistent' } } } },
					true,
					undefined,
					options,
				);
				expect(persistent?.body.reasoning?.effort).toBe('disabled');
				expect(persistent?.deferredFastSessionInputTrim).toBeUndefined();

				const ordinary = await transformRequestForCodex(
					{ body: JSON.stringify({ model: 'gpt-6.3-astra', input }) },
					'https://example.com',
					{ global: {}, models: { 'gpt-6.3-astra': { options: { reasoningEffort: 'high' } } } },
					true,
					undefined,
					options,
				);
				expect(ordinary?.deferredFastSessionInputTrim).toBeDefined();
			});

			it('rethrows store=false background guardrail errors at the fetch layer', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');

				await expect(
					transformRequestForCodex(
						{
							body: JSON.stringify({
								model: 'gpt-5.4',
								background: true,
								store: false,
								input: [{ type: 'message', role: 'user', content: 'hello' }],
							}),
						},
						'https://example.com',
						{ global: {}, models: {} },
						true,
						undefined,
						{ allowBackgroundResponses: true },
					),
				).rejects.toThrow(
					'Responses background mode requires store=true and cannot be combined with stateless store=false routing.',
				);
			});

			it('returns undefined when parsedBody is empty object and init body is unavailable', async () => {
				const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
				const result = await transformRequestForCodex(
					{ body: new Blob(['ignored']) as unknown as BodyInit },
					'https://example.com',
					{ global: {}, models: {} },
					true,
					{},
				);

				expect(result).toBeUndefined();
			});

		it('returns undefined and logs error when JSON parsing fails (line 220-222 coverage)', async () => {
			const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
			const result = await transformRequestForCodex(
				{ body: 'not valid json {{{' },
				'https://example.com',
				{ global: {}, models: {} }
			);
			expect(result).toBeUndefined();
		});

		it('transforms request body successfully (lines 194-202 coverage)', async () => {
			const { transformRequestForCodex } = await import('../lib/request/fetch-helpers.js');
			const requestBody = { model: 'gpt-5.5', input: 'Hello' };
			const result = await transformRequestForCodex(
				{ body: JSON.stringify(requestBody) },
				'https://example.com',
				{ global: {}, models: {} }
			);
			expect(result).toBeDefined();
			expect(result?.body).toBeDefined();
			expect(result?.body.model).toBe('gpt-6-sol');
			expect(result?.updatedInit).toBeDefined();
		});
	describe("additional edge branches", () => {
		it("handles unsupported model info for malformed payloads", () => {
			expect(getUnsupportedCodexModelInfo(undefined).isUnsupported).toBe(false);
			expect(
				getUnsupportedCodexModelInfo({ error: "not-an-object" }).isUnsupported,
			).toBe(false);

			const info = getUnsupportedCodexModelInfo({
				error: {
					code: 123,
				},
			});
			expect(info.code).toBeUndefined();
			expect(info.message).toBeUndefined();
			expect(info.isUnsupported).toBe(false);
		});

		it("detects unsupported model from flat `detail` payload (issue #501)", () => {
			const info = getUnsupportedCodexModelInfo({
				detail:
					"The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.",
			});
			expect(info.isUnsupported).toBe(true);
			expect(info.message).toContain("gpt-5-codex");
			expect(info.unsupportedModel).toBe("gpt-5-codex");
		});

		it("detects unsupported model from `detail` even when `error` is null", () => {
			const info = getUnsupportedCodexModelInfo({
				error: null,
				detail:
					"The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.",
			});
			expect(info.isUnsupported).toBe(true);
			expect(info.unsupportedModel).toBe("gpt-5.3-codex");
		});

		it("uses `detail` access-denied wording and leaves model undefined when absent", () => {
			const info = getUnsupportedCodexModelInfo({
				detail:
					"model is not supported when using Codex with a ChatGPT account",
			});
			expect(info.isUnsupported).toBe(true);
			expect(info.unsupportedModel).toBeUndefined();
		});

		it("ignores unrelated `detail` strings", () => {
			expect(
				getUnsupportedCodexModelInfo({ detail: "you are not authorized" })
					.isUnsupported,
			).toBe(false);
			expect(
				getUnsupportedCodexModelInfo({ detail: 42 as unknown as string })
					.isUnsupported,
			).toBe(false);
		});

		it("resolves unsupported-model fallbacks with custom chains and canonicalization", () => {
			const fallback = resolveUnsupportedCodexFallbackModel({
				requestedModel: "org/gpt-5.3-codex-high",
				errorBody: {
					error: {
						code: "model_not_supported_with_chatgpt_account",
						message: "not supported when using Codex with a ChatGPT account",
					},
				},
				attemptedModels: ["", "   ", "gpt-5.3-codex"],
				fallbackOnUnsupportedCodexModel: true,
				fallbackToGpt52OnUnsupportedGpt53: true,
				customChain: {
					"": ["gpt-5-codex"],
					"gpt-5.3-codex": ["gpt-5.3-codex", "gpt-5-codex-low"],
					"bad-entry": "not-an-array" as unknown as string[],
				},
			});

			expect(fallback).toBe("gpt-5-codex");
		});

		it("returns undefined when fallback is disabled or model cannot be resolved", () => {
			const unsupportedError = {
				error: {
					code: "model_not_supported_with_chatgpt_account",
				},
			};

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: "gpt-5.3-codex",
					errorBody: unsupportedError,
					fallbackOnUnsupportedCodexModel: false,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBeUndefined();

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: undefined,
					errorBody: unsupportedError,
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBeUndefined();

			expect(
				resolveUnsupportedCodexFallbackModel({
					requestedModel: "unknown-codex-model",
					errorBody: unsupportedError,
					fallbackOnUnsupportedCodexModel: true,
					fallbackToGpt52OnUnsupportedGpt53: true,
				}),
			).toBeUndefined();
		});

		it("throws when createCodexHeaders receives invalid named-parameter candidates", () => {
			expect(() => createCodexHeaders("bad" as unknown as RequestInit)).toThrow(
				"createCodexHeaders requires accountId and accessToken",
			);

			expect(() =>
				createCodexHeaders({
					accountId: "acc",
					accessToken: "tok",
					extra: "value",
				} as unknown as CreateCodexHeadersParams),
			).toThrow("createCodexHeaders requires accountId and accessToken");

			expect(() =>
				createCodexHeaders({
					accountId: "acc",
					accessToken: 123,
				} as unknown as CreateCodexHeadersParams),
			).toThrow("createCodexHeaders requires accountId and accessToken");
		});

		it("refreshes using API auth without mutating oauth-only fields", async () => {
			const auth: Auth = { type: "api", key: "api-key" };
			const client = { auth: { set: vi.fn() } };

			vi.spyOn(refreshQueueModule, "queuedRefresh").mockResolvedValue({
				type: "success",
				access: "new-access",
				refresh: "new-refresh",
				expires: Date.now() + 60_000,
			} as never);

			const updated = await refreshAndUpdateToken(auth, client as never);
			expect(updated).toBe(auth);
			expect(client.auth.set).toHaveBeenCalledTimes(1);
		});

		it("transforms parsed body when init is undefined", async () => {
			const { transformRequestForCodex } =
				await import("../lib/request/fetch-helpers.js");
			const result = await transformRequestForCodex(
				undefined,
				"https://example.com",
				{ global: {}, models: {} },
				true,
				{
					model: "gpt-5.6-sol",
					input: [{ type: "message", role: "user", content: "hello" }],
				},
			);

			expect(result).toBeDefined();
			expect(typeof result?.updatedInit.body).toBe("string");
			expect(result?.body.model).toBe("gpt-5.6-sol");
		});

		it("adds codex-multi-auth login hint for unauthorized top-level, trimmed, statusText, and fallback messages", async () => {
			const topLevel = await handleErrorResponse(
				new Response(JSON.stringify({ message: "token invalid" }), {
					status: 401,
					statusText: "Unauthorized",
				}),
			);
			const topLevelJson = (await topLevel.response.json()) as {
				error: { message: string };
			};
			expect(topLevelJson.error.message).toContain("codex-multi-auth login");

			const trimmed = await handleErrorResponse(
				new Response("plain auth failure", {
					status: 401,
					statusText: "Unauthorized",
				}),
			);
			const trimmedJson = (await trimmed.response.json()) as {
				error: { message: string };
			};
			expect(trimmedJson.error.message).toContain("codex-multi-auth login");

			const statusText = await handleErrorResponse(
				new Response("", { status: 401, statusText: "Unauthorized" }),
			);
			const statusTextJson = (await statusText.response.json()) as {
				error: { message: string };
			};
			expect(statusTextJson.error.message).toContain("codex-multi-auth login");

			const fallback = await handleErrorResponse(
				new Response("", { status: 401, statusText: "" }),
			);
			const fallbackJson = (await fallback.response.json()) as {
				error: { message: string };
			};
			expect(fallbackJson.error.message).toContain("codex-multi-auth login");
		});

		it("does not remap empty 404 bodies to rate limits", async () => {
			const { response, rateLimit } = await handleErrorResponse(
				new Response("", { status: 404 }),
			);
			expect(response.status).toBe(404);
			expect(rateLimit).toBeUndefined();
		});

		it("falls back to default retry window when retry metadata is invalid", async () => {
			const pastUnixSeconds = Math.floor(Date.now() / 1000) - 60;
			const response = new Response(
				JSON.stringify({
					error: {
						message: "rate limited",
						retry_after_ms: "not-a-number",
						retry_after: 0,
						resets_at: "also-bad",
					},
				}),
				{
					status: 429,
					headers: {
						"retry-after-ms": "NaN",
						"retry-after": "0",
						"x-ratelimit-reset": String(pastUnixSeconds),
					},
				},
			);

			const { rateLimit } = await handleErrorResponse(response);
			expect(rateLimit?.retryAfterMs).toBe(60000);
		});

		it("uses generic unsupported model placeholder when body has no quoted model", async () => {
			const body = {
				detail:
					"model is not supported when using Codex with a ChatGPT account",
			};
			const response = new Response(JSON.stringify(body), {
				status: 400,
				statusText: "Bad Request",
			});

			const { response: result } = await handleErrorResponse(response);
			const json = (await result.json()) as {
				error: { unsupported_model?: string };
			};
			expect(json.error.unsupported_model).toBe("requested model");
		});
	});
});

});
