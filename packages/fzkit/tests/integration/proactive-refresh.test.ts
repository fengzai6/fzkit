import axios from 'axios';
import { afterEach, expect, it, vi } from 'vitest';
import { createCredential } from '../../src/session';
import { createHttpClient } from '../../src/http-client';
import { getHeader, queueAxiosError, queueCustomHandler } from '../test-utils/http-test-server';

afterEach(() => vi.useRealTimers());

it('reports a failed renewal once as refresh without sending or retrying the upload', async () => {
  const onError = vi.fn();
  const send = vi.fn();
  const shouldRetry = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const credential = createCredential({
    store: { read: () => ({ token: 'old', expiresAt: Date.now() + 1_000 }) },
    refreshBufferMs: 60_000,
    refresh: async () => (await axios.post<{ token: string; expiresAt: number }>('/renew')).data,
  });
  const http = createHttpClient({
    credential,
    onError,
    axiosConfig: { adapter: send },
    retryPolicy: { maxRetries: 1, shouldRetry, retryDelay: () => 0 },
  });
  queueAxiosError({ status: 503 });
  await expect(http.post('/upload', 'body')).rejects.toMatchObject({
    name: 'CredentialError',
    code: 'refresh-failed',
    cause: { response: { status: 503 } },
  });
  expect(send).not.toHaveBeenCalled();
  expect(shouldRetry).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      name: 'CredentialError',
      code: 'refresh-failed',
      cause: expect.objectContaining({ response: expect.objectContaining({ status: 503 }) }),
    }),
    { type: 'refresh' }
  );
});

it('reports a shared renewal failure once per waiting request without changing the session error', async () => {
  const failure = new Error('offline');
  const refresh = vi.fn().mockRejectedValue(failure);
  const credential = createCredential({
    store: { read: () => ({ token: 'old', expiresAt: 1 }) },
    refresh,
  });
  const onError = vi.fn();
  const http = createHttpClient({ credential, onError });
  await Promise.all([
    expect(http.get('/orders')).rejects.toThrow('offline'),
    expect(http.post('/upload', 'body')).rejects.toThrow('offline'),
    expect(credential.getCredential()).rejects.toMatchObject({
      name: 'CredentialError',
      code: 'refresh-failed',
      cause: failure,
    }),
  ]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(onError.mock.calls.map(([, context]) => context.type)).toEqual(['refresh', 'refresh']);
  expect(onError.mock.calls[0][0]).not.toBe(onError.mock.calls[1][0]);
});

it('keeps initial storage failures separate from renewal failures even for the same error', async () => {
  const failure = new Error('offline');
  const read = vi
    .fn()
    .mockResolvedValueOnce({ token: 'old', expiresAt: 1 })
    .mockRejectedValue(failure);
  const refresh = vi.fn().mockRejectedValue(failure);
  const onError = vi.fn();
  for (const type of ['refresh', 'request']) {
    const credential = createCredential({ store: { read }, refresh });
    const http = createHttpClient({ credential, onError });
    await expect(http.get('/orders')).rejects.toThrow('offline');
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { type });
    onError.mockClear();
  }
  expect(refresh).toHaveBeenCalledOnce();
});

it('shares the projected result with HTTP and SSE after one complete write', async () => {
  const value = { accessToken: 'new', expiresAt: Date.now() + 120_000, account: 'a' };
  const write = vi.fn(async (_value: typeof value | null) => {});
  const refresh = vi.fn(async () => value);
  const credential = createCredential({
    store: { read: () => ({ ...value, accessToken: 'old', expiresAt: Date.now() + 1_000 }), write },
    resolve: (entry) => ({ token: entry.accessToken, expiresAt: entry.expiresAt }),
    refresh,
    refreshBufferMs: 60_000,
  });
  const http = createHttpClient({ credential });
  const sent: (string | null | undefined)[] = [];
  queueCustomHandler(async (config) => {
    sent.push(getHeader(config.headers, 'Authorization'));
    return { status: 200 };
  });
  const stream = new Promise<string>((resolve) => {
    http.sse('/events', {
      reconnect: false,
      fetch: async (_, init) => {
        sent.push(new Headers(init?.headers).get('Authorization'));
        return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
      },
      onClose: resolve,
    });
  });
  await Promise.all([http.get('/orders'), stream]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledExactlyOnceWith(value);
  expect(sent).toEqual(['Bearer new', 'Bearer new']);
});

it('waits for one renewal at the window boundary before sending a write', async () => {
  vi.useFakeTimers().setSystemTime(0);
  const refresh = vi.fn(async () => ({ token: 'new', expiresAt: 300_000 }));
  const credential = createCredential({
    store: { read: () => ({ token: 'old', expiresAt: 90_000 }) },
    refresh,
    refreshBufferMs: 60_000,
  });
  const http = createHttpClient({ credential });
  vi.setSystemTime(29_999);
  expect((await credential.getCredential()).token).toBe('old');
  vi.setSystemTime(30_000);
  queueCustomHandler(async (config) => ({ data: getHeader(config.headers, 'Authorization') }));
  const [response, shared] = await Promise.all([
    http.post('/upload', 'body'),
    credential.getCredential(),
  ]);
  expect(response.data).toBe('Bearer new');
  expect(shared.version).toBe(1);
  expect(refresh).toHaveBeenCalledOnce();
});

it('does not immediately refresh again when the new lifetime fits inside the window', async () => {
  vi.useFakeTimers().setSystemTime(0);
  const refresh = vi.fn(() => ({ token: 'short', expiresAt: Date.now() + 10_000 }));
  const credential = createCredential({
    store: { read: () => ({ token: 'old', expiresAt: 10_000 }) },
    refreshBufferMs: 60_000,
    refresh,
  });
  const current = await credential.getCredential();
  expect(current.token).toBe('short');
  expect(await credential.getCredential()).toBe(current);
  vi.setSystemTime(10_000);
  expect((await credential.getCredential()).version).toBe(2);
});

it('uses JWT expiry as a hint and does not clear on temporary renewal failure', async () => {
  vi.useFakeTimers().setSystemTime(500);
  const write = vi.fn();
  const cause = new Error('offline');
  const refresh = vi.fn().mockRejectedValueOnce(cause).mockResolvedValue('new');
  const credential = createCredential({
    store: { read: () => 'x.eyJleHAiOjF9.x', write },
    refreshBufferMs: 500,
    refresh,
  });
  await expect(credential.getCredential()).rejects.toMatchObject({
    name: 'CredentialError',
    code: 'refresh-failed',
    cause,
  });
  expect(write).not.toHaveBeenCalled();
  expect((await credential.getCredential()).token).toBe('new');
});

it.each(['opaque', { token: 'opaque', expiresAt: 'not a date' }, null])(
  'does not schedule renewal without a known expiry: %j',
  async (value) => {
    const refresh = vi.fn(() => 'new');
    const credential = createCredential({
      store: { read: () => value },
      refreshBufferMs: 60_000,
      refresh,
    });
    await credential.getCredential();
    expect(refresh).not.toHaveBeenCalled();
  }
);

it.each([undefined, 0, -1, Infinity, NaN])('uses actual expiry for buffer %s', async (buffer) => {
  vi.useFakeTimers().setSystemTime(0);
  const credential = createCredential({
    store: { read: () => ({ token: 'old', expiresAt: new Date(1) }) },
    refreshBufferMs: buffer,
    refresh: () => ({ token: 'new', expiresAt: new Date(10_000) }),
  });
  expect((await credential.getCredential()).token).toBe('old');
  vi.setSystemTime(1);
  expect((await credential.getCredential()).token).toBe('new');
});
