import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { attachAxiosSession } from '../../src/axios';
import { createHttpClient, type AuthReplayPolicy } from '../../src/http-client';
import { createCredential } from '../../src/session';
import { queueAxiosError, queueCustomHandler, queueResponse } from '../test-utils/http-test-server';

function session(refresh = vi.fn(() => 'new')) {
  const credential = createCredential({ store: { read: () => 'old' }, refresh });
  return { credential, refresh };
}

describe('HTTP 工厂的重放边界', () => {
  it('显式策略放行的 GET 不再次添加业务前缀或转换响应', async () => {
    const { credential } = session();
    const shouldReplay = vi.fn(({ url }: AxiosRequestConfig) => url === '/v1/orders');
    const client = createHttpClient({ credential, authReplayPolicy: { shouldReplay } });
    client.interceptors.request.use((config) => {
      config.url = '/v1' + config.url;
      return config;
    });
    const onResponse = vi.fn((response) => response);
    client.interceptors.response.use(onResponse);
    queueAxiosError({ status: 401 });
    queueResponse({ status: 200, data: 'ok' });
    const result = await client.get('/orders');
    expect(result.config.url).toBe('/v1/orders');
    expect(result.config.headers.get('Authorization')).toBe('Bearer new');
    expect(shouldReplay).toHaveBeenCalledOnce();
    expect(onResponse).toHaveBeenCalledOnce();
  });

  it('未配置策略时保留原有 GET 拦截器行为', async () => {
    const { credential } = session();
    const client = createHttpClient({ credential });
    const beforeSend = vi.fn((config) => config);
    client.interceptors.request.use(beforeSend);
    queueAxiosError({ status: 401 });
    queueResponse({ status: 200, data: 'ok' });
    await client.get('/orders');
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });

  it('续期后等待动态头期间退出，不再发送写请求', async () => {
    const { credential, refresh } = session();
    const client = createHttpClient({
      credential,
      authReplayPolicy: { methods: 'all' },
      async headersProvider() {
        if (refresh.mock.calls.length) await credential.clear();
        return {};
      },
    });
    queueAxiosError({ status: 401 });
    const resend = vi.fn(async () => ({ status: 200 }));
    queueCustomHandler(resend);
    await expect(client.post('/orders', 'body')).rejects.toThrow(/cleared/i);
    expect(refresh).toHaveBeenCalledOnce();
    expect(resend).not.toHaveBeenCalled();
  });

  it('租户和幂等键固定在原请求上，动态追踪头单独刷新', async () => {
    let tenant = 'A';
    const { credential } = session(
      vi.fn(() => {
        tenant = 'B';
        return 'new';
      })
    );
    let sequence = 0;
    const client = createHttpClient({
      credential,
      authReplayPolicy: { methods: 'all' },
      headersProvider: () => ({ 'X-Trace': String(++sequence) }),
    });
    const sent: unknown[] = [];
    for (const status of [401, 200]) {
      queueCustomHandler(async ({ headers }) => {
        sent.push([
          headers.get('X-Tenant'),
          headers.get('Idempotency-Key'),
          headers.get('X-Trace'),
        ]);
        return { status };
      });
    }
    await client.post('/orders', 'body', {
      headers: { 'X-Tenant': tenant, 'Idempotency-Key': 'order-1' },
    });
    expect(sent).toEqual([
      ['A', 'order-1', '1'],
      ['A', 'order-1', '2'],
    ]);
  });

  it('GET 下载不合并响应流，保留实际流以便释放', async () => {
    const { credential } = session();
    const client = createHttpClient({
      credential,
      authReplayPolicy: {},
      dedupePolicy: { enabled: true },
    });
    const cancel = vi.fn();
    queueResponse({ status: 401, data: new ReadableStream({ cancel }) });
    const finalStream = new ReadableStream();
    queueResponse({ status: 200, data: finalStream });
    const result = await client.get('/export', { responseType: 'stream' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(result.data).toBe(finalStream);
  });

  it.each([true, false])('响应转换期间取消优先于重放回调 resolved=%s', async (resolved) => {
    const { credential, refresh } = session();
    const controller = new AbortController();
    const shouldReplay = vi.fn(() => {
      throw new Error('unexpected policy call');
    });
    const client = createHttpClient({
      credential,
      authReplayPolicy: { methods: 'all', shouldReplay },
    });
    if (resolved) queueResponse({ status: 401, data: null });
    else queueAxiosError({ status: 401 });
    await expect(
      client.post('/orders', 'data', {
        signal: controller.signal,
        transformResponse: () => controller.abort(),
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(shouldReplay).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    { baseURL: 'https://user:pass@api.example', url: '/orders' },
    { baseURL: 'https://api.example', url: 'https://user:pass@api.example/orders' },
  ])('不接管地址中指定的身份 $url', async ({ baseURL, url }) => {
    const { credential, refresh } = session();
    const read = vi.spyOn(credential, 'getCredential');
    const client = createHttpClient({
      credential,
      axiosConfig: { baseURL },
      authReplayPolicy: { methods: 'all' },
    });
    queueResponse({ status: 401, data: 'original' });
    queueResponse({ status: 200, data: 'unexpected' });
    const result = await client.post(url, 'body');
    expect(result.status).toBe(401);
    expect(result.config.headers.has('Authorization')).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe.each(['factory', 'attached'])('重放完整性: %s', (entry) => {
  function setup(policy: AuthReplayPolicy = { methods: 'all' }, refresh = vi.fn(() => 'new')) {
    const { credential } = session(refresh);
    let client: AxiosInstance;
    if (entry === 'factory') client = createHttpClient({ credential, authReplayPolicy: policy });
    else {
      client = axios.create();
      attachAxiosSession(client, credential, { authReplayPolicy: policy });
    }
    return { client, refresh };
  }

  it('适配器返回普通头对象后仍能更新身份', async () => {
    const { client } = setup();
    queueCustomHandler(async (config) => {
      Object.assign(config, { headers: config.headers.toJSON() });
      throw { status: 401 };
    });
    queueResponse({ status: 200, data: 'ok' });
    const result = await client.post('/write', 'payload');
    expect(result.config.headers.get('Authorization')).toBe('Bearer new');
  });

  it.each([true, false])('续期前释放丢弃的响应流 resolved=%s', async (resolved) => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const { client } = setup(
      undefined,
      vi.fn(() => {
        expect(cancel).toHaveBeenCalledOnce();
        return 'new';
      })
    );
    if (resolved) queueResponse({ status: 401, data: stream });
    else queueAxiosError({ status: 401, data: stream });
    queueResponse({ status: 200, data: 'ok' });
    expect((await client.post('/export', 'body', { responseType: 'stream' })).data).toBe('ok');
  });

  it('否决时将未消费的响应流交给调用方', async () => {
    const { client } = setup({ methods: 'all', shouldReplay: () => false });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue('original');
      },
    });
    queueResponse({ status: 401, data: stream });
    const result = await client.post('/export', 'body', { responseType: 'stream' });
    expect(await result.data.getReader().read()).toEqual({ value: 'original', done: false });
  });

  it('筛选回调抛错时释放被丢弃的流，不掩盖原错误', async () => {
    const failure = new Error('policy failed');
    const cancel = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const { client } = setup({
      methods: 'all',
      shouldReplay() {
        throw failure;
      },
    });
    queueAxiosError({ status: 401, data: new ReadableStream({ cancel }) });
    await expect(client.post('/export', 'body', { responseType: 'stream' })).rejects.toBe(failure);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('续期失败时也关闭被丢弃的 Node 响应流', async () => {
    const destroy = vi.fn();
    const { client } = setup(
      undefined,
      vi.fn(() => {
        throw new Error('offline');
      })
    );
    queueAxiosError({ status: 401, data: { pipe() {}, destroy } });
    await expect(client.post('/export', 'body', { responseType: 'stream' })).rejects.toThrow(
      'offline'
    );
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('适配器改写嵌套查询参数后不再恢复', async () => {
    const { client, refresh } = setup();
    queueCustomHandler(async (config) => {
      config.params.filter.action = 'submit';
      return { status: 401, data: 'original' };
    });
    queueResponse({ status: 200, data: 'unexpected' });
    const result = await client.post('/orders', 'data', {
      params: { filter: { action: 'preview' } },
    });
    expect(result.status).toBe(401);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('日期参数只变化毫秒时也拒绝重放', async () => {
    const { client, refresh } = setup();
    queueCustomHandler(async (config) => {
      config.params.start.setTime(1);
      return { status: 401 };
    });
    queueResponse({ status: 200, data: 'unexpected' });
    const result = await client.post('/orders', 'body', { params: { start: new Date(0) } });
    expect(result.status).toBe(401);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('等待续期时查询参数改变，不提交另一项操作', async () => {
    const params = new URLSearchParams({ action: 'preview' });
    const { client } = setup(
      undefined,
      vi.fn(() => {
        params.set('action', 'submit');
        return 'new';
      })
    );
    queueAxiosError({ status: 401 });
    const resend = vi.fn(async () => ({ status: 200 }));
    queueCustomHandler(resend);
    await expect(client.post('/orders', 'data', { params })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });
    expect(resend).not.toHaveBeenCalled();
  });

  it('重放复用第一次发送的自定义查询串', async () => {
    const { client } = setup();
    let sequence = 0;
    const serialize = vi.fn(() => 'seq=' + ++sequence);
    const sent: string[] = [];
    for (const status of [401, 200]) {
      queueCustomHandler(async (config) => {
        sent.push(axios.getUri(config));
        return { status };
      });
    }
    await client.post('/orders', 'data', { params: { id: 1 }, paramsSerializer: serialize });
    expect(sent).toEqual(['/orders?seq=1', '/orders?seq=1']);
    expect(serialize).toHaveBeenCalledOnce();
  });
});
