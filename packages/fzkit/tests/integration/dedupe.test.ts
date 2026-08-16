import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from '../test-utils/http-test-server';

describe('createHttpClient / dedupe', () => {
  describe('dedupePolicy', () => {
    it('相同 in-flight GET 请求会复用同一个 Promise', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      // 只队列一个响应，第二个请求应该复用第一个
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      // 两个请求复用同一个响应
      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('请求仍在进行中时，后续相同 GET 会继续合并', async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      let keyCalls = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
          generateKey: (config) => {
            keyCalls += 1;
            // 第二个请求到达 adapter 入口（generateKey 同步先于 getPending）时放行第一个请求：
            // 该时点第一个请求必然仍在 in-flight，合并是确定性结果，不依赖微任务调度顺序
            if (keyCalls === 2) release?.();
            return `${String(config.method ?? 'get')}:${config.url ?? ''}`;
          },
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        await gate;
        return { status: 200, data: { count: requestCount }, config };
      });

      const firstPromise = http.get('/profile');

      await new Promise((resolve) => setTimeout(resolve, 40));

      const secondPromise = http.get('/profile');

      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('请求结束后，相同 GET 会重新发起', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const first = await http.get('/profile');
      const second = await http.get('/profile');

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('不同 URL 的请求不会合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { url: config.url }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { url: config.url }, config };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/settings')]);

      expect(first.data).toEqual({ url: '/profile' });
      expect(second.data).toEqual({ url: '/settings' });
      expect(requestCount).toBe(2);
    });

    it('请求级 dedupePolicy.enabled=false 可以禁用合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile'),
        http.get('/profile', { dedupePolicy: { enabled: false } }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('客户端未启用时，请求级 dedupePolicy.enabled=true 可临时启用合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { dedupePolicy: { enabled: true } }),
        http.get('/profile', { dedupePolicy: { enabled: true } }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('未配置 dedupePolicy 时不会合并请求', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('合并后的请求会传递相同的响应数据', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        return {
          status: 200,
          data: { id: 1, name: 'test' },
          config,
        };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ id: 1, name: 'test' });
      expect(second.data).toEqual({ id: 1, name: 'test' });
      // 成功响应 data 可共享；关键是各链路 config 独立
      expect(first.config).not.toBe(second.config);
    });

    it('POST 请求不会被合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.post('/users', { name: 'test1' }),
        http.post('/users', { name: 'test2' }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('自定义 generateKey 可以控制合并 key 的生成逻辑', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
          generateKey: () => 'fixed-key',
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/settings')]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('HEAD 请求不会被合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.request({ method: 'head', url: '/profile' }),
        http.request({ method: 'HEAD', url: '/profile' }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('启用 dedupe 后，401 刷新重试不会因 pending 复用而挂起', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        dedupePolicy: {
          enabled: true,
        },
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      queueResponse({
        status: 200,
        data: {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
        },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      }));

      await expect(
        Promise.race([
          http.get('/profile'),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('dedupe refresh retry hung')), 200);
          }),
        ])
      ).resolves.toMatchObject({
        data: { ok: true, auth: 'Bearer new-access' },
      });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    it('启用 dedupe 后，5xx 通用重试不会因 pending 复用而挂起', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      await expect(
        Promise.race([
          http.get('/profile'),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('dedupe retry hung')), 200);
          }),
        ])
      ).resolves.toMatchObject({
        data: { ok: true, attempt: 1 },
      });
      expect(requestCount).toBe(1);
    });

    it('默认 key 会归一化 method 大小写并纳入 baseURL', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.request({ method: 'GET', url: '/profile', baseURL: '/api' }),
        http.request({ method: 'get', url: '/profile', baseURL: '/api' }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [third, fourth] = await Promise.all([
        http.request({ method: 'get', url: '/profile', baseURL: '/api' }),
        http.request({ method: 'get', url: '/profile', baseURL: '/api-v2' }),
      ]);

      expect(third.data).toEqual({ count: 2 });
      expect(fourth.data).toEqual({ count: 3 });
      expect(requestCount).toBe(3);
    });

    it('params 顺序不同但内容相同时会合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { params: { b: 2, a: 1 } }),
        http.get('/profile', { params: { a: 1, b: 2 } }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('instance(url, config?) 与 http.get / http.request 会互相合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [fromCallableUrl, fromGet, fromRequest, fromCallableConfig] = await Promise.all([
        http('/profile', { params: { id: 1 } }),
        http.get('/profile', { params: { id: 1 } }),
        http.request({ method: 'get', url: '/profile', params: { id: 1 } }),
        http({ method: 'get', url: '/profile', params: { id: 1 } }),
      ]);

      expect(fromCallableUrl.data).toEqual({ count: 1 });
      expect(fromGet.data).toEqual({ count: 1 });
      expect(fromRequest.data).toEqual({ count: 1 });
      expect(fromCallableConfig.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('instance(url) 默认 method 视为 get 并参与合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([http('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('instance(url, { method: post }) 不会被合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount++;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http('/users', { method: 'post', data: { name: 'a' } }),
        http('/users', { method: 'post', data: { name: 'b' } }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 2 });
      expect(requestCount).toBe(2);
    });

    it('并发 401 + dedupe 时两条链路都会 refresh 重试，不会假 loginExpired', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const onAuthFailure = vi.fn(async () => {});

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        onAuthFailure,
        dedupePolicy: {
          enabled: true,
        },
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      queueResponse({
        status: 200,
        data: {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
        },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      }));
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      }));

      const results = await Promise.allSettled([http.get('/profile'), http.get('/profile')]);

      expect(results).toEqual([
        expect.objectContaining({
          status: 'fulfilled',
          value: expect.objectContaining({
            data: { ok: true, auth: 'Bearer new-access' },
          }),
        }),
        expect.objectContaining({
          status: 'fulfilled',
          value: expect.objectContaining({
            data: { ok: true, auth: 'Bearer new-access' },
          }),
        }),
      ]);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(onAuthFailure).not.toHaveBeenCalled();
    });

    it('并发 5xx + dedupe + 重试时两边都能重试成功', async () => {
      let profileAttempts = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      // 首次合并失败；两条链路重试时各准备一个成功响应（若再次合并也只会用第一个）
      queueCustomHandler(async (config) => {
        profileAttempts += 1;
        throw { status: 500, data: { message: 'server error' } };
      });
      queueCustomHandler(async (config) => {
        profileAttempts += 1;
        return { status: 200, data: { ok: true, attempt: profileAttempts }, config };
      });
      queueCustomHandler(async (config) => {
        profileAttempts += 1;
        return { status: 200, data: { ok: true, attempt: profileAttempts }, config };
      });

      const results = await Promise.allSettled([http.get('/profile'), http.get('/profile')]);

      expect(results.every((item) => item.status === 'fulfilled')).toBe(true);
      expect(
        results.map((item) => (item.status === 'fulfilled' ? item.value.data.ok : false))
      ).toEqual([true, true]);
      // 首次合并失败 1 次；两条重试可能各自发出或再次合并
      expect(profileAttempts).toBeGreaterThanOrEqual(2);
      expect(profileAttempts).toBeLessThanOrEqual(3);
    });

    it('首请求 abort 不会取消同 key 的 joiner', async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      // 模拟真实 adapter：若 shared 绑定了首请求 signal，abort 会拒绝底层 Promise
      queueCustomHandler(async (config) => {
        requestCount += 1;
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
        });
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const controller = new AbortController();
      const aborted = http.get('/profile', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const joined = http.get('/profile');
      // 等 joiner 真正 retain 后再 abort，避免 leader 单独离开时 refCount 归零
      await new Promise((resolve) => setTimeout(resolve, 20));

      controller.abort();
      release?.();

      await expect(aborted).rejects.toMatchObject({
        code: 'ERR_CANCELED',
      });
      await expect(joined).resolves.toMatchObject({
        data: { ok: true, attempt: 1 },
      });
      expect(requestCount).toBe(1);
    });

    it('非 AxiosError rejection 会按消费者分叉为独立 Error', async () => {
      const sharedCause = { tag: 'boom' };
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async () => {
        const error = new Error('plain failure');
        (error as Error & { meta?: unknown }).meta = sharedCause;
        throw error;
      });

      const [first, second] = await Promise.allSettled([
        http.get('/profile'),
        http.get('/profile'),
      ]);

      expect(first.status).toBe('rejected');
      expect(second.status).toBe('rejected');
      if (first.status !== 'rejected' || second.status !== 'rejected') {
        throw new Error('expected both rejected');
      }

      expect(first.reason).toBeInstanceOf(Error);
      expect(second.reason).toBeInstanceOf(Error);
      expect(first.reason).not.toBe(second.reason);
      expect(first.reason.message).toBe('plain failure');
      expect(second.reason.message).toBe('plain failure');
    });

    it('合并成功响应时，各自 transformResponse 只看到原始 data', async () => {
      let transformCalls = 0;

      const http = createHttpClient({
        axiosConfig: {
          baseURL: '/api',
          transformResponse: [
            (data) => {
              transformCalls += 1;
              if (typeof data !== 'string') {
                throw new Error(`expected raw string, got ${typeof data}`);
              }
              return JSON.parse(data);
            },
          ],
        },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: '{"ok":true,"value":1}',
        config,
      }));

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ ok: true, value: 1 });
      expect(second.data).toEqual({ ok: true, value: 1 });
      expect(transformCalls).toBe(2);
    });

    it('headersProvider 返回值不同时不会合并', async () => {
      let requestCount = 0;
      const tenants = ['tenant-a', 'tenant-b'];
      let tenantIndex = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        headersProvider: async () => {
          const tenant = tenants[tenantIndex] ?? 'tenant-fallback';
          tenantIndex += 1;
          return { 'x-tenant-id': tenant };
        },
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { tenant: getHeader(config.headers, 'x-tenant-id') },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { tenant: getHeader(config.headers, 'x-tenant-id') },
          config,
        };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ tenant: 'tenant-a' });
      expect(second.data).toEqual({ tenant: 'tenant-b' });
      expect(requestCount).toBe(2);
    });

    it('headersProvider 返回值相同时会合并', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        headersProvider: async () => ({ 'x-tenant-id': 'tenant-a' }),
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { tenant: getHeader(config.headers, 'x-tenant-id'), count: requestCount },
          config,
        };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ tenant: 'tenant-a', count: 1 });
      expect(second.data).toEqual({ tenant: 'tenant-a', count: 1 });
      expect(requestCount).toBe(1);
    });

    it('合并成功后各自拿到独立的 data 深拷贝', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: { nested: { value: 1 } },
        config,
      }));

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);

      expect(first.data).toEqual({ nested: { value: 1 } });
      expect(second.data).toEqual({ nested: { value: 1 } });
      expect(first.data).not.toBe(second.data);
      expect(first.data.nested).not.toBe(second.data.nested);

      first.data.nested.value = 2;
      expect(second.data.nested.value).toBe(1);
    });

    it('全部消费者取消后才会 abort 底层请求', async () => {
      let requestCount = 0;
      let underlyingAborted = false;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
        });
        return { status: 200, data: { ok: true }, config };
      });

      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = http.get('/profile', { signal: firstController.signal });
      const second = http.get('/profile', { signal: secondController.signal });

      await new Promise((resolve) => setTimeout(resolve, 20));
      firstController.abort();
      await expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(false);

      secondController.abort();
      await expect(second).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(underlyingAborted).toBe(true);
      expect(requestCount).toBe(1);
    });

    it('消费者本地 timeout 独立生效，不影响更长 timeout 的 joiner', async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const short = http.get('/profile', { timeout: 30 });
      const long = http.get('/profile', { timeout: 200 });

      await expect(short).rejects.toMatchObject({
        code: axios.AxiosError.ECONNABORTED,
        message: 'timeout of 30ms exceeded',
      });

      release?.();
      await expect(long).resolves.toMatchObject({
        data: { ok: true, attempt: 1 },
      });
      expect(requestCount).toBe(1);
    });

    it('shared timeout 使用参与者中的最大 timeout', async () => {
      let underlyingAborted = false;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
        });
        return { status: 200, data: { ok: true }, config };
      });

      const short = http.get('/profile', { timeout: 30 });
      const long = http.get('/profile', { timeout: 80 });

      await expect(short).rejects.toMatchObject({
        code: axios.AxiosError.ECONNABORTED,
      });
      await expect(long).rejects.toMatchObject({
        code: axios.AxiosError.ECONNABORTED,
        message: 'timeout of 80ms exceeded',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(true);
    });

    it('已取消的首请求不会创建底层 shared 请求', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const controller = new AbortController();
      controller.abort();

      await expect(http.get('/profile', { signal: controller.signal })).rejects.toMatchObject({
        code: 'ERR_CANCELED',
      });

      await expect(http.get('/profile')).resolves.toMatchObject({
        data: { ok: true, attempt: 1 },
      });
      expect(requestCount).toBe(1);
    });

    it('cancelToken 取消只影响自己，不 abort 仍有 joiner 的 shared', async () => {
      let requestCount = 0;
      let underlyingAborted = false;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
        });
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const source = axios.CancelToken.source();
      const canceled = http.get('/profile', { cancelToken: source.token });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const joined = http.get('/profile');
      await new Promise((resolve) => setTimeout(resolve, 20));

      source.cancel('user cancel');
      await expect(canceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(false);

      release?.();
      await expect(joined).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
      expect(requestCount).toBe(1);
    });

    it('timeout=0 参与者在场时 shared 不强制超时', async () => {
      let underlyingAborted = false;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
        });
        return { status: 200, data: { ok: true }, config };
      });

      // finite 本地 40ms 会离开；immortal timeout=0 仍在时 shared 不应被掐死
      const immortalController = new AbortController();
      const finite = http.get('/profile', { timeout: 40 });
      const immortal = http.get('/profile', { timeout: 0, signal: immortalController.signal });

      await expect(finite).rejects.toMatchObject({ code: axios.AxiosError.ECONNABORTED });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(underlyingAborted).toBe(false);

      release?.();
      await expect(immortal).resolves.toMatchObject({ data: { ok: true } });
      expect(underlyingAborted).toBe(false);
    });

    it('timeout=0 离开后，剩余有限 timeout 会按 max 重算 shared 超时', async () => {
      let underlyingAborted = false;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          signal?.addEventListener?.(
            'abort',
            () => {
              underlyingAborted = true;
              reject(new axios.CanceledError('canceled'));
            },
            { once: true }
          );
        });
        return { status: 200, data: { ok: true }, config };
      });

      const immortalController = new AbortController();
      // immortal 先撑住 shared；long 本地足够长，观察 shared 物理超时
      const immortal = http.get('/profile', { timeout: 0, signal: immortalController.signal });
      const long = http.get('/profile', { timeout: 80 });

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(underlyingAborted).toBe(false);

      immortalController.abort();
      await expect(immortal).rejects.toMatchObject({ code: 'ERR_CANCELED' });

      // immortal 离开后 shared max 回到 80；从 startedAt 起算剩余约 50ms
      await expect(long).rejects.toMatchObject({
        code: axios.AxiosError.ECONNABORTED,
        message: 'timeout of 80ms exceeded',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(true);
    });

    it('相同 timeout 的多个消费者离开一个后，shared 不应被误 abort', async () => {
      let underlyingAborted = false;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
        });
        return { status: 200, data: { ok: true }, config };
      });

      const c1 = new AbortController();
      const c2 = new AbortController();
      const c3 = new AbortController();
      const p1 = http.get('/profile', { timeout: 100, signal: c1.signal });
      const p2 = http.get('/profile', { timeout: 100, signal: c2.signal });
      const p3 = http.get('/profile', { timeout: 100, signal: c3.signal });
      await new Promise((resolve) => setTimeout(resolve, 20));

      c1.abort();
      await expect(p1).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(false);

      release?.();
      await expect(Promise.all([p2, p3])).resolves.toEqual([
        expect.objectContaining({ data: { ok: true } }),
        expect.objectContaining({ data: { ok: true } }),
      ]);
    });

    it('全员取消后，同 key 新请求会重新发起而不是复用 closed shared', async () => {
      let requestCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new axios.CanceledError('canceled'));
            return;
          }
          signal?.addEventListener?.('abort', () => reject(new axios.CanceledError('canceled')), {
            once: true,
          });
        });
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const controller = new AbortController();
      const first = http.get('/profile', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();
      await expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await new Promise((resolve) => setTimeout(resolve, 20));

      await expect(http.get('/profile')).resolves.toMatchObject({
        data: { ok: true, attempt: 2 },
      });
      expect(requestCount).toBe(2);
    });

    it('URLSearchParams 参数顺序不同会合并', async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { params: new URLSearchParams('b=2&a=1') }),
        http.get('/profile', { params: new URLSearchParams('a=1&b=2') }),
      ]);

      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('headersProvider 键顺序不同但内容相同会合并', async () => {
      let requestCount = 0;
      let call = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        headersProvider: async () => {
          call += 1;
          return call === 1
            ? { 'x-tenant-id': 't1', 'x-region': 'cn' }
            : { 'x-region': 'cn', 'x-tenant-id': 't1' };
        },
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);
      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('调用方 config.headers 不同但 headersProvider 相同仍会合并（当前 key 语义）', async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        headersProvider: async () => ({ 'x-tenant-id': 't1' }),
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            custom: (config.headers as any)?.['x-custom'] ?? config.headers?.get?.('x-custom'),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { headers: { 'x-custom': 'a' } }),
        http.get('/profile', { headers: { 'x-custom': 'b' } }),
      ]);

      // 设计语义：默认 key 不含调用方 headers，因此会合并；底层 headers 以 leader 为准
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);
    });

    it('不可 structuredClone 的 data 会回退浅拷贝且不抛错', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      const fn = () => 'x';
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { fn, nested: { value: 1 } },
        config,
      }));

      const [first, second] = await Promise.all([http.get('/profile'), http.get('/profile')]);
      expect(first.data).not.toBe(second.data);
      // 浅拷贝：顶层独立，nested 可能仍共享
      first.data.fn = () => 'y';
      expect(typeof second.data.fn).toBe('function');
      first.data.nested.value = 2;
      // 回退浅拷贝时 nested 共享是可接受行为
      expect(second.data.nested.value).toBe(2);
    });

    it('短 timeout 离开后，长 timeout joiner 的 shared 超时会重算而不是沿用旧 max 误伤', async () => {
      let underlyingAborted = false;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
        });
        return { status: 200, data: { ok: true }, config };
      });

      const short = http.get('/profile', { timeout: 30 });
      const long = http.get('/profile', { timeout: 200 });

      await expect(short).rejects.toMatchObject({ code: axios.AxiosError.ECONNABORTED });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // short 离开后，shared 应按 long=200 继续，而不是被旧逻辑误 abort
      expect(underlyingAborted).toBe(false);

      release?.();
      await expect(long).resolves.toMatchObject({ data: { ok: true } });
    });

    it('params 含 undefined 字段时序列化行为稳定（两边一致才合并）', async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { params: { a: 1, b: undefined } }),
        http.get('/profile', { params: { a: 1 } }),
      ]);

      // JSON.stringify 会丢掉 undefined 字段，因此这两次应合并
      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(requestCount).toBe(1);
    });

    it('并发大量消费者部分取消后，剩余者仍能拿到结果', async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return { status: 200, data: { ok: true, attempt: requestCount }, config };
      });

      const controllers = Array.from({ length: 20 }, () => new AbortController());
      const promises = controllers.map((controller) =>
        http.get('/profile', { signal: controller.signal })
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      // 取消前 15 个
      controllers.slice(0, 15).forEach((controller) => controller.abort());
      const canceled = await Promise.allSettled(promises.slice(0, 15));
      expect(canceled.every((item) => item.status === 'rejected')).toBe(true);

      release?.();
      const kept = await Promise.all(promises.slice(15));
      expect(kept.every((item) => item.data.ok === true)).toBe(true);
      expect(requestCount).toBe(1);
    });

    it('AxiosError 合并失败时，各消费者拿到独立 config 的错误实例', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        throw new axios.AxiosError(
          'boom',
          axios.AxiosError.ERR_BAD_RESPONSE,
          config,
          { mock: true },
          {
            data: { message: 'nope' },
            status: 500,
            statusText: 'Error',
            headers: {},
            config,
          }
        );
      });

      const [first, second] = await Promise.allSettled([
        http.get('/profile', { headers: { 'x-a': '1' } }),
        http.get('/profile', { headers: { 'x-a': '2' } }),
      ]);

      expect(first.status).toBe('rejected');
      expect(second.status).toBe('rejected');
      if (first.status !== 'rejected' || second.status !== 'rejected') {
        throw new Error('expected both rejected');
      }
      expect(first.reason).not.toBe(second.reason);
      expect(first.reason.config).not.toBe(second.reason.config);
      expect(first.reason.response?.data).toEqual({ message: 'nope' });
      expect(second.reason.response?.data).toEqual({ message: 'nope' });
    });

    it('params 含 Date 时不同时间不会合并', async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { params: { at: new Date('2020-01-01T00:00:00.000Z') } }),
        http.get('/profile', { params: { at: new Date('2021-01-01T00:00:00.000Z') } }),
      ]);

      expect(requestCount).toBe(2);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(2);
    });

    it('params 含 Set 时内容不同不会合并，顺序不同会合并', async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { params: { tags: new Set(['a', 'b']) } }),
        http.get('/profile', { params: { tags: new Set(['b', 'a']) } }),
      ]);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);
      expect(requestCount).toBe(1);

      const third = await http.get('/profile', { params: { tags: new Set(['x']) } });
      expect(third.data.count).toBe(2);
      expect(requestCount).toBe(2);
    });

    it('params 循环引用会在 axios 合并 config 阶段直接炸（非 dedupe 独有）', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: { ok: true },
        config,
      }));

      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;

      // axios mergeConfig/utils.merge 对循环引用会同步 RangeError；
      // 这不是 dedupe 特有问题，但说明 params 输入需要是 JSON 友好结构
      expect(() => {
        void http.get('/profile', { params: cyclic });
      }).toThrow(RangeError);
    });

    it('合并 AxiosError 时 response.data 也会深拷贝隔离', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        throw new axios.AxiosError(
          'boom',
          axios.AxiosError.ERR_BAD_RESPONSE,
          config,
          { mock: true },
          {
            data: { message: 'nope', nested: { v: 1 } },
            status: 500,
            statusText: 'Error',
            headers: {},
            config,
          }
        );
      });

      const [first, second] = await Promise.allSettled([
        http.get('/profile'),
        http.get('/profile'),
      ]);
      expect(first.status).toBe('rejected');
      expect(second.status).toBe('rejected');
      if (first.status !== 'rejected' || second.status !== 'rejected') {
        throw new Error('expected both rejected');
      }

      expect(first.reason).not.toBe(second.reason);
      first.reason.response.data.nested.v = 9;
      expect(second.reason.response.data.nested.v).toBe(1);
    });

    it('late joiner 更长 timeout 应延长 shared 物理超时', async () => {
      let underlyingAborted = false;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            underlyingAborted = true;
            reject(new axios.CanceledError('canceled'));
            return;
          }
          signal?.addEventListener?.(
            'abort',
            () => {
              underlyingAborted = true;
              reject(new axios.CanceledError('canceled'));
            },
            { once: true }
          );
        });
        return { status: 200, data: { ok: true }, config };
      });

      const short = http.get('/profile', { timeout: 40 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const long = http.get('/profile', { timeout: 120 });

      await expect(short).rejects.toMatchObject({ code: axios.AxiosError.ECONNABORTED });
      // 若 shared 仍按 40 计，这里 long 会一起挂；期望 long 能撑到自己的 120
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(underlyingAborted).toBe(false);

      await expect(long).rejects.toMatchObject({
        code: axios.AxiosError.ECONNABORTED,
        message: 'timeout of 120ms exceeded',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(underlyingAborted).toBe(true);
    });

    it('leader config 的 headers 会影响 joiner 实际网络请求（first-wins）', async () => {
      let seen: Array<string | undefined> = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        const value =
          (config.headers as any)?.['x-custom'] ?? config.headers?.get?.('x-custom') ?? undefined;
        seen.push(typeof value === 'string' ? value : value?.toString?.());
        return { status: 200, data: { header: seen[0] }, config };
      });

      const [first, second] = await Promise.all([
        http.get('/profile', { headers: { 'x-custom': 'leader' } }),
        http.get('/profile', { headers: { 'x-custom': 'joiner' } }),
      ]);

      expect(seen).toEqual(['leader']);
      expect(first.data.header).toBe('leader');
      expect(second.data.header).toBe('leader');
    });

    it('成功后取消不应再触发未处理 rejection', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: { ok: true },
        config,
      }));

      const controller = new AbortController();
      const promise = http.get('/profile', { signal: controller.signal });
      await expect(promise).resolves.toMatchObject({ data: { ok: true } });
      controller.abort();
      // 给微任务/取消监听一个机会暴露 unhandled rejection
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  });

  describe('dedupe 鉴权身份隔离', () => {
    it('不同 store token 的同 URL GET 不合并', async () => {
      let tokenCall = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => {
          tokenCall += 1;
          if (tokenCall === 1) {
            // 卡住第一次 prepare，确保第二次以不同 token 进入 dedupe key
            await new Promise((resolve) => setTimeout(resolve, 30));
            return 'token-a';
          }
          return 'token-b';
        },
        dedupePolicy: { enabled: true },
      });

      const auths: string[] = [];
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') },
          config,
        };
      });

      const firstPromise = http.get('/profile');
      await new Promise((resolve) => setTimeout(resolve, 5));
      const secondPromise = http.get('/profile');
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      expect(auths.sort()).toEqual(['Bearer token-a', 'Bearer token-b'].sort());
      expect([first.data.auth, second.data.auth].sort()).toEqual(
        ['Bearer token-a', 'Bearer token-b'].sort()
      );
    });

    it('显式 Authorization 与主会话 token 的同 URL GET 不合并', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'store-token',
        dedupePolicy: { enabled: true },
      });

      const auths: string[] = [];
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get('/profile'),
        http.get('/profile', {
          headers: { Authorization: 'Bearer explicit-token' },
        }),
      ]);

      expect(auths.sort()).toEqual(['Bearer explicit-token', 'Bearer store-token'].sort());
      expect([first.data.auth, second.data.auth].sort()).toEqual(
        ['Bearer explicit-token', 'Bearer store-token'].sort()
      );
    });

    it('显式空 Authorization 与主会话 token 的同 URL GET 不合并', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'store-token',
        dedupePolicy: { enabled: true },
      });

      const auths: string[] = [];
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') ?? '' },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        auths.push(getHeader(config.headers, 'Authorization') ?? '');
        return {
          status: 200,
          data: { auth: getHeader(config.headers, 'Authorization') ?? '' },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get('/profile'),
        http.get('/profile', {
          headers: { Authorization: '' },
        }),
      ]);

      expect(auths.sort()).toEqual(['', 'Bearer store-token'].sort());
      expect([first.data.auth, second.data.auth].sort()).toEqual(['', 'Bearer store-token'].sort());
    });
  });
});
