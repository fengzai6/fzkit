import axios from "axios";
import { describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  queueResponse,
} from "../test-utils/http-test-server";

describe('createHttpClient / retry', () => {
  describe('retryPolicy', () => {
    it('5xx 错误时会重试指定次数', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0, // 测试时不延迟
        },
      });

      // 前 2 次失败，第 3 次成功（初始 + 2 次重试）
      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueResponse({ status: 200, data: { ok: true } });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
    });

    it('超过最大重试次数后会抛出错误', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      // 2 次失败（初始 + 1 次重试）
      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueAxiosError({ status: 500, data: { message: 'server error' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Request failed',
      });
    });

    it('4xx 错误（非 401）不会重试', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 400, data: { message: 'bad request' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Request failed',
      });
    });

    it('未配置 retryPolicy 时不会重试', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
      });

      queueAxiosError({ status: 500, data: { message: 'server error' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Request failed',
      });
    });

    it('自定义 shouldRetry 可以控制重试条件', async () => {
      const shouldRetry = vi.fn((_error, retryCount) => retryCount < 1);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 3,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueResponse({ status: 200, data: { ok: true } });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
      expect(shouldRetry).toHaveBeenCalled();
    });

    it('网络错误（无 response）时默认会重试', async () => {
      vi.useFakeTimers();

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 1,
        },
      });

      queueMatchedHandler(
        (config) => config.url === '/profile' && !(config as any).__retryCount,
        async (config) => {
          const error = Object.assign(new Error('Network Error'), {
            config,
            isAxiosError: true,
          });
          throw error;
        }
      );

      queueMatchedHandler(
        (config) => config.url === '/profile' && (config as any).__retryCount === 1,
        async (config) => ({
          status: 200,
          data: { ok: true },
          config,
        })
      );

      const responsePromise = http.get('/profile');
      await vi.advanceTimersByTimeAsync(2000);
      const response = await responsePromise;

      expect(response.data).toEqual({ ok: true });

      vi.useRealTimers();
    });

    it('用户取消（CanceledError）不会触发通用重试', async () => {
      let attempt = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        attempt += 1;
        const error = new axios.CanceledError('canceled');
        error.config = config;
        throw error;
      });

      await expect(http.get('/profile')).rejects.toMatchObject({
        code: 'ERR_CANCELED',
      });
      expect(attempt).toBe(1);
    });
  });

  describe('401 与通用重试顺序', () => {
    it('自定义 shouldRetry 返回 true 时，401 仍优先走 refresh 而不是通用重试', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const shouldRetry = vi.fn(() => true);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        retryPolicy: {
          maxRetries: 2,
          shouldRetry,
          retryDelay: () => 0,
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
        data: { ok: true },
        config,
      }));

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(shouldRetry).not.toHaveBeenCalled();
    });

    it('5xx 仍按 retryPolicy 重试', async () => {
      const shouldRetry = vi.fn(() => true);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
        retryPolicy: {
          maxRetries: 1,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 500, data: { message: 'server error' } });
      queueResponse({ status: 200, data: { ok: true } });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ ok: true });
      expect(shouldRetry).toHaveBeenCalledTimes(1);
    });
  });
});
