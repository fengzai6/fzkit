import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { attachAxiosSession } from '../../src/axios';
import { createHttpClient } from '../../src/http-client';
import { createCredential } from '../../src/session';
import { queueAxiosError, queueCustomHandler, queueResponse } from '../test-utils/http-test-server';

function setup(token: string | null = 'old', client = axios.create()) {
  const snapshot = { token, version: 1 };
  const credential = {
    active: true,
    assertActive: vi.fn(),
    getCredential: vi.fn(async () => snapshot),
    recover: vi.fn(async (_rejected: typeof snapshot) => ({ token: token && 'new', version: 2 })),
    clear: vi.fn(),
    refresh: vi.fn(),
  };
  const detach = attachAxiosSession(client, credential);
  return { snapshot, credential, client, detach };
}

describe('attachAxiosSession', () => {
  it('与 HTTP 工厂共享写请求的续期，但各自只重放一次', async () => {
    const refresh = vi.fn(() => 'fresh');
    const credential = createCredential({ store: { read: () => 'old' }, refresh });
    const authReplayPolicy = { methods: 'all' } as const;
    const http = createHttpClient({ credential, authReplayPolicy });
    const client = axios.create();
    attachAxiosSession(client, credential, { authReplayPolicy });
    const sent: string[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      queueCustomHandler(async (config) => {
        const auth = config.headers.get('Authorization');
        sent.push(`${config.url}:${auth}`);
        if (auth === 'Bearer old') throw { status: 401 };
        return { status: 200 };
      });
    }
    await Promise.all([http.post('/orders', 'one'), client.put('/account', 'two')]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(sent.sort()).toEqual([
      '/account:Bearer fresh',
      '/account:Bearer old',
      '/orders:Bearer fresh',
      '/orders:Bearer old',
    ]);
  });

  it('使用请求原始快照恢复，重放不会重复执行实例拦截器', async () => {
    const { client, credential, snapshot } = setup();
    const response = vi.fn((value) => value);
    client.interceptors.response.use(response);
    const headers: unknown[] = [];
    for (const status of [401, 200]) {
      queueCustomHandler(async (config) => {
        headers.push(config.headers.get('Authorization'));
        if (status === 401) throw { status };
        return { status, data: 'ok' };
      });
    }
    await expect(client.get('/orders')).resolves.toMatchObject({ data: 'ok' });
    expect(headers).toEqual(['Bearer old', 'Bearer new']);
    expect(credential.recover.mock.calls[0]?.[0]).toBe(snapshot);
    expect(response).toHaveBeenCalledTimes(1);
  });

  it('validateStatus 允许 401 时也恢复，HEAD 不重复转换', async () => {
    const { client, credential } = setup();
    client.interceptors.request.use((config) => {
      config.method = 'HEAD';
      return config;
    });
    const transformRequest = vi.fn(() => undefined);
    queueResponse({ status: 401, data: null });
    queueResponse({ status: 200, data: null });
    const result = await client.head('/orders', { validateStatus: () => true, transformRequest });
    expect(result.status).toBe(200);
    expect(result.config.headers.get('Authorization')).toBe('Bearer new');
    expect(credential.recover).toHaveBeenCalledTimes(1);
    expect(transformRequest).toHaveBeenCalledTimes(1);
  });

  it('保留已有实例拦截器写入的授权', async () => {
    const client = axios.create();
    client.interceptors.request.use((config) => {
      config.headers.set('Authorization', 'Custom');
      return config;
    });
    const { credential } = setup('old', client);
    queueResponse({ status: 200, data: null });
    const result = await client.get('/orders');
    expect(result.config.headers.get('Authorization')).toBe('Custom');
    expect(credential.getCredential).not.toHaveBeenCalled();
  });

  it('恢复失败直接透传且不发送第二次请求', async () => {
    const { client, credential } = setup();
    const failure = new Error('old session');
    credential.recover.mockRejectedValueOnce(failure);
    queueAxiosError({ status: 401 });
    const replay = vi.fn(async () => ({ status: 200 }));
    queueCustomHandler(replay);
    await expect(client.options('/orders')).rejects.toBe(failure);
    expect(replay).not.toHaveBeenCalled();
  });

  it.each([
    { url: 'https://other.example/orders' },
    { url: '//other.example/orders' },
    { baseURL: 'https://other.example', url: '/orders' },
    { url: 'https://name:pwd@api.example/orders' },
  ])('不向其他来源或带认证信息的 URL 注入凭据 %o', async (config) => {
    const { client, credential } = setup('old', axios.create({ baseURL: 'https://api.example' }));
    queueResponse({ status: 401, data: null });
    const result = await client.request(config);
    expect(result.config.headers.has('Authorization')).toBe(false);
    expect(credential.getCredential).not.toHaveBeenCalled();
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it('允许实例默认服务的同源绝对地址', async () => {
    const { client } = setup('old', axios.create({ baseURL: 'https://api.example/api' }));
    queueResponse({ status: 200, data: null });
    const result = await client.get('https://api.example:443/orders');
    expect(result.config.headers.get('Authorization')).toBe('Bearer old');
  });

  it('纯 Cookie 请求最多恢复一次', async () => {
    const { client, credential } = setup(null);
    queueAxiosError({ status: 401 });
    queueAxiosError({ status: 401, data: 'second' });
    await expect(client.get('/orders')).rejects.toMatchObject({ response: { data: 'second' } });
    expect(credential.recover).toHaveBeenCalledTimes(1);
  });

  it.each([
    { headers: { authorization: 'Custom' } },
    { headers: { Authorization: false } },
    { auth: { username: 'name', password: '' } },
  ])('显式授权跳过凭据读取和恢复 %o', async (config) => {
    const { client, credential } = setup();
    queueAxiosError({ status: 401 });
    await expect(client.get('/orders', config)).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(credential.getCredential).not.toHaveBeenCalled();
    expect(credential.recover).not.toHaveBeenCalled();
  });

  it.each(['post', 'put', 'patch', 'delete', 'get'])(
    '不重放写操作或带请求体的 %s',
    async (method) => {
      const { client, credential } = setup();
      queueAxiosError({ status: 401 });
      await expect(
        client.request({ url: '/orders', method, data: method === 'get' ? 'body' : undefined })
      ).rejects.toMatchObject({ response: { status: 401 } });
      expect(credential.recover).not.toHaveBeenCalled();
    }
  );

  it('刷新中取消时不再发送', async () => {
    const { client, credential } = setup();
    const controller = new AbortController();
    credential.recover.mockImplementationOnce(async () => {
      controller.abort();
      return { token: 'new', version: 2 };
    });
    queueAxiosError({ status: 401 });
    const replay = vi.fn(async () => ({ status: 200 }));
    queueCustomHandler(replay);
    await expect(client.get('/orders', { signal: controller.signal })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
      config: { url: '/orders' },
    });
    expect(replay).not.toHaveBeenCalled();
  });

  it('放行非 401 错误，卸载后不再注入', async () => {
    const { client, credential, detach } = setup();
    queueAxiosError({ status: 403 });
    await expect(client.get('/orders')).rejects.toMatchObject({ response: { status: 403 } });
    expect(credential.recover).not.toHaveBeenCalled();
    detach();
    queueResponse({ status: 200, data: null });
    const result = await client.get('/orders');
    expect(result.config.headers.has('Authorization')).toBe(false);
    expect(credential.getCredential).toHaveBeenCalledTimes(1);
  });
});
