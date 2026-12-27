import { createCredential } from '../../src/session';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from '../test-utils/http-test-server';

describe('createHttpClient / headersProvider', () => {
  describe('headersProvider', () => {
    it.each([
      ['Authorization', 'Bearer partner'],
      ['Authorization', ''],
      ['X-Token', 'partner'],
    ])('忽略带空白的动态鉴权头，保留显式 %s=%s', async (name, value) => {
      const http = createHttpClient({
        accessTokenHeaderName: name,
        headersProvider: () => ({ [` ${name.toLowerCase()} `]: 'provider' }),
      });
      queueCustomHandler(async (config) => ({ data: getHeader(config.headers, name) }));
      const result = await http.get('/partner', { headers: { [name]: value } });
      expect(result.data).toBe(value);
    });

    it('同步 headersProvider 注入的 headers 会合并到请求中', async () => {
      const tokenStore = createTokenStore('test-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: () => ({
          'x-trace-id': 'trace-123',
          'x-request-id': 'req-456',
        }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          'x-trace-id': config.headers?.['x-trace-id'],
          'x-request-id': config.headers?.['x-request-id'],
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedHeaders).toEqual({
        'x-trace-id': 'trace-123',
        'x-request-id': 'req-456',
        Authorization: 'Bearer test-token',
      });
    });

    it('异步 headersProvider 注入的 headers 会合并到请求中', async () => {
      const tokenStore = createTokenStore('test-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: async () => {
          // 模拟异步获取（如从 store 读取）
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            'x-tenant-id': 'tenant-789',
            'x-region': 'cn-east',
          };
        },
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          'x-tenant-id': config.headers?.['x-tenant-id'],
          'x-region': config.headers?.['x-region'],
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedHeaders).toEqual({
        'x-tenant-id': 'tenant-789',
        'x-region': 'cn-east',
        Authorization: 'Bearer test-token',
      });
    });

    it('headersProvider 返回的 Authorization 会被忽略，仍注入 store token', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: () => ({
          Authorization: 'Bearer custom-token',
          'x-trace-id': 'trace-1',
        }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': getHeader(config.headers, 'x-trace-id') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedHeaders).toEqual({
        Authorization: 'Bearer default-token',
        'x-trace-id': 'trace-1',
      });
      expect(tokenStore.read).toHaveBeenCalled();
    });

    it('headersProvider 返回小写 authorization 会被忽略，仍注入 store token', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: () => ({
          authorization: 'Bearer custom-token',
          'x-trace-id': 'trace-2',
        }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': getHeader(config.headers, 'x-trace-id') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedHeaders).toEqual({
        Authorization: 'Bearer default-token',
        'x-trace-id': 'trace-2',
      });
      expect(tokenStore.read).toHaveBeenCalled();
    });

    it('未配置 headersProvider 时行为不变', async () => {
      const tokenStore = createTokenStore('test-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': config.headers?.['x-trace-id'],
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedHeaders).toEqual({
        Authorization: 'Bearer test-token',
        'x-trace-id': undefined,
      });
    });

    it('请求已预置 Authorization 时仍会执行 headersProvider', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: () => ({
          'x-trace-id': 'trace-from-provider',
        }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': config.headers?.['x-trace-id'],
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile', {
        headers: {
          Authorization: 'Bearer explicit-token',
        },
      });

      expect(receivedHeaders).toEqual({
        Authorization: 'Bearer explicit-token',
        'x-trace-id': 'trace-from-provider',
      });
      expect(tokenStore.read).not.toHaveBeenCalled();
    });

    it('刷新后重试仍会执行 headersProvider', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      let providerCallCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
        headersProvider: () => {
          providerCallCount += 1;
          return {
            'x-trace-id': `trace-${providerCallCount}`,
          };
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

      let retriedHeaders: Record<string, string> = {};
      queueCustomHandler(async (config) => {
        retriedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': config.headers?.['x-trace-id'],
        };
        return { status: 200, data: { ok: true }, config };
      });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(providerCallCount).toBe(2);
      expect(retriedHeaders).toEqual({
        Authorization: 'Bearer new-access',
        'x-trace-id': 'trace-2',
      });
    });

    it('刷新后重试时 headersProvider 返回的鉴权 header 仍被忽略，新 token 生效', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
        headersProvider: () => ({
          Authorization: 'Bearer old-access',
          'x-trace-id': 'trace-after-refresh',
        }),
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      queueResponse({
        status: 200,
        data: {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
        },
      });

      let retriedHeaders: Record<string, string> = {};
      queueCustomHandler(async (config) => {
        retriedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': getHeader(config.headers, 'x-trace-id') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(retriedHeaders).toEqual({
        Authorization: 'Bearer new-access',
        'x-trace-id': 'trace-after-refresh',
      });
    });

    it('请求级显式 Authorization 优先，headersProvider 鉴权 header 被忽略', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: () => null }),
        headersProvider: () => ({
          Authorization: 'Bearer provider-token',
          'x-trace-id': 'trace-explicit',
        }),
      });

      let receivedHeaders: Record<string, string> = {};
      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': getHeader(config.headers, 'x-trace-id') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile', {
        headers: { Authorization: 'Bearer explicit-token' },
      });

      expect(receivedHeaders).toEqual({
        Authorization: 'Bearer explicit-token',
        'x-trace-id': 'trace-explicit',
      });
    });
  });
});
