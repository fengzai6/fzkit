import { describe, expect, it, vi } from "vitest";
import "../test-utils/mock-axios";

import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from "../test-utils/mock-axios";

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

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        dedupePolicy: {
          enabled: true,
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
      release?.();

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
      expect(first.data).toBe(second.data);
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
        data: { ok: true, auth: config.headers?.Authorization },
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
  });
});
