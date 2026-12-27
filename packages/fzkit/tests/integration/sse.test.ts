import { createCredential } from '../../src/session';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import type { SseSubscription } from '../../src/http-client';
import { createSseClient } from '../../src/http-client/sse/create-sse-client';
import {
  createFetchSequence,
  createSseResponse,
  createSseResponseBytes,
} from '../test-utils/sse-test-utils';

describe('SSE subscription', () => {
  it('createHttpClient 暴露 sse 订阅方法', () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
    });

    expect(http.sse).toBeTypeOf('function');
  });

  it('相对 URL 解析与 axios combineURLs 一致（baseURL 无尾斜杠也不丢路径）', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test/v1' },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
    });

    http.sse('events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.test/v1/events');
  });

  it('SSE 合并 defaults、调用方与 provider headers，并注入主会话 token', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: {
        baseURL: 'https://api.test',
        headers: { common: { 'x-default': 'default' }, get: { 'x-method': 'get' } } as never,
      },
      credential: createCredential({
        store: { read: async () => 'session-token' },
        refresh: () => null,
      }),
      headersProvider: async () => ({ 'x-provider': 'provider', authorization: 'ignored' }),
    });

    http.sse('/events', {
      fetch,
      reconnect: false,
      headers: { 'x-option': 'option', Authorization: 'caller' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const headers = (fetch.mock.calls[0]?.[1] as RequestInit).headers as Headers;
    expect(headers.get('x-default')).toBe('default');
    expect(headers.get('x-method')).toBe('get');
    expect(headers.get('x-option')).toBe('option');
    expect(headers.get('x-provider')).toBe('provider');
    expect(headers.get('authorization')).toBe('caller');
    expect(headers.get('accept')).toBe('text/event-stream');
  });

  it('过滤 Axios 方法组，按优先级覆盖默认头并清除被禁用的头', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: {
        headers: { 'X-Root': 'root', 'x-remove': false, 'X-Header': null, Authorization: false },
      },
      credential: createCredential({ store: { read: () => 'token' }, refresh: () => null }),
    });
    Object.assign(http.defaults.headers.common, {
      'X-Remove': 'old',
      'X-Method': 'old',
      'x-header': 'common',
    });
    Object.assign(http.defaults.headers.get, { 'X-Root': 'get', 'X-Method': 'get' });

    await new Promise((resolve) =>
      http.sse('/events', { fetch, reconnect: false, onClose: resolve })
    );
    expect(Object.fromEntries(new Headers(fetch.mock.calls[0][1]?.headers))).toEqual({
      accept: 'text/event-stream',
      'x-root': 'root',
      'x-method': 'get',
    });
  });

  it('主会话 401 经 refresh 后使用新 token 立即重连', async () => {
    let token = 'old-token';
    const refreshAccessToken = vi.fn(async () => {
      token = 'new-token';
      return token;
    });
    const fetch = createFetchSequence([new Response(null, { status: 401 }), createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => token },
        refresh: refreshAccessToken,
      }),
    });

    http.sse('/events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(
      ((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).get('authorization')
    ).toBe('Bearer new-token');
  });

  it('refresh 返回 token 但 store 未同步时仍用 recovery.token 重连', async () => {
    // store 故意不更新，验证 SSE 与 HTTP 一样直接使用 recovery.token
    const refreshAccessToken = vi.fn(async () => 'recovered-token');
    const fetch = createFetchSequence([new Response(null, { status: 401 }), createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => 'stale-token' },
        refresh: refreshAccessToken,
      }),
    });

    http.sse('/events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(
      ((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).get('authorization')
    ).toBe('Bearer recovered-token');
  });

  it('prepareHeaders 抛错时关闭且不传输重连', async () => {
    const onClose = vi.fn();
    const onError = vi.fn();
    const fetch = vi.fn(async () => createSseResponse([]));
    const sse = createSseClient({
      fetch,
      baseURL: 'https://api.test/v1',
      prepareHeaders: async () => {
        throw new Error('store unavailable');
      },
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: vi.fn(),
    });

    sse('/events', { onClose, onError, reconnect: true });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: 'https://api.test/v1/events' })
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refresh 后再次 401 关闭且不再 refresh', async () => {
    let token = 'old-token';
    const refreshAccessToken = vi.fn(async () => {
      token = 'new-token';
      return token;
    });
    const onClose = vi.fn();
    const onError = vi.fn();
    const fetch = createFetchSequence([
      new Response(null, { status: 401 }),
      new Response(null, { status: 401 }),
    ]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => token },
        refresh: refreshAccessToken,
      }),
    });

    http.sse('/events', { fetch, reconnect: true, onClose, onError });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('成功建流后鉴权 flag 复位，同一订阅后续 401 可再次 refresh', async () => {
    let token = 'token-1';
    let refreshCount = 0;
    const refreshAccessToken = vi.fn(async () => {
      refreshCount += 1;
      token = `token-${refreshCount + 1}`;
      return token;
    });
    const onMessage = vi.fn();
    const fetch = createFetchSequence([
      new Response(null, { status: 401 }),
      createSseResponse(['data: hello\n\n']),
      new Response(null, { status: 401 }),
      createSseResponse(['data: world\n\n']),
    ]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => token },
        refresh: refreshAccessToken,
      }),
    });

    vi.useFakeTimers();
    try {
      const subscription = http.sse('/events', { fetch, onMessage, reconnect: true });
      await vi.waitFor(() =>
        expect(onMessage).toHaveBeenCalledWith({ event: 'message', data: 'hello' })
      );
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() =>
        expect(onMessage).toHaveBeenCalledWith({ event: 'message', data: 'world' })
      );
      expect(refreshAccessToken).toHaveBeenCalledTimes(2);
      subscription.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refresh 鉴权失败时 onExpired 一次、onError 一次、关闭且不传输重连', async () => {
    const refreshAccessToken = vi.fn(async () => {
      throw Object.assign(new Error('refresh 401'), { response: { status: 401 } });
    });
    const onExpired = vi.fn();
    const clientOnError = vi.fn();
    const subscriptionOnError = vi.fn();
    const onClose = vi.fn();
    const fetch = createFetchSequence([new Response(null, { status: 401 })]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => 'old-token' },
        refresh: refreshAccessToken,
        onExpired,
        isExpired: () => true,
      }),
      onError: clientOnError,
    });

    http.sse('/events', { fetch, onClose, onError: subscriptionOnError, reconnect: true });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(clientOnError).not.toHaveBeenCalled();
    expect(subscriptionOnError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cause: expect.objectContaining({ message: 'refresh 401' }) })
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    // 给 schedule 一点机会；若误 schedule，后续 tick 会多一次 fetch
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('自定义 unauthorizedStatusCode 触发会话恢复', async () => {
    let token = 'old-token';
    const refreshAccessToken = vi.fn(async () => {
      token = 'new-token';
      return token;
    });
    const fetch = createFetchSequence([new Response(null, { status: 498 }), createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => token },
        refresh: refreshAccessToken,
      }),
      unauthorizedStatusCode: 498,
    });

    http.sse('/events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('显式 auth 与 skipRefreshUrl 的 401 不 refresh、不触发 onExpired，各上报一次', async () => {
    const refreshAccessToken = vi.fn(async () => 'new-token');
    const onExpired = vi.fn();
    const response = new Response(null, { status: 401 });
    const onErrorExplicit = vi.fn();
    const onErrorSkip = vi.fn();
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => 'session-token' },
        refresh: refreshAccessToken,
        onExpired,
      }),
      skipRefreshUrls: ['/auth'],
    });

    http.sse('/events', {
      fetch: createFetchSequence([response]),
      headers: { Authorization: 'third-party' },
      onError: onErrorExplicit,
      reconnect: false,
    });
    http.sse('/auth/events', {
      fetch: createFetchSequence([response]),
      onError: onErrorSkip,
      reconnect: false,
    });
    await vi.waitFor(() => expect(onErrorExplicit).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(onErrorSkip).toHaveBeenCalledTimes(1));
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(onExpired).not.toHaveBeenCalled();
    expect(onErrorExplicit).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'SSE request failed with status 401', status: 401 })
    );
    expect(onErrorSkip).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'SSE request failed with status 401', status: 401 })
    );
  });

  it('解析默认 message event，并在 close 后只调用一次 onClose', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: hello\n\n'])]);
    const onMessage = vi.fn();
    const onClose = vi.fn();
    const sse = createSseClient({ fetch, baseURL: 'https://api.test' });

    const subscription = sse('/events', { onMessage, onClose, reconnect: false });

    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({ event: 'message', data: 'hello' });
    });
    subscription.close();
    subscription.close();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each(['baseURL', 'resolveUrl'])(
    '%s 在 EOF 和网络错误后重算，鉴权恢复复用被拒地址',
    async (source) => {
      const fetch = createFetchSequence([
        createSseResponse([]),
        new Error('offline'),
        new Response(null, { status: 401 }),
        createSseResponse([]),
      ]);
      let version = 0;
      const baseURL = () => 'https://api.test/v' + ++version;
      const sse = createSseClient({
        fetch,
        credential: createCredential({ store: { read: () => 'old' }, refresh: () => 'new' }),
        ...(source === 'baseURL' ? { baseURL } : { resolveUrl: (url: string) => baseURL() + url }),
      });
      await new Promise((resolve) =>
        sse('/events', { retryDelay: () => 0, maxRetries: 2, onClose: resolve })
      );
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        'https://api.test/v1/events',
        'https://api.test/v2/events',
        'https://api.test/v3/events',
        'https://api.test/v3/events',
      ]);
      expect(version).toBe(3);
    }
  );

  it('EOF 会按受控调度器重连并携带 Last-Event-ID', async () => {
    const fetch = createFetchSequence([
      createSseResponse(['id: cursor-1\ndata: first\n\n']),
      createSseResponse(['data: second\n\n']),
    ]);
    const scheduled: Array<() => void> = [];
    const onMessage = vi.fn();
    const sse = createSseClient({
      fetch,
      baseURL: 'https://api.test',
      setTimeout: (callback) => {
        scheduled.push(callback);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', { onMessage });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    scheduled.shift()!();
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ headers: expect.any(Headers) });
    expect((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).toHaveProperty('get');
    expect(
      ((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).get('last-event-id')
    ).toBe('cursor-1');
    subscription.close();
  });

  it('非 SSE 响应和 reconnect: false 都终态关闭', async () => {
    const onClose = vi.fn();
    const onError = vi.fn();
    const invalidSse = createSseClient({
      fetch: createFetchSequence([new Response('not a stream', { status: 200 })]),
    });
    invalidSse('/events', { onClose, onError });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);

    const eof = createSseClient({ fetch: createFetchSequence([createSseResponse([])]) });
    eof('/events', { reconnect: false, onClose });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('reconnect-disabled'));
  });

  it('POST 只透传受控 Fetch 字段，并在首次请求前拒绝不可重放 body', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const sse = createSseClient({ fetch });
    sse('/events', {
      method: 'POST',
      body: 'payload',
      credentials: 'include',
      cache: 'no-store',
      reconnect: false,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: 'payload',
      credentials: 'include',
      cache: 'no-store',
    });
    expect(() => sse('/events', { body: new ReadableStream() })).toThrow('replayable');
  });

  it('订阅级 signal 取消时不报告错误并只关闭一次', async () => {
    const controller = new AbortController();
    const onClose = vi.fn();
    const onError = vi.fn();
    const sse = createSseClient({
      fetch: () => new Promise<Response>(() => {}),
    });

    sse('/events', { signal: controller.signal, onClose, onError });
    controller.abort();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('signal'));
    expect(onError).not.toHaveBeenCalled();
  });

  it('流在读取中断开（body 以 AbortError 失败）会按 error 重连而不是静默挂死', async () => {
    const fetch = createFetchSequence([
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException('The operation was aborted', 'AbortError'));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      ),
      createSseResponse([]),
    ]);
    const scheduled: Array<() => void> = [];
    const onRetry = vi.fn();
    const sse = createSseClient({
      fetch,
      setTimeout: (callback) => {
        scheduled.push(callback);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', { onRetry });
    await vi.waitFor(() =>
      expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ reason: 'error' }))
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    scheduled.shift()!();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    subscription.close();
  });

  it('eof 重连尊重服务端 retry: 提示', async () => {
    const fetch = createFetchSequence([
      createSseResponse(['retry: 5000\n\n']),
      createSseResponse([]),
    ]);
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const sse = createSseClient({
      fetch,
      baseURL: 'https://api.test',
      setTimeout: (callback, delay) => {
        scheduled.push({ callback, delay });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', {});
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(scheduled[0]?.delay).toBe(5000);
    subscription.close();
  });

  it('网络错误重连只用指数退避，不受服务端 retry: 提示抬升', async () => {
    const fetch = createFetchSequence([
      createSseResponse(['retry: 60000\n\n']),
      new Error('network down'),
    ]);
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const sse = createSseClient({
      fetch,
      baseURL: 'https://api.test',
      setTimeout: (callback, delay) => {
        scheduled.push({ callback, delay });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', {});
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(scheduled[0]?.delay).toBe(60000);
    scheduled[0]?.callback();
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    expect(scheduled[1]?.delay).toBe(2000);
    subscription.close();
  });

  it('retry: 提示不跨连接残留，新连接未发送提示时退回指数退避', async () => {
    const fetch = createFetchSequence([
      createSseResponse(['retry: 60000\n\n']),
      createSseResponse([]),
    ]);
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const sse = createSseClient({
      fetch,
      baseURL: 'https://api.test',
      setTimeout: (callback, delay) => {
        scheduled.push({ callback, delay });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', {});
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(scheduled[0]?.delay).toBe(60000);
    scheduled[0]?.callback();
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    expect(scheduled[1]?.delay).toBe(2000);
    subscription.close();
  });

  it('空闲超时重连使用服务端 retry: 提示', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('retry: 7000\n\n'));
              init?.signal?.addEventListener(
                'abort',
                () => controller.error(new DOMException('The operation was aborted', 'AbortError')),
                { once: true }
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
    );
    const onRetry = vi.fn();
    const subscription = createSseClient({ fetch })('/events', { idleTimeoutMs: 20, onRetry });

    await vi.waitFor(() =>
      expect(onRetry).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'idle', delayMs: 7000 })
      )
    );
    subscription.close();
  });

  it('空闲超时触发 idle 重连', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener(
                'abort',
                () => controller.error(new DOMException('The operation was aborted', 'AbortError')),
                { once: true }
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
    );
    const onRetry = vi.fn();
    const subscription = createSseClient({ fetch })('/events', { idleTimeoutMs: 20, onRetry });

    await vi.waitFor(() =>
      expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ reason: 'idle' }))
    );
    subscription.close();
  });

  it('播种 lastEventId 作为首请求游标，并随事件更新 getter', async () => {
    const fetch = createFetchSequence([createSseResponse(['id: cursor-2\ndata: x\n\n'])]);
    const sse = createSseClient({ fetch, baseURL: 'https://api.test' });

    const subscription = sse('/events', { lastEventId: 'seed-0', reconnect: false });

    await vi.waitFor(() => expect(subscription.lastEventId).toBe('cursor-2'));
    expect(
      ((fetch.mock.calls[0]?.[1] as RequestInit).headers as Headers).get('last-event-id')
    ).toBe('seed-0');
  });

  it('可重试 5xx 走 onRetry 而非 onError', async () => {
    const onError = vi.fn();
    const onRetry = vi.fn();
    const fetch = createFetchSequence([new Response(null, { status: 500 })]);
    const sse = createSseClient({ fetch });

    const subscription = sse('/events', { onError, onRetry, reconnect: true });
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ reason: 'error', attempt: 1 }));
    expect(onError).not.toHaveBeenCalled();
    subscription.close();
  });

  it('maxRetries 耗尽后补发终态 onError', async () => {
    const onError = vi.fn();
    const onClose = vi.fn();
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const sse = createSseClient({
      fetch,
      setTimeout: (callback) => {
        callback();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    sse('/events', { onError, onClose, reconnect: true, maxRetries: 1 });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('max-retries'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'SSE request failed with status 500' })
    );
  });

  it('onOpen 同步 throw 视为建连失败：上报 onError 并终态关闭', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: x\n\n'])]);
    const onError = vi.fn();
    const onClose = vi.fn();
    const onMessage = vi.fn();
    const sse = createSseClient({ fetch });

    sse('/events', {
      reconnect: false,
      onOpen: () => {
        throw new Error('setup boom');
      },
      onError,
      onClose,
      onMessage,
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'setup boom' }));
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('onOpen 异步 rejection 同样视为建连失败', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: x\n\n'])]);
    const onError = vi.fn();
    const onClose = vi.fn();
    const onMessage = vi.fn();
    const sse = createSseClient({ fetch });

    sse('/events', {
      reconnect: false,
      onOpen: async () => {
        throw new Error('async setup boom');
      },
      onError,
      onClose,
      onMessage,
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'async setup boom' }));
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('onMessage 同步 throw 经 onError 上报但不中断流', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: one\n\n', 'data: two\n\n'])]);
    const onError = vi.fn();
    const onClose = vi.fn();
    let calls = 0;
    const onMessage = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error('handler boom');
    });
    const sse = createSseClient({ fetch });

    sse('/events', { reconnect: false, onMessage, onError, onClose });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(2));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'handler boom' }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('reconnect-disabled'));
  });

  it('onMessage 异步 rejection 经 onError 上报但不中断流', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: one\n\n', 'data: two\n\n'])]);
    const onError = vi.fn();
    const onClose = vi.fn();
    let calls = 0;
    const onMessage = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('async handler boom'));
    });
    const sse = createSseClient({ fetch });

    sse('/events', { reconnect: false, onMessage, onError, onClose });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'async handler boom' })
    );
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('reconnect-disabled'));
  });

  it('未配置凭据时 401 只上报一次终态错误（订阅级 onError）', async () => {
    const clientOnError = vi.fn();
    const subscriptionOnError = vi.fn();
    const onClose = vi.fn();
    const fetch = createFetchSequence([new Response(null, { status: 401 })]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      onError: clientOnError,
    });

    http.sse('/events', { fetch, onError: subscriptionOnError, onClose, reconnect: false });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(clientOnError).not.toHaveBeenCalled();
    expect(subscriptionOnError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'SSE request failed with status 401', status: 401 })
    );
  });

  it('http.sse 的 params 按 axios 语义序列化进最终 URL', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test/v1' },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
    });

    http.sse('/events', { fetch, reconnect: false, params: { a: 1, b: 'two' } });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.test/v1/events?a=1&b=two');
  });

  it('SseError 携带最终请求 URL 便于排障', async () => {
    const onError = vi.fn();
    const sse = createSseClient({
      fetch: vi.fn(async () => new Response(null, { status: 500 })),
      baseURL: 'https://api.test',
    });

    sse('/events', { onError, reconnect: true, maxRetries: 0 });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'SSE request failed with status 500',
        status: 500,
        url: 'https://api.test/events',
      })
    );
  });

  it('retryDelay 可定制重连延迟，非有限/非正数归一为 0', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const onRetry = vi.fn();
    const sse = createSseClient({
      fetch,
      setTimeout: (callback, delay) => {
        scheduled.push({ callback, delay });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', {
      onRetry,
      retryDelay: ({ attempt }) => (attempt === 1 ? 50 : -5),
      maxRetries: 2,
    });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(scheduled[0]?.delay).toBe(50);
    scheduled[0]?.callback();
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    expect(scheduled[1]?.delay).toBe(0);
    subscription.close();
  });

  it('retryDelay 抛错视为订阅终态失败：onError + 关闭，不再重连', async () => {
    const onError = vi.fn();
    const onClose = vi.fn();
    const onRetry = vi.fn();
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const sse = createSseClient({
      fetch,
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: vi.fn(),
    });

    sse('/events', {
      onError,
      onClose,
      onRetry,
      retryDelay: () => {
        throw new Error('bad delay policy');
      },
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'bad delay policy' }));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('connectTimeoutMs 在建连挂起时按可恢复错误重连', async () => {
    // 模拟真实 fetch：signal abort 时 reject
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          );
        })
    );
    const onRetry = vi.fn();
    const onClose = vi.fn();
    const subscription = createSseClient({ fetch })('/events', {
      connectTimeoutMs: 20,
      onRetry,
      onClose,
    });

    await vi.waitFor(() =>
      expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ reason: 'error' }))
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    subscription.close();
  });

  it('connectTimeoutMs 在正常建连时不触发', async () => {
    const fetch = createFetchSequence([createSseResponse(['data: ok\n\n'])]);
    const onRetry = vi.fn();
    const onMessage = vi.fn();
    const sse = createSseClient({ fetch });

    sse('/events', { connectTimeoutMs: 50, onRetry, onMessage, reconnect: false });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('onRetry 内调用 close() 可以中止重连，订阅不会复活', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const onClose = vi.fn();
    let subscription: SseSubscription | undefined;
    const sse = createSseClient({ fetch });

    subscription = sse('/events', {
      onRetry: () => subscription?.close(),
      onClose,
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('manual'));
    expect(fetch).toHaveBeenCalledTimes(1);
    // 若 close 被覆盖回 retrying，这里会多出 fetch 调用
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('subscription.state 反映生命周期状态', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(new ReadableStream({ start() {} }), {
          headers: { 'content-type': 'text/event-stream' },
        })
    );
    const sse = createSseClient({ fetch });

    const subscription = sse('/events', { reconnect: false });
    expect(subscription.state).toBe('connecting');
    await vi.waitFor(() => expect(subscription.state).toBe('open'));
    subscription.close();
    expect(subscription.state).toBe('closed');
  });

  it('json 快捷选项：自动序列化 body 并默认补 application/json', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const sse = createSseClient({ fetch });

    sse('/events', { json: { a: 1, b: 'two' }, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const init = fetch.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBe('{"a":1,"b":"two"}');
    expect((init.headers as Headers).get('content-type')).toBe('application/json');
  });

  it('json 快捷选项：调用方 content-type 优先，显式 body 优先于 json', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const sse = createSseClient({ fetch });

    sse('/a', {
      json: { x: 1 },
      headers: { 'content-type': 'application/json; charset=utf-8' },
      reconnect: false,
      fetch: undefined,
    });
    sse('/b', { body: 'raw payload', json: { ignored: true }, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    const firstInit = fetch.mock.calls[0]?.[1] as RequestInit;
    expect(firstInit.body).toBe('{"x":1}');
    expect((firstInit.headers as Headers).get('content-type')).toBe(
      'application/json; charset=utf-8'
    );

    const secondInit = fetch.mock.calls[1]?.[1] as RequestInit;
    expect(secondInit.body).toBe('raw payload');
    expect((secondInit.headers as Headers).get('content-type')).toBeNull();
  });

  it('http.sse: axios defaults 的 undefined Content-Type 不被强转发送，json 默认 content-type 生效', async () => {
    const fetch = createFetchSequence([createSseResponse([]), createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
    });

    http.sse('/events', { fetch, reconnect: false });
    http.sse('/events', { method: 'POST', json: { a: 1 }, fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    for (const call of fetch.mock.calls) {
      const headers = (call?.[1] as RequestInit).headers as Headers;
      for (const [, value] of headers) {
        expect(value).not.toBe('undefined');
      }
    }
    const getHeaders = (fetch.mock.calls[0]?.[1] as RequestInit).headers as Headers;
    const postHeaders = (fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers;
    expect(getHeaders.get('content-type')).toBeNull();
    expect(postHeaders.get('content-type')).toBe('application/json');
  });

  it('POST body 在重连时被完整重放', async () => {
    const fetch = createFetchSequence([createSseResponse([]), createSseResponse([])]);
    const scheduled: Array<() => void> = [];
    const sse = createSseClient({
      fetch,
      setTimeout: (callback) => {
        scheduled.push(callback);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', { method: 'POST', body: 'payload' });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    scheduled[0]?.();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect((fetch.mock.calls[0]?.[1] as RequestInit).body).toBe('payload');
    expect((fetch.mock.calls[1]?.[1] as RequestInit).body).toBe('payload');
    subscription.close();
  });

  it('json 请求体在重连时保持序列化结果与 content-type', async () => {
    const fetch = createFetchSequence([createSseResponse([]), createSseResponse([])]);
    const scheduled: Array<() => void> = [];
    const sse = createSseClient({
      fetch,
      setTimeout: (callback) => {
        scheduled.push(callback);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', { json: { q: 'hi' } });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    scheduled[0]?.();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    for (const call of fetch.mock.calls) {
      const init = call?.[1] as RequestInit;
      expect(init.body).toBe('{"q":"hi"}');
      expect((init.headers as Headers).get('content-type')).toBe('application/json');
    }
    subscription.close();
  });

  it('retrying 阶段 signal 取消：清理重连计时器并只关闭一次', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const clearTimeoutSpy = vi.fn();
    const onClose = vi.fn();
    const onError = vi.fn();
    const sse = createSseClient({
      fetch,
      setTimeout: () => 42 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: clearTimeoutSpy,
    });

    sse('/events', { signal: controller.signal, onClose, onError });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('signal'));
    expect(clearTimeoutSpy).toHaveBeenCalledWith(42 as unknown as ReturnType<typeof setTimeout>);
    expect(onError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('续期网络失败关闭订阅，不进入传输重连', async () => {
    const refreshAccessToken = vi.fn(async () => {
      throw new Error('refresh network error');
    });
    const onRetry = vi.fn();
    const fetch = createFetchSequence([new Response(null, { status: 401 })]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      credential: createCredential({
        store: { read: async () => 'old-token' },
        refresh: refreshAccessToken,
      }),
    });

    const onClose = vi.fn();
    http.sse('/events', { fetch, onRetry, onClose });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onRetry).not.toHaveBeenCalled();
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('retryDelay 收到 1-based attempt 与当前连接的服务端 retry 提示', async () => {
    const fetch = createFetchSequence([createSseResponse(['retry: 5000\n\n'])]);
    const seen: Array<{ attempt: number; reason: string; serverRetryMs?: number }> = [];
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const sse = createSseClient({
      fetch,
      setTimeout: (callback, delay) => {
        scheduled.push({ callback, delay });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn(),
    });

    const subscription = sse('/events', {
      retryDelay: (info) => {
        seen.push(info);
        return 50;
      },
    });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(seen[0]).toEqual({ attempt: 1, reason: 'eof', serverRetryMs: 5000 });
    expect(scheduled[0]?.delay).toBe(50);
    subscription.close();
  });

  it('withCredentials 映射为 fetch credentials: include', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test', withCredentials: true },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
    });

    http.sse('/events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect((fetch.mock.calls[0]?.[1] as RequestInit).credentials).toBe('include');
  });

  it('多字节字符跨 chunk 拆分时 tail flush 不丢字符', async () => {
    // '中文' 的 UTF-8 字节在第一个汉字中间拆开
    const full = new TextEncoder().encode('data: 中文\n\n');
    const splitAt = new TextEncoder().encode('data: ').length + 1;
    const chunks = [full.slice(0, splitAt), full.slice(splitAt)];
    const fetch = vi.fn(async () => createSseResponseBytes(chunks));
    const onMessage = vi.fn();
    const sse = createSseClient({ fetch });

    sse('/events', { reconnect: false, onMessage });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    expect(onMessage).toHaveBeenCalledWith({ event: 'message', data: '中文' });
  });

  it('受控 Fetch 字段透传（cache/redirect/mode/referrer/referrerPolicy/keepalive）', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const sse = createSseClient({ fetch });

    sse('/events', {
      reconnect: false,
      cache: 'no-store',
      redirect: 'manual',
      mode: 'cors',
      referrer: 'https://ref.test',
      referrerPolicy: 'no-referrer',
      keepalive: true,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      cache: 'no-store',
      redirect: 'manual',
      mode: 'cors',
      referrer: 'https://ref.test',
      referrerPolicy: 'no-referrer',
      keepalive: true,
    });
  });

  it('URL 解析失败（resolveUrl 抛错）终态关闭而非无限重连', async () => {
    const onError = vi.fn();
    const onClose = vi.fn();
    const onRetry = vi.fn();
    const fetch = vi.fn(async () => createSseResponse([]));
    const sse = createSseClient({
      fetch,
      resolveUrl: () => {
        throw new Error('invalid url');
      },
    });

    sse('/events', { onError, onClose, onRetry });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'invalid url' }));
    expect(onRetry).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sequentialMessages 串行处理消息并形成背压', async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const onMessage = vi.fn(async ({ data }: { data: string }) => {
      order.push(`start:${data}`);
      if (data === 'one') await firstGate;
      order.push(`end:${data}`);
    });
    const fetch = createFetchSequence([createSseResponse(['data: one\n\ndata: two\n\n'])]);
    const sse = createSseClient({ fetch });

    sse('/events', { reconnect: false, sequentialMessages: true, onMessage });
    await vi.waitFor(() => expect(order).toContain('start:one'));
    // 背压：第一条未完成前第二条不得开始
    expect(order).not.toContain('start:two');
    releaseFirst?.();
    await vi.waitFor(() => expect(order).toEqual(['start:one', 'end:one', 'start:two', 'end:two']));
  });

  it('sequentialMessages 处理器错误只上报不中断，后续消息继续处理', async () => {
    const processed: string[] = [];
    const onMessage = vi.fn(async ({ data }: { data: string }) => {
      if (data === 'one') throw new Error('sequential boom');
      processed.push(data);
    });
    const onError = vi.fn();
    const onClose = vi.fn();
    const fetch = createFetchSequence([createSseResponse(['data: one\n\ndata: two\n\n'])]);
    const sse = createSseClient({ fetch });

    sse('/events', { reconnect: false, sequentialMessages: true, onMessage, onError, onClose });
    await vi.waitFor(() => expect(processed).toEqual(['two']));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'sequential boom' }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('reconnect-disabled'));
  });

  it('sequentialMessages 下游标按已处理确认：处理中游标不提前推进', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onMessage = vi.fn(async () => {
      await gate;
    });
    const fetch = createFetchSequence([createSseResponse(['id: 1\ndata: one\n\n'])]);
    const sse = createSseClient({ fetch });

    const subscription = sse('/events', { reconnect: false, sequentialMessages: true, onMessage });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    // 处理器仍在等待：事件 id 尚未确认，断流时可按旧游标重放
    expect(subscription.lastEventId).toBeUndefined();
    release?.();
    await vi.waitFor(() => expect(subscription.lastEventId).toBe('1'));
  });
});
