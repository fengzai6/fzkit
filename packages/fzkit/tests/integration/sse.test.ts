import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src';
import { createSseClient } from '../../src/http-client/sse/create-sse-client';
import { createFetchSequence, createSseResponse } from '../test-utils/sse-test-utils';

describe('SSE subscription', () => {
  it('createHttpClient 暴露 sse 订阅方法', () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      getAccessToken: async () => 'token',
    });

    expect(http.sse).toBeTypeOf('function');
  });

  it('SSE 合并 defaults、调用方与 provider headers，并注入主会话 token', async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: {
        baseURL: 'https://api.test',
        headers: { common: { 'x-default': 'default' }, get: { 'x-method': 'get' } } as never,
      },
      getAccessToken: async () => 'session-token',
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

  it('主会话 401 经 refresh 后使用新 token 立即重连', async () => {
    let token = 'old-token';
    const refreshAccessToken = vi.fn(async () => {
      token = 'new-token';
      return token;
    });
    const fetch = createFetchSequence([new Response(null, { status: 401 }), createSseResponse([])]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      getAccessToken: async () => token,
      refreshAccessToken,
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
      getAccessToken: async () => 'stale-token',
      refreshAccessToken,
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
      prepareHeaders: async () => {
        throw new Error('store unavailable');
      },
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: vi.fn(),
    });

    sse('/events', { onClose, onError, reconnect: true });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onError).toHaveBeenCalledTimes(1);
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
      getAccessToken: async () => token,
      refreshAccessToken,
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
      getAccessToken: async () => token,
      refreshAccessToken,
      refreshCooldownMs: 0,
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

  it('refresh 鉴权失败时 onAuthFailure 一次、关闭且不传输重连', async () => {
    const refreshAccessToken = vi.fn(async () => {
      throw Object.assign(new Error('refresh 401'), { response: { status: 401 } });
    });
    const onAuthFailure = vi.fn();
    const onClose = vi.fn();
    const fetch = createFetchSequence([new Response(null, { status: 401 })]);
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      getAccessToken: async () => 'old-token',
      refreshAccessToken,
      onAuthFailure,
      isRefreshFailure: () => true,
    });

    http.sse('/events', { fetch, onClose, reconnect: true });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith('error'));
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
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
      getAccessToken: async () => token,
      refreshAccessToken,
      unauthorizedStatusCode: 498,
    });

    http.sse('/events', { fetch, reconnect: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('显式 auth 与 skipRefreshUrl 的 401 不 refresh 也不触发 onAuthFailure', async () => {
    const refreshAccessToken = vi.fn(async () => 'new-token');
    const onAuthFailure = vi.fn();
    const response = new Response(null, { status: 401 });
    const http = createHttpClient({
      axiosConfig: { baseURL: 'https://api.test' },
      getAccessToken: async () => 'session-token',
      refreshAccessToken,
      onAuthFailure,
      skipRefreshUrls: ['/auth'],
    });

    http.sse('/events', {
      fetch: createFetchSequence([response]),
      headers: { Authorization: 'third-party' },
    });
    http.sse('/auth/events', { fetch: createFetchSequence([response]) });
    await vi.waitFor(() => expect(refreshAccessToken).not.toHaveBeenCalled());
    expect(onAuthFailure).not.toHaveBeenCalled();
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

  it('尊重服务端 retry: 字段作为重连下限', async () => {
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
});
