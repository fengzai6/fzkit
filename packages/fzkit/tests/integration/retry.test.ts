import { createCredential } from '../../src/session';
import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  queueResponse,
} from '../test-utils/http-test-server';

describe('createHttpClient / retry', () => {
  describe('retryPolicy', () => {
    it.each([{ method: 'get' }, { data: undefined }, { url: '/other' }])(
      '复制配置改写 %j 后不按错误配置重发原请求',
      async (changes) => {
        let attempts = 0;
        const shouldRetry = vi.fn(() => true);
        const http = createHttpClient({
          axiosConfig: {
            adapter: async (request) => {
              attempts++;
              const config = { ...request, ...changes };
              throw new axios.AxiosError('unavailable', 'ERR_BAD_RESPONSE', config, null, {
                config,
                status: 503,
                statusText: 'Unavailable',
                headers: {},
                data: null,
              });
            },
          },
          retryPolicy: { maxRetries: 1, shouldRetry, retryDelay: () => 0 },
        });
        await expect(http.post('/orders', 'body')).rejects.toMatchObject({
          response: { status: 503 },
        });
        expect(attempts).toBe(1);
        expect(shouldRetry).not.toHaveBeenCalled();
      }
    );

    it('业务适配器复制配置后，503 仍按策略重试', async () => {
      let attempts = 0;
      const http = createHttpClient({
        axiosConfig: {
          adapter: async (request) => {
            const config = { ...request };
            attempts++;
            const response = { config, headers: {}, statusText: '', data: 'ok', status: 200 };
            if (attempts === 1) {
              throw new axios.AxiosError('unavailable', 'ERR_BAD_RESPONSE', config, null, {
                ...response,
                status: 503,
              });
            }
            return response;
          },
        },
        retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
      });
      await expect(http.get('/orders')).resolves.toMatchObject({ data: 'ok' });
      expect(attempts).toBe(2);
    });

    it('5xx 错误时会重试指定次数', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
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
        retryPolicy: {
          maxRetries: 1,
        },
      });

      let profileAttempt = 0;
      queueMatchedHandler(
        (config) => config.url === '/profile' && profileAttempt === 0,
        async (config) => {
          profileAttempt += 1;
          const error = Object.assign(new Error('Network Error'), {
            config,
            isAxiosError: true,
          });
          throw error;
        }
      );

      queueMatchedHandler(
        (config) => config.url === '/profile' && profileAttempt === 1,
        async (config) => {
          profileAttempt += 1;
          return {
            status: 200,
            data: { ok: true },
            config,
          };
        }
      );

      const responsePromise = http.get('/profile');
      await vi.advanceTimersByTimeAsync(2000);
      const response = await responsePromise;

      expect(response.data).toEqual({ ok: true });

      vi.useRealTimers();
    });

    it('并发 refresh 完成后，5xx 重试会使用最新 token', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      let notifySlowRequestStarted: (() => void) | undefined;
      let releaseSlowRequest: (() => void) | undefined;
      const slowRequestStarted = new Promise<void>((resolve) => {
        notifySlowRequestStarted = resolve;
      });
      const waitForRefresh = new Promise<void>((resolve) => {
        releaseSlowRequest = resolve;
      });
      const slowRequestAuthorizations: string[] = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      let slowAttempt = 0;
      let triggerAttempt = 0;
      queueMatchedHandler(
        (config) => config.url === '/slow' && slowAttempt === 0,
        async (config) => {
          slowAttempt += 1;
          slowRequestAuthorizations.push(getHeader(config.headers, 'Authorization') ?? '');
          notifySlowRequestStarted?.();
          await waitForRefresh;
          throw { status: 500, data: { message: 'server error' } };
        }
      );
      queueMatchedHandler(
        (config) => config.url === '/refresh-trigger' && triggerAttempt === 0,
        async () => {
          triggerAttempt += 1;
          throw { status: 401, data: { message: 'unauthorized' } };
        }
      );
      queueMatchedHandler(
        (config) => config.url === '/auth/refresh',
        async (config) => ({
          status: 200,
          data: {
            accessToken: 'new-access',
            refreshToken: 'new-refresh',
          },
          config,
        })
      );
      queueMatchedHandler(
        (config) => config.url === '/refresh-trigger' && triggerAttempt === 1,
        async (config) => {
          triggerAttempt += 1;
          return { status: 200, data: { ok: true }, config };
        }
      );
      queueMatchedHandler(
        (config) => config.url === '/slow' && slowAttempt === 1,
        async (config) => {
          slowAttempt += 1;
          slowRequestAuthorizations.push(getHeader(config.headers, 'Authorization') ?? '');
          return { status: 200, data: { ok: true }, config };
        }
      );

      const slowRequest = http.get('/slow');
      await slowRequestStarted;
      await http.get('/refresh-trigger');
      releaseSlowRequest?.();

      await expect(slowRequest).resolves.toMatchObject({ data: { ok: true } });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(slowRequestAuthorizations).toEqual(['Bearer old-access', 'Bearer new-access']);
    });

    it('显式 Authorization 在 5xx 重试时保持不变', async () => {
      const getAccessToken = vi.fn(async () => 'store-token');
      const authorizations: string[] = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        throw { status: 500, data: { message: 'server error' } };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile', {
        headers: { Authorization: 'Bearer explicit-token' },
      });

      expect(authorizations).toEqual(['Bearer explicit-token', 'Bearer explicit-token']);
      expect(getAccessToken).not.toHaveBeenCalled();
    });

    it('5xx 重试后收到旧快照的 401：忽略 provider 鉴权头，复用新快照', async () => {
      const refresh = vi.fn(async () => 'store-token-v2');
      const credential = createCredential({ store: { read: () => 'store-token' }, refresh });
      const authorizations: string[] = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential,
        headersProvider: async () => ({
          Authorization: 'Bearer provider-token',
          'x-trace-id': 'trace-retry',
        }),
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        throw { status: 500 };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        await credential.refresh();
        throw { status: 401 };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get('/profile')).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(refresh).toHaveBeenCalledOnce();
      expect(authorizations).toEqual([
        'Bearer store-token',
        'Bearer store-token',
        'Bearer store-token-v2',
      ]);
    });

    it('请求级显式空 Authorization 在 5xx 重试后遇 401 仍保持匿名意图', async () => {
      const refreshAccessToken = vi.fn(async () => 'new-token');
      const authorizations: string[] = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'store-token' },
          refresh: refreshAccessToken,
        }),
        headersProvider: async () => ({
          Authorization: 'Bearer provider-token',
        }),
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        throw { status: 500 };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        throw { status: 401 };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, 'Authorization') ?? '');
        return { status: 200, data: { ok: true }, config };
      });

      await expect(
        http.get('/profile', {
          headers: { Authorization: '' },
        })
      ).rejects.toMatchObject({
        response: { status: 401 },
      });
      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(authorizations).toEqual(['', '']);
    });

    it('用户取消（CanceledError）不会触发通用重试', async () => {
      let attempt = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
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
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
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
