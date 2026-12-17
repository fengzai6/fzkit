import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { attachAxiosSession } from '../../src/axios';
import { createHttpClient, type AuthReplayPolicy } from '../../src/http-client';
import { createCredential } from '../../src/session';
import { queueAxiosError, queueCustomHandler, queueResponse } from '../test-utils/http-test-server';

describe.each(['factory', 'attached'])('auth replay: %s', (entry) => {
  function setup(authReplayPolicy?: AuthReplayPolicy, refresh = vi.fn(() => 'new')) {
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const onError = vi.fn();
    let client: AxiosInstance;
    if (entry === 'factory') {
      client = createHttpClient({ credential, authReplayPolicy, onError });
    } else {
      client = axios.create();
      attachAxiosSession(client, credential, { authReplayPolicy });
    }
    return { client, credential, refresh, onError };
  }

  it.each(['post', 'put', 'patch', 'delete'])(
    'replays %s once with the new identity',
    async (method) => {
      const shouldReplay = vi.fn(() => true);
      const { client, refresh } = setup({ methods: 'all', shouldReplay });
      const sent: unknown[] = [];
      for (const status of [401, 200]) {
        queueCustomHandler(async (config) => {
          sent.push([config.method, config.headers.get('Authorization'), config.data]);
          if (status === 401) throw { status };
          return { status, data: 'ok' };
        });
      }
      const result = await client.request({ method, url: '/orders', data: { id: 1 } });
      expect(result.data).toBe('ok');
      expect(sent).toEqual([
        [method, 'Bearer old', '{"id":1}'],
        [method, 'Bearer new', '{"id":1}'],
      ]);
      expect(shouldReplay).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledOnce();
    }
  );

  it('uses the method list instead of the defaults and filters eligible paths', async () => {
    const shouldReplay = vi.fn(({ url }: AxiosRequestConfig) => url === '/search');
    const { client, refresh } = setup({ methods: ['PoSt'], shouldReplay });
    queueAxiosError({ status: 401 });
    await expect(client.get('/search')).rejects.toMatchObject({ response: { status: 401 } });
    queueAxiosError({ status: 401, data: 'declined' });
    await expect(client.post('/pay', 'x')).rejects.toMatchObject({
      response: { data: 'declined' },
    });
    expect(refresh).not.toHaveBeenCalled();
    queueResponse({ status: 401, data: 'expired' });
    queueResponse({ status: 200, data: 'ok' });
    const result = await client.post('/search', 'x', { validateStatus: () => true });
    expect(result.status).toBe(200);
    expect(shouldReplay.mock.calls.map(([config]) => config.url)).toEqual(['/pay', '/search']);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('ignores request-level policy and does not widen the default via callback', async () => {
    const shouldReplay = vi.fn(() => true);
    const { client, refresh } = setup({ shouldReplay });
    for (const method of ['post', 'get']) {
      queueAxiosError({ status: 401 });
      const config = { method, url: '/orders', data: 'body', authReplayPolicy: { methods: 'all' } };
      await expect(client.request(config)).rejects.toMatchObject({ response: { status: 401 } });
    }
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('allows an empty list to disable recovery for reads', async () => {
    const { client, refresh } = setup({ methods: [] });
    queueResponse({ status: 401, data: 'original' });
    expect((await client.get('/read')).data).toBe('original');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not consult the policy for a canceled 401 response', async () => {
    const controller = new AbortController();
    const shouldReplay = vi.fn(() => true);
    const { client, refresh } = setup({ methods: 'all', shouldReplay });
    queueCustomHandler(async () => {
      controller.abort();
      return { status: 401 };
    });
    await expect(
      client.post('/write', 'body', { signal: controller.signal })
    ).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not resend a body replaced by a stream during dispatch', async () => {
    const shouldReplay = vi.fn(() => true);
    const { client, refresh } = setup({ methods: 'all', shouldReplay });
    queueCustomHandler(async (config) => {
      config.data = new ReadableStream();
      throw { status: 401 };
    });
    await expect(client.post('/upload', 'body')).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(['get', 'post'])('does not replay %s if the adapter clears the body', async (method) => {
    const { client, refresh } = setup(method === 'post' ? { methods: 'all' } : undefined);
    queueCustomHandler(async (config) => {
      config.data = undefined;
      throw { status: 401 };
    });
    const data = method === 'post' ? new ReadableStream() : 'payload';
    await expect(
      client.request({ method, url: '/upload', data, transformRequest: [] })
    ).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('respects an explicit identity set by transformRequest', async () => {
    const shouldReplay = vi.fn(() => true);
    const { client, refresh } = setup({ methods: 'all', shouldReplay });
    const identities: unknown[] = [];
    for (const status of [401, 200]) {
      queueCustomHandler(async (config) => {
        identities.push(config.headers.get('Authorization'));
        return { status };
      });
    }
    const response = await client.post('/external', 'body', {
      transformRequest(data, headers) {
        headers.set('Authorization', 'Bearer external');
        return data;
      },
    });
    expect(identities).toEqual(['Bearer external']);
    expect(response.status).toBe(401);
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not rerun business interceptors on a write replay', async () => {
    const { client } = setup({ methods: 'all' });
    const bodies: unknown[] = [];
    client.interceptors.request.use((config) => {
      config.data = `encrypted:${config.data}`;
      return config;
    });
    const onResponse = vi.fn((response) => response);
    client.interceptors.response.use(onResponse);
    for (const status of [401, 200]) {
      queueCustomHandler(async (config) => {
        bodies.push(config.data);
        if (status === 401) throw { status };
        return { status, data: 'ok' };
      });
    }
    const result = await client.post('/orders', 'payload');
    expect(result.data).toBe('ok');
    expect(bodies).toEqual(['encrypted:payload', 'encrypted:payload']);
    expect(onResponse).toHaveBeenCalledOnce();
  });

  it('preserves accepted responses on veto and ignores success and explicit auth', async () => {
    const shouldReplay = vi.fn(() => false);
    const { client, refresh } = setup({ methods: 'all', shouldReplay });
    queueResponse({ status: 200, data: 'ok' });
    await client.post('/ok', 'data');
    queueResponse({ status: 401, data: 'explicit' });
    await client.post('/private', 'data', { headers: { Authorization: '' } });
    queueResponse({ status: 401, data: 'basic' });
    await client.post('/basic', 'data', { auth: { username: 'user', password: 'pass' } });
    expect(shouldReplay).not.toHaveBeenCalled();
    queueResponse({ status: 401, data: 'original' });
    expect((await client.post('/pay', 'data')).data).toBe('original');
    expect(shouldReplay).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([true, false])('propagates policy exceptions once (resolved: %s)', async (resolved) => {
    const failure = new Error('policy');
    const { client, refresh, onError } = setup({
      methods: 'all',
      shouldReplay() {
        throw failure;
      },
    });
    if (resolved) queueResponse({ status: 401, data: null });
    else queueAxiosError({ status: 401 });
    await expect(client.post('/orders', 'payload')).rejects.toBe(failure);
    expect(refresh).not.toHaveBeenCalled();
    if (entry === 'factory')
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure, { type: 'request' });
  });

  it('does not transform the payload twice or recover a second rejection', async () => {
    const { client, refresh } = setup({ methods: 'all' });
    const transformRequest = vi.fn((data: string) => `signed:${data}`);
    const sent: unknown[] = [];
    for (const message of ['first', 'second']) {
      queueCustomHandler(async (config) => {
        sent.push(config.data);
        throw { status: 401, data: message };
      });
    }
    await expect(client.post('/write', 'data', { transformRequest })).rejects.toMatchObject({
      response: { data: 'second' },
    });
    expect(transformRequest).toHaveBeenCalledOnce();
    expect(sent).toEqual(['signed:data', 'signed:data']);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('skips streams and unknown bodies without consulting the policy', async () => {
    const shouldReplay = vi.fn(() => true);
    const { client, refresh } = setup({ methods: 'all', shouldReplay });
    for (const data of [new ReadableStream(), { pipe() {} }, { opaque: true }]) {
      queueAxiosError({ status: 401 });
      await expect(client.post('/upload', data, { transformRequest: [] })).rejects.toMatchObject({
        response: { status: 401 },
      });
    }
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('can resend reusable binary and multipart data', async () => {
    const { client } = setup({ methods: 'all' });
    const form = new FormData();
    form.append('key', 'value');
    for (const data of [new ArrayBuffer(2), new Uint8Array([1]), new Blob(['file']), form]) {
      queueAxiosError({ status: 401 });
      queueCustomHandler(async (config) => ({ data: config.data === data }));
      const result = await client.post('/upload', data, { transformRequest: [] });
      expect(result.data).toBe(true);
    }
  });

  it('does not send again when canceled during recovery', async () => {
    const controller = new AbortController();
    const { client } = setup(
      { methods: 'all' },
      vi.fn(() => {
        controller.abort();
        return 'new';
      })
    );
    queueAxiosError({ status: 401 });
    const resend = vi.fn(async () => ({ status: 200 }));
    queueCustomHandler(resend);
    await expect(
      client.post('/write', 'body', { signal: controller.signal })
    ).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });
    expect(resend).not.toHaveBeenCalled();
  });
});
