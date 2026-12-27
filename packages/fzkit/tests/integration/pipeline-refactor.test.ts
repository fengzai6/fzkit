import axios, { AxiosError, type AxiosAdapter, type AxiosResponse } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { attachAxiosSession } from '../../src/axios';
import { createHttpClient } from '../../src/http-client';
import { createCredential, isCredentialError, type Credential } from '../../src/session';
import { createSseClient } from '../../src/sse';
import { queueAxiosError, queueCustomHandler, queueResponse } from '../test-utils/http-test-server';

function wrapWithPlainDecorator(inner: Credential): Credential {
  return {
    get active() {
      return inner.active;
    },
    assertActive: () => inner.assertActive(),
    getCredential: () => inner.getCredential(),
    recover: (rejected) => inner.recover(rejected),
    refresh: () => inner.refresh(),
    clear: () => inner.clear(),
  };
}

describe('unified HTTP transport pipeline & session contract', () => {
  it('runs user interceptors and transformRequest once for default GET 401 replay with res => res.data', async () => {
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.example' },
      credential,
    });
    const reqInterceptor = vi.fn((config) => config);
    const resInterceptor = vi.fn((res: AxiosResponse) => res.data);
    const transformRequest = vi.fn((data: unknown) => data);
    http.interceptors.request.use(reqInterceptor);
    http.interceptors.response.use(resInterceptor);

    queueAxiosError({ status: 401 });
    queueResponse({ status: 200, data: { ok: true } });

    const data = await http.get('/orders', { transformRequest });
    expect(data).toEqual({ ok: true });
    expect(reqInterceptor).toHaveBeenCalledTimes(1);
    expect(resInterceptor).toHaveBeenCalledTimes(1);
    expect(transformRequest).toHaveBeenCalledTimes(1);
  });

  it('runs user interceptors once across POST 401 replay, 503 retry, and 503+401 combination', async () => {
    const refresh = vi.fn(() => 'new');
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.example' },
      credential,
      authReplayPolicy: { methods: ['post'] },
      retryPolicy: { maxRetries: 2, retryDelay: () => 0 },
    });
    const reqInterceptor = vi.fn((config) => config);
    const resInterceptor = vi.fn((res: AxiosResponse) => res.data);
    const transformRequest = vi.fn((data: unknown) => JSON.stringify(data));
    http.interceptors.request.use(reqInterceptor);
    http.interceptors.response.use(resInterceptor);

    const seen: Array<{ auth: unknown; body: unknown }> = [];
    const responses = [
      () => {
        throw { status: 503 };
      },
      () => {
        throw { status: 401 };
      },
      () => ({ status: 200, data: { saved: true } }),
    ];
    for (const respond of responses) {
      queueCustomHandler(async (config) => {
        seen.push({ auth: config.headers.get('Authorization'), body: config.data });
        return respond();
      });
    }

    const result = await http.post('/orders', { item: 1 }, { transformRequest });
    expect(result).toEqual({ saved: true });
    expect(seen).toEqual([
      { auth: 'Bearer old', body: '{"item":1}' },
      { auth: 'Bearer old', body: '{"item":1}' },
      { auth: 'Bearer new', body: '{"item":1}' },
    ]);
    expect(reqInterceptor).toHaveBeenCalledTimes(1);
    expect(resInterceptor).toHaveBeenCalledTimes(1);
    expect(transformRequest).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('caps auth recovery at once independently of retryPolicy.maxRetries', async () => {
    const refresh = vi.fn(() => 'new');
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const http = createHttpClient({
      credential,
      retryPolicy: { maxRetries: 3, retryDelay: () => 0 },
    });
    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 503 });
    queueAxiosError({ status: 401 });

    await expect(http.get('/orders')).rejects.toMatchObject({ response: { status: 401 } });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('transforms raw JSON once before shouldRefreshByResponse and retryPolicy.shouldRetry', async () => {
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const transformCount = vi.fn();
    const shouldRefreshByResponse = vi.fn(
      (res: AxiosResponse<unknown>) => (res.data as { code?: number })?.code === 40101
    );
    const shouldRetry = vi.fn((error: unknown) => {
      if (!axios.isAxiosError(error)) return false;
      return (error.response?.data as { retryable?: boolean })?.retryable === true;
    });

    const http = createHttpClient({
      credential,
      shouldRefreshByResponse,
      retryPolicy: { maxRetries: 1, shouldRetry, retryDelay: () => 0 },
      axiosConfig: {
        transformResponse: [
          (raw: unknown) => {
            transformCount();
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
          },
        ],
      },
    });

    queueResponse({ status: 200, data: JSON.stringify({ code: 40101 }) });
    queueAxiosError({ status: 503, data: JSON.stringify({ retryable: true }) });
    queueResponse({ status: 200, data: JSON.stringify({ code: 0, value: 42 }) });

    const response = await http.get('/report');
    expect(response.data).toEqual({ code: 0, value: 42 });
    // authRetried 为 true 后不再重复调用 shouldRefreshByResponse
    expect(shouldRefreshByResponse).toHaveBeenCalledOnce();
    expect(shouldRetry).toHaveBeenCalledOnce();
    // 仅针对 3 次真实 HTTP 响应各执行 1 次，dispatchRequest 不再二次执行
    expect(transformCount).toHaveBeenCalledTimes(3);
  });

  it('aborts retryDelay immediately on AbortSignal and skips retrying ReadableStream bodies', async () => {
    const controller = new AbortController();
    const http = createHttpClient({
      retryPolicy: { maxRetries: 2, retryDelay: () => 30_000 },
    });
    queueAxiosError({ status: 503 });
    const start = Date.now();
    const pending = http.get('/slow', { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(Date.now() - start).toBeLessThan(2_000);

    const shouldRetry = vi.fn(() => true);
    const streamClient = createHttpClient({
      retryPolicy: { maxRetries: 2, shouldRetry, retryDelay: () => 0 },
    });
    queueAxiosError({ status: 503 });
    await expect(
      streamClient.post('/upload', new ReadableStream(), { transformRequest: [] })
    ).rejects.toMatchObject({ response: { status: 503 } });
    expect(shouldRetry).not.toHaveBeenCalled();
  });

  it('enforces same-origin credential protection in createHttpClient', async () => {
    const credential = createCredential({ store: { read: () => 'secret' }, refresh: () => 'new' });
    const readSpy = vi.spyOn(credential, 'getCredential');
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.example' },
      credential,
    });
    queueResponse({ status: 401, data: null });
    queueResponse({ status: 401, data: null });

    const crossOrigin = await http.get('https://other.example/data');
    const protocolRelative = await http.get('//other.example/data');
    expect(crossOrigin.config.headers.has('Authorization')).toBe(false);
    expect(protocolRelative.config.headers.has('Authorization')).toBe(false);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('supports per-request custom adapter with legacyInterceptorReqResOrdering disabled', async () => {
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const http = createHttpClient({
      axiosConfig: { transitional: { legacyInterceptorReqResOrdering: false } },
      credential,
    });
    let hits = 0;
    const customAdapter: AxiosAdapter = async (config) => {
      hits += 1;
      if (hits === 1) {
        throw new AxiosError('denied', 'ERR_BAD_REQUEST', config, null, {
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          data: null,
          config,
        });
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        data: config.headers.get('Authorization'),
        config,
      };
    };

    const response = await http.get('/custom', { adapter: customAdapter });
    expect(response.data).toBe('Bearer new');
    expect(hits).toBe(2);
  });

  it('works identically with a plain decorator wrapping Credential (no symbols)', async () => {
    const failure = new Error('refresh boom');
    const inner = createCredential({
      store: { read: () => ({ token: 'old', expiresAt: 1 }) },
      refresh: () => {
        throw failure;
      },
    });
    const decorated = wrapWithPlainDecorator(inner);
    const onError = vi.fn();
    const http = createHttpClient({ credential: decorated, onError });

    await expect(http.get('/orders')).rejects.toSatisfy(
      (err) =>
        isCredentialError(err, 'refresh-failed') &&
        err.cause instanceof Error &&
        err.cause.message === failure.message
    );
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { type: 'refresh' });

    // 等待期间退出登录，decorate 后的凭据在 HTTP / Axios / SSE 三处均拦截重放
    let release!: () => void;
    const activeInner = createCredential({
      store: { read: () => 'old' },
      refresh: () =>
        new Promise<string>((resolve) => {
          release = () => resolve('new');
        }),
    });
    const activeDecorated = wrapWithPlainDecorator(activeInner);
    const replayHttp = createHttpClient({ credential: activeDecorated });
    const attached = axios.create({ baseURL: 'https://api.example' });
    attachAxiosSession(attached, activeDecorated);
    const sse = createSseClient({ baseURL: 'https://api.example', credential: activeDecorated });

    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 401 });
    const httpPromise = replayHttp.get('/orders');
    const axiosPromise = attached.get('/orders');
    const sseClosed = new Promise<string>((resolve) => {
      sse('https://api.example/events', {
        fetch: async () => new Response(null, { status: 401 }),
        reconnect: false,
        onClose: resolve,
      });
    });

    await vi.waitFor(() => expect(release).toBeDefined());
    await activeDecorated.clear();
    release();

    await expect(httpPromise).rejects.toSatisfy((err) => isCredentialError(err, 'cleared'));
    await expect(axiosPromise).rejects.toSatisfy((err) => isCredentialError(err, 'cleared'));
    expect(await sseClosed).toBe('error');
  });

  it('supports production auth options on attachAxiosSession including raw JSON shouldRefreshByResponse', async () => {
    const refresh = vi.fn(() => 'fresh-token');
    const credential = createCredential({ store: { read: () => 'stale-token' }, refresh });
    const client = axios.create({ baseURL: 'https://api.example' });
    const detach = attachAxiosSession(client, credential, {
      accessTokenHeaderName: 'X-Session-Token',
      accessTokenPrefix: '',
      unauthorizedStatusCode: 419,
      skipRefreshUrls: ['/auth'],
      authReplayPolicy: { methods: ['post'] },
      shouldRefreshByResponse: (res) => (res.data as { expired?: boolean })?.expired === true,
    });

    // 1. skipRefreshUrls 跳过恢复
    queueAxiosError({ status: 419 });
    await expect(client.post('/auth/login', 'body')).rejects.toMatchObject({
      response: { status: 419 },
    });
    expect(refresh).not.toHaveBeenCalled();

    // 2. 自定义鉴权头 + 无前缀 + 原始 JSON 响应触发业务失效刷新 + POST 重放
    const sentTokens: unknown[] = [];
    queueCustomHandler(async (config) => {
      sentTokens.push(config.headers.get('X-Session-Token'));
      return { status: 200, data: JSON.stringify({ expired: true }) };
    });
    queueCustomHandler(async (config) => {
      sentTokens.push(config.headers.get('X-Session-Token'));
      return { status: 200, data: JSON.stringify({ expired: false, ok: true }) };
    });

    const response = await client.post('/orders/query', { id: 1 });
    expect(response.data).toEqual({ expired: false, ok: true });
    expect(sentTokens).toEqual(['stale-token', 'fresh-token']);
    expect(refresh).toHaveBeenCalledOnce();

    detach();
  });

  it('does not rerun transformResponse when shouldReplay throws an AxiosError with response', async () => {
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const transformCount = vi.fn();
    const http = createHttpClient({
      credential,
      shouldRefreshByResponse: (res) => (res.data as { code?: number })?.code === 40101,
      authReplayPolicy: {
        methods: ['get'],
        shouldReplay: () => {
          throw new AxiosError('vetoed', 'ERR_BAD_RESPONSE', undefined, null, {
            status: 403,
            statusText: 'Forbidden',
            headers: {},
            data: '{"blocked":true}',
            config: {} as AxiosResponse['config'],
          });
        },
      },
      axiosConfig: {
        transformResponse: [
          (raw: unknown) => {
            transformCount();
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
          },
        ],
      },
    });
    queueResponse({ status: 200, data: JSON.stringify({ code: 40101 }) });
    await expect(http.get('/orders')).rejects.toThrow('vetoed');
    expect(transformCount).toHaveBeenCalledTimes(1);
  });

  it('reads instance.defaults.baseURL dynamically in attachAxiosSession', async () => {
    const credential = createCredential({ store: { read: () => 'token' }, refresh: () => 'new' });
    const readSpy = vi.spyOn(credential, 'getCredential');
    const client = axios.create({ baseURL: 'https://api-a.example' });
    attachAxiosSession(client, credential);

    client.defaults.baseURL = 'https://api-b.example';
    queueCustomHandler(async (config) => ({ data: config.headers.get('Authorization') }));
    queueCustomHandler(async (config) => ({ data: config.headers.get('Authorization') }));

    const oldOrigin = await client.get('https://api-a.example/orders');
    const newOrigin = await client.get('https://api-b.example/orders');
    expect(oldOrigin.data).toBeNull();
    expect(newOrigin.data).toBe('Bearer token');
    expect(readSpy).toHaveBeenCalledOnce();
  });

  it('does not rerun transformResponse when shouldRetry or retryDelay throws an AxiosError with response', async () => {
    for (const throwIn of ['shouldRetry', 'retryDelay'] as const) {
      const transformCount = vi.fn();
      const policyError = () => {
        throw new AxiosError(`${throwIn} failed`, 'ERR_BAD_RESPONSE', undefined, null, {
          status: 502,
          statusText: 'Bad Gateway',
          headers: {},
          data: '{"reason":"boom"}',
          config: {} as AxiosResponse['config'],
        });
      };
      const http = createHttpClient({
        retryPolicy: {
          maxRetries: 1,
          shouldRetry: throwIn === 'shouldRetry' ? policyError : () => true,
          retryDelay: throwIn === 'retryDelay' ? policyError : () => 0,
        },
        axiosConfig: {
          transformResponse: [
            (raw: unknown) => {
              transformCount();
              return typeof raw === 'string' ? JSON.parse(raw) : raw;
            },
          ],
        },
      });
      queueAxiosError({ status: 503, data: '{"retry":true}' });
      await expect(http.get('/orders')).rejects.toThrow(`${throwIn} failed`);
      expect(transformCount).toHaveBeenCalledTimes(1);
    }
  });

  it('classifies recursive credential refresh as request error without calling isExpired', async () => {
    const onError = vi.fn();
    const isExpired = vi.fn(() => true);
    const credential = createCredential({
      store: { read: () => 'old' },
      isExpired,
      refresh: async () => {
        await credential.getCredential();
        return 'new';
      },
    });
    const http = createHttpClient({ credential, onError });
    queueAxiosError({ status: 401 });
    await expect(http.get('/orders')).rejects.toSatisfy((err) =>
      isCredentialError(err, 'recursive')
    );
    expect(isExpired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'recursive' }),
      {
        type: 'request',
      }
    );
  });

  it('replays 401 and retries 503 for shallow-copying adapters with paramsSerializer', async () => {
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const serialize = vi.fn((params: Record<string, string>) => `k=${params.k}`);
    let hits = 0;
    const http = createHttpClient({
      credential,
      retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
      axiosConfig: {
        adapter: async (config) => {
          hits += 1;
          const copied = { ...config };
          if (hits === 1) {
            throw new AxiosError('unavailable', 'ERR_BAD_RESPONSE', copied, null, {
              status: 503,
              statusText: 'Unavailable',
              headers: {},
              data: null,
              config: copied,
            });
          }
          if (hits === 2) {
            throw new AxiosError('denied', 'ERR_BAD_REQUEST', copied, null, {
              status: 401,
              statusText: 'Unauthorized',
              headers: {},
              data: null,
              config: copied,
            });
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            data: copied.headers.get('Authorization'),
            config: copied,
          };
        },
      },
    });

    const response = await http.get('/search', {
      params: { k: 'v' },
      paramsSerializer: { serialize },
    });
    expect(response.data).toBe('Bearer new');
    expect(hits).toBe(3);
  });

  it('retries 503 for Basic Auth requests without triggering session recovery', async () => {
    const refresh = vi.fn(() => 'new');
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const http = createHttpClient({
      credential,
      retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
    });
    queueAxiosError({ status: 503 });
    queueResponse({ status: 200, data: { ok: true } });

    const response = await http.get('/basic', { auth: { username: 'alice', password: 'secret' } });
    expect(response.data).toEqual({ ok: true });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('skips shouldRefreshByResponse when request is canceled before dispatch resolves', async () => {
    const controller = new AbortController();
    const shouldRefreshByResponse = vi.fn(() => true);
    const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
    const http = createHttpClient({ credential, shouldRefreshByResponse });

    queueCustomHandler(async () => {
      controller.abort();
      return { status: 200, data: JSON.stringify({ code: 40101 }) };
    });

    await expect(http.get('/orders', { signal: controller.signal })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });
    expect(shouldRefreshByResponse).not.toHaveBeenCalled();
  });

  it('enforces same-origin credential boundaries on http.sse and standalone createSseClient', async () => {
    const refresh = vi.fn(() => 'fresh');
    const credential = createCredential({ store: { read: () => 'secret' }, refresh });
    const http = createHttpClient({ axiosConfig: { baseURL: 'https://api.example' }, credential });

    const crossOriginFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    await new Promise((resolve) =>
      http.sse('https://other.example/events', {
        fetch: crossOriginFetch,
        reconnect: false,
        onClose: resolve,
      })
    );
    expect(crossOriginFetch).toHaveBeenCalledOnce();
    expect(new Headers(crossOriginFetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      null
    );
    expect(refresh).not.toHaveBeenCalled();

    const standalone = createSseClient({ baseURL: 'https://api.example', credential });
    const sameOriginFetch = vi.fn<typeof fetch>(
      async () => new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } })
    );
    await new Promise((resolve) =>
      standalone('https://api.example/events', {
        fetch: sameOriginFetch,
        reconnect: false,
        onClose: resolve,
      })
    );
    expect(new Headers(sameOriginFetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Bearer secret'
    );

    const standaloneCrossOriginFetch = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 401 })
    );
    await new Promise((resolve) =>
      standalone('https://other.example/events', {
        fetch: standaloneCrossOriginFetch,
        reconnect: false,
        onClose: resolve,
      })
    );
    expect(
      new Headers(standaloneCrossOriginFetch.mock.calls[0]?.[1]?.headers).get('authorization')
    ).toBe(null);

    const noBaseStandalone = createSseClient({ credential });
    const absFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    await new Promise((resolve) =>
      noBaseStandalone('https://api.example/events', {
        fetch: absFetch,
        reconnect: false,
        onClose: resolve,
      })
    );
    expect(new Headers(absFetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(null);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('removes abort listeners when retryDelay wait is aborted on a shared AbortSignal', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    let enteredWait!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      enteredWait = resolve;
    });
    const http = createHttpClient({
      retryPolicy: {
        maxRetries: 1,
        retryDelay: () => {
          enteredWait();
          return 60_000;
        },
      },
    });
    queueAxiosError({ status: 503 });

    const pending = http.get('/slow-retry', { signal: controller.signal });
    await waitStarted;
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
