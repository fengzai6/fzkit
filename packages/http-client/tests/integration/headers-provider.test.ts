import { describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from "../test-utils/http-test-server";

describe('createHttpClient / headersProvider', () => {
  describe('headersProvider', () => {
    it('同步 headersProvider 注入的 headers 会合并到请求中', async () => {
      const tokenStore = createTokenStore('test-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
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
          Authorization: getHeader(config.headers, 'Authorization') ?? "",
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
        getAccessToken: tokenStore.getAccessToken,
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
          Authorization: getHeader(config.headers, 'Authorization') ?? "",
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

    it('headersProvider 返回的 Authorization 会覆盖默认注入的 token', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        headersProvider: () => ({
          Authorization: 'Bearer custom-token',
        }),
      });

      let receivedAuthorization = '';

      queueCustomHandler(async (config) => {
        receivedAuthorization = getHeader(config.headers, 'Authorization') ?? "";
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedAuthorization).toBe('Bearer custom-token');
      expect(tokenStore.getAccessToken).not.toHaveBeenCalled();
    });

    it('headersProvider 返回小写 authorization 时不会再读取本地 token', async () => {
      const tokenStore = createTokenStore('default-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        headersProvider: () => ({
          authorization: 'Bearer custom-token',
        }),
      });

      let receivedAuthorization: unknown;

      queueCustomHandler(async (config) => {
        receivedAuthorization = getHeader(config.headers, 'Authorization') ?? config.headers?.authorization;
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');

      expect(receivedAuthorization).toBe('Bearer custom-token');
      expect(tokenStore.getAccessToken).not.toHaveBeenCalled();
    });

    it('未配置 headersProvider 时行为不变', async () => {
      const tokenStore = createTokenStore('test-token', 'test-refresh');

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? "",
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
        getAccessToken: tokenStore.getAccessToken,
        headersProvider: () => ({
          'x-trace-id': 'trace-from-provider',
        }),
      });

      let receivedHeaders: Record<string, string> = {};

      queueCustomHandler(async (config) => {
        receivedHeaders = {
          Authorization: getHeader(config.headers, 'Authorization') ?? "",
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
      expect(tokenStore.getAccessToken).not.toHaveBeenCalled();
    });

    it('刷新后重试仍会执行 headersProvider', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      let providerCallCount = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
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
          Authorization: getHeader(config.headers, 'Authorization') ?? "",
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

    it('刷新后重试时 headersProvider 返回的旧 Authorization 不会覆盖新 token', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        // 模拟 store 尚未更新时 headersProvider 仍返回旧 Authorization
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
          'x-trace-id': config.headers?.['x-trace-id'],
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
  });
});
