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
    expect(headers.get('accept')).toBe('application/json, text/plain, */*');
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
});
