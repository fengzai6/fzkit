import { AxiosError } from 'axios';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import { createSseClient, type SseOptions } from '../../src/sse';
import type { Credential } from '../../src/session';
import { createCredential } from '../../src/session';
import { queueAxiosError, queueCustomHandler, queueResponse } from '../test-utils/http-test-server';
import { createFetchSequence } from '../test-utils/sse-test-utils';

function credentialFixture(cookie = false) {
  const original = { token: cookie ? null : 'initial', version: 0 };
  const updated = { token: cookie ? null : 'updated', version: 1 };
  const credential = {
    getCredential: vi.fn(async () => original),
    recover: vi.fn<Credential['recover']>(async () => updated),
    refresh: async () => updated,
    clear: async () => {},
  } satisfies Credential;
  return { original, credential };
}

function consume(sse: ReturnType<typeof createSseClient>, options: SseOptions) {
  return new Promise<string>((resolve) => {
    sse('/stream', { reconnect: false, ...options, onClose: resolve });
  });
}

describe('credential transport', () => {
  it('refreshes dynamic headers and reports a repeated write rejection once', async () => {
    const { credential } = credentialFixture();
    const onError = vi.fn();
    let sequence = 0;
    const http = createHttpClient({
      credential,
      authReplayPolicy: { methods: ['post'] },
      headersProvider: () => ({ 'X-Sequence': String(++sequence) }),
      onError,
    });
    const sent: unknown[] = [];
    for (const message of ['first', 'last']) {
      queueCustomHandler(async ({ headers }) => {
        sent.push([headers.get('X-Sequence'), headers.get('Authorization')]);
        throw { status: 401, data: message };
      });
    }
    await expect(http.post('/write', 'payload')).rejects.toMatchObject({
      response: { data: 'last' },
    });
    expect(sent).toEqual([
      ['1', 'Bearer initial'],
      ['2', 'Bearer updated'],
    ]);
    expect(credential.recover).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(AxiosError), { type: 'request' });
  });

  it('does not route a stream rejected by auth to general retries', async () => {
    const { credential } = credentialFixture();
    const shouldRetry = vi.fn(() => true);
    const http = createHttpClient({
      credential,
      authReplayPolicy: { methods: 'all' },
      retryPolicy: { maxRetries: 1, shouldRetry, retryDelay: () => 0 },
    });
    queueAxiosError({ status: 401 });
    await expect(
      http.post('/upload', new ReadableStream(), { transformRequest: [] })
    ).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(shouldRetry).not.toHaveBeenCalled();
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it('recovers opted-in business failures once and preserves vetoed responses', async () => {
    const { credential, original } = credentialFixture();
    const onBusinessResponse = vi.fn();
    const shouldReplay = vi.fn(({ url }) => url !== '/pay');
    const http = createHttpClient({
      credential,
      authReplayPolicy: { methods: 'all', shouldReplay },
      shouldRefreshByResponse: ({ data }) => data === 'expired',
      onBusinessResponse,
    });
    queueResponse({ status: 200, data: 'expired' });
    expect((await http.post('/pay', 'body')).data).toBe('expired');
    expect(credential.recover).not.toHaveBeenCalled();
    queueResponse({ status: 200, data: 'expired' });
    queueResponse({ status: 200, data: 'ok' });
    expect((await http.post('/search', 'body')).data).toBe('ok');
    expect(credential.recover).toHaveBeenCalledExactlyOnceWith(original);
    expect(shouldReplay).toHaveBeenCalledTimes(2);
    expect(onBusinessResponse.mock.calls.map(([response]) => response.data)).toEqual([
      'expired',
      'ok',
    ]);
  });

  it.each([
    ['/v1/auth', '/auth/login'],
    ['/auth', '/auth/login'],
    ['/auth', 'https://api.example/v1/auth/login?next=/home#form'],
  ])('HTTP 和 SSE 按 %s 跳过 %s 的鉴权恢复', async (skip, url) => {
    const { credential } = credentialFixture();
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.example/v1' },
      credential,
      skipRefreshUrls: [skip],
    });
    queueResponse({ status: 401, data: 'original' });
    queueResponse({ status: 200, data: 'unexpected' });
    const response = await http.get(url);
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    await new Promise((resolve) => http.sse(url, { fetch, reconnect: false, onClose: resolve }));
    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it.each([{ url: '' }, {}])(
    'HTTP 空地址或省略地址时按完整 baseURL 跳过恢复 %o',
    async (config) => {
      const { credential } = credentialFixture();
      const http = createHttpClient({
        axiosConfig: { baseURL: 'https://api.example/v1/auth/login' },
        credential,
        skipRefreshUrls: ['/v1/auth'],
      });
      queueResponse({ status: 401, data: 'original' });
      queueResponse({ status: 200, data: 'unexpected' });
      const result = await http.request({ method: 'get', ...config });
      expect(result.status).toBe(401);
      expect(credential.recover).not.toHaveBeenCalled();
    }
  );

  it('http.sse 保留绝对地址，按实发路径跳过恢复', async () => {
    const { credential } = credentialFixture();
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.example/v1', allowAbsoluteUrls: false },
      credential,
      skipRefreshUrls: ['/auth'],
    });
    const fetch = createFetchSequence([new Response(null, { status: 401 })]);
    const url = 'https://other.example/auth/login';
    await new Promise((resolve) => http.sse(url, { fetch, reconnect: false, onClose: resolve }));
    expect(fetch.mock.calls.map(([target]) => target)).toEqual([url]);
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it('respects skip paths, custom status and SSE POST isolation under all', async () => {
    const { credential } = credentialFixture();
    const shouldReplay = vi.fn(() => true);
    const http = createHttpClient({
      credential,
      unauthorizedStatusCode: 498,
      skipRefreshUrls: ['/auth'],
      authReplayPolicy: { methods: 'all', shouldReplay },
    });
    queueAxiosError({ status: 498 });
    await expect(http.post('/auth/login', 'body')).rejects.toMatchObject({
      response: { status: 498 },
    });
    const fetch = vi.fn(async () => new Response(null, { status: 498 }));
    expect(await consume(http.sse, { method: 'POST', json: {}, fetch })).toBe('error');
    expect(fetch).toHaveBeenCalledOnce();
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(credential.recover).not.toHaveBeenCalled();
    queueAxiosError({ status: 498 });
    queueResponse({ status: 200, data: 'ok' });
    expect((await http.post('/orders', 'body')).data).toBe('ok');
    expect(shouldReplay).toHaveBeenCalledOnce();
  });

  it.each(['post', 'get'])('preserves a non-replayable %s business response', async (method) => {
    const { credential } = credentialFixture();
    const onBusinessResponse = vi.fn();
    const http = createHttpClient({
      credential,
      shouldRefreshByResponse: () => true,
      onBusinessResponse,
    });
    queueResponse({ status: 200, data: 'expired' });
    const response = await http.request({
      method,
      url: '/orders',
      data: method === 'get' ? 'body' : undefined,
    });
    expect(response).toMatchObject({ status: 200, data: 'expired' });
    expect(onBusinessResponse).toHaveBeenCalledExactlyOnceWith(response);
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it('passes a repeated business failure to the business hook after one replay', async () => {
    const { credential } = credentialFixture();
    const onBusinessResponse = vi.fn();
    const http = createHttpClient({
      credential,
      shouldRefreshByResponse: () => true,
      onBusinessResponse,
    });
    queueResponse({ status: 200, data: 'expired' });
    queueResponse({ status: 200, data: 'still expired' });
    const response = await http.get('/orders');
    expect(response.data).toBe('still expired');
    expect(onBusinessResponse).toHaveBeenCalledExactlyOnceWith(response);
    expect(credential.recover).toHaveBeenCalledTimes(1);
  });

  const legacyKeys = [
    'getAccessToken',
    'refreshAccessToken',
    'refreshManager',
    'refreshScopeKey',
    'refreshCooldownMs',
    'onAuthFailure',
    'refreshBufferMs',
    'refreshFailureCodes',
    'isRefreshFailure',
    'errorMessages',
  ] as const;

  it('excludes legacy options from the credential branch', () => {
    type Options = NonNullable<Parameters<typeof createHttpClient>[0]>;
    expectTypeOf<Options[(typeof legacyKeys)[number]]>().toEqualTypeOf<undefined>();
  });

  it.each(legacyKeys)('rejects defined legacy option %s with a credential', (key) => {
    const { credential } = credentialFixture();
    expect(() => createHttpClient({ credential, [key]: 0 })).toThrow(/legacy/);
    expect(() => createHttpClient({ axiosConfig: {}, [key]: 0 })).toThrow(/legacy/);
  });

  it('rejects the old standalone SSE refresh pipeline', () => {
    expect(() => createSseClient({ createAuthSession: vi.fn() } as never)).toThrow(/credential/i);
  });

  it.each([429, 511])('stops static SSE POST on auth status %i', async (status) => {
    const http = createHttpClient({ unauthorizedStatusCode: status });
    const fetch = vi.fn(async () => new Response(null, { status }));
    const onError = vi.fn();
    const reason = await consume(http.sse, {
      method: 'POST',
      headers: { Authorization: 'Bearer static' },
      json: { task: 'generate' },
      reconnect: undefined,
      maxRetries: 1,
      retryDelay: () => 0,
      fetch,
      onError,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(reason).toBe('error');
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status }));
  });

  it('uses a credential supplied by a prototype getter for both HTTP and SSE', async () => {
    const { credential } = credentialFixture();
    class Options {
      get credential() {
        return credential;
      }
    }
    const http = createHttpClient(new Options());
    queueCustomHandler(async (config) => ({ data: config.headers.get('Authorization') }));
    const response = await http.get('/profile');
    let streamAuth: string | null = null;
    await consume(http.sse, {
      fetch: async (_, init) => {
        streamAuth = new Headers(init?.headers).get('Authorization');
        return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    expect([response.data, streamAuth]).toEqual(['Bearer initial', 'Bearer initial']);
  });

  it('reports SSE recovery errors only to the subscription without a handshake status', async () => {
    const { credential } = credentialFixture();
    const cause = new Error('storage failed');
    credential.recover.mockRejectedValueOnce(cause);
    const onError = vi.fn();
    const globalError = vi.fn();
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    const http = createHttpClient({ credential, onError: globalError });
    expect(await consume(http.sse, { fetch, onError })).toBe('error');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].cause).toBe(cause);
    expect(onError.mock.calls[0][0].status).toBeUndefined();
    expect(globalError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['method', 'headers'])('handles adapter-normalized %s on replay', async (field) => {
    const { credential } = credentialFixture();
    const http = createHttpClient({ credential });
    queueCustomHandler(async (config) => {
      if (field === 'method') config.method = 'GET';
      else Object.assign(config, { headers: config.headers.toJSON() });
      throw { status: 401 };
    });
    queueResponse({ status: 200, data: true });
    const result = await http.get('/orders');
    expect(result.config.headers.get('Authorization')).toBe('Bearer updated');
  });

  it('handles a 401 accepted by validateStatus once', async () => {
    const { credential } = credentialFixture();
    const http = createHttpClient({ credential });
    queueResponse({ status: 401, data: null });
    queueResponse({ status: 200, data: true });
    const response = await http.get('/orders', { validateStatus: () => true });
    expect(response.status).toBe(200);
    expect(credential.recover).toHaveBeenCalledTimes(1);
  });

  it('does not replay a copied request that the adapter turned into a POST', async () => {
    const { credential } = credentialFixture();
    let sent = 0;
    const http = createHttpClient({
      credential,
      axiosConfig: {
        adapter: async (request) => {
          sent++;
          const config = { ...request, method: 'post', data: 'body' };
          throw new AxiosError('unauthorized', 'ERR_BAD_REQUEST', config, null, {
            config,
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            data: null,
          });
        },
      },
    });
    await expect(http.get('/jobs')).rejects.toMatchObject({ response: { status: 401 } });
    expect(credential.recover).not.toHaveBeenCalled();
    expect(sent).toBe(1);
  });

  it('does not replay a POST on EOF by default', async () => {
    const { credential } = credentialFixture();
    const fetch = vi.fn(
      async () => new Response('', { headers: { 'content-type': 'text/event-stream' } })
    );
    const reason = await consume(createSseClient({ credential }), {
      method: 'POST',
      reconnect: undefined,
      maxRetries: 1,
      retryDelay: () => 0,
      fetch,
    });
    expect(reason).toBe('reconnect-disabled');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('closes without another request when a credential is cleared during a delayed 401', async () => {
    const refresh = vi.fn(() => 'new');
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const http = createHttpClient({ credential });
    queueCustomHandler(async () => {
      await credential.clear();
      throw { status: 401 };
    });
    await expect(http.get('/orders')).rejects.toThrow(/cleared/i);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shares one recovery across HTTP and SSE and respects custom headers', async () => {
    const refresh = vi.fn(() => 'fresh');
    const credential = createCredential({ store: { read: () => 'stale' }, refresh });
    const http = createHttpClient({
      credential,
      accessTokenHeaderName: 'X-Token',
      accessTokenPrefix: '',
    });
    const httpTokens: unknown[] = [];
    const sseTokens: (string | null)[] = [];
    queueCustomHandler(async (config) => {
      httpTokens.push(config.headers.get('X-Token'));
      throw { status: 401 };
    });
    queueCustomHandler(async (config) => {
      httpTokens.push(config.headers.get('X-Token'));
      return { status: 200 };
    });
    await Promise.all([
      http.get('/orders'),
      consume(http.sse, {
        fetch: async (_, init) => {
          sseTokens.push(new Headers(init?.headers).get('X-Token'));
          if (sseTokens.length === 1) return new Response(null, { status: 401 });
          return new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    ]);
    expect(httpTokens).toEqual(['stale', 'fresh']);
    expect(sseTokens).toEqual(httpTokens);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps auth on a network retry after recovery', async () => {
    const credential = createCredential({ store: { read: () => 'stale' }, refresh: () => 'fresh' });
    const http = createHttpClient({
      credential,
      retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
    });
    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 503 });
    queueResponse({ status: 200, data: null });
    const response = await http.get('/orders');
    expect(response.config.headers.get('Authorization')).toBe('Bearer fresh');
  });

  it('does not coalesce requests across cookie credential versions', async () => {
    const credential = createCredential({ cookie: true, refresh: () => null });
    const http = createHttpClient({ credential, dedupePolicy: { enabled: true } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal!: () => void;
    const started = new Promise<void>((resolve) => {
      signal = resolve;
    });
    queueCustomHandler(async () => {
      signal();
      await gate;
      return { data: 'old' };
    });
    queueResponse({ status: 200, data: 'new' });
    const first = http.get('/orders');
    await started;
    await credential.refresh();
    const second = http.get('/orders');
    setTimeout(release, 0);
    expect((await second).data).toBe('new');
    expect((await first).data).toBe('old');
  });

  it('passes the exact rejected snapshot and uses the returned token for a single HTTP replay', async () => {
    const { credential, original } = credentialFixture();
    const http = createHttpClient({ credential });
    const seen: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      queueCustomHandler(async (config) => {
        seen.push(config.headers.get('Authorization'));
        throw { status: 401 };
      });
    }
    await expect(http.get('/orders')).rejects.toMatchObject({ response: { status: 401 } });
    expect(seen).toEqual(['Bearer initial', 'Bearer updated']);
    expect(credential.recover).toHaveBeenCalledExactlyOnceWith(original);
    expect(credential.recover.mock.calls[0]?.[0]).toBe(original);
  });

  it('recovers a cookie HTTP request without injecting an Authorization header', async () => {
    const { credential } = credentialFixture(true);
    const http = createHttpClient({ credential });
    queueAxiosError({ status: 401 });
    queueResponse({ status: 200, data: true });
    const response = await http.get('/orders');
    expect(response.config.headers.has('Authorization')).toBe(false);
    expect(credential.recover).toHaveBeenCalledTimes(1);
  });

  it('isolates explicit auth and skips unsafe HTTP replays', async () => {
    const { credential } = credentialFixture();
    const http = createHttpClient({ credential });
    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 401 });
    await expect(http.get('/', { headers: { Authorization: '' } })).rejects.toThrow();
    await expect(http.get('/', { auth: { username: 'test', password: '' } })).rejects.toThrow();
    expect(credential.getCredential).not.toHaveBeenCalled();
    await expect(http.post('/orders')).rejects.toThrow();
    expect(credential.getCredential).toHaveBeenCalledTimes(1);
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it.each(['standalone', 'integrated'])('limits %s SSE to one handshake replay', async (kind) => {
    const { credential, original } = credentialFixture();
    const sse =
      kind === 'standalone'
        ? createSseClient({ credential })
        : createHttpClient({ credential }).sse;
    const seen: (string | null)[] = [];
    await consume(sse, {
      fetch: async (_, init) => {
        seen.push(new Headers(init?.headers).get('Authorization'));
        return new Response(null, { status: 401 });
      },
    });
    expect(seen).toEqual(['Bearer initial', 'Bearer updated']);
    expect(credential.recover).toHaveBeenCalledTimes(1);
    expect(credential.recover.mock.calls[0]?.[0]).toBe(original);
  });

  it('does not recover explicit SSE auth or replay POST', async () => {
    const { credential } = credentialFixture();
    const sse = createHttpClient({ credential }).sse;
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    await consume(sse, { fetch, headers: { authorization: 'custom' } });
    expect(credential.getCredential).not.toHaveBeenCalled();
    await consume(sse, { fetch, method: 'POST', json: {} });
    expect(credential.getCredential).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(credential.recover).not.toHaveBeenCalled();
  });
});
