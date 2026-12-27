import { createCredential } from '../../src/session';
import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  queueResponse,
  wait,
} from '../test-utils/http-test-server';

/**
 * 对抗测试：auth / refresh / token / headersProvider / 共享 Credential
 * 约束：只按 README + public 类型契约断言，不验证 in-flight GET 合并本身。
 */
describe('adversarial / auth-refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('token 注入边界', () => {
    it('自定义 accessTokenHeaderName + accessTokenPrefix 生效', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'raw-token' },
          refresh: () => null,
        }),
        accessTokenHeaderName: 'X-Access-Token',
        accessTokenPrefix: 'Token',
      });

      let headerValue = '';
      queueCustomHandler(async (config) => {
        headerValue = getHeader(config.headers, 'X-Access-Token') ?? '';
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');
      expect(headerValue).toBe('Token raw-token');
    });

    it('accessTokenPrefix 为空字符串时只注入裸 token', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'raw-token' },
          refresh: () => null,
        }),
        accessTokenPrefix: '',
      });

      let authorization = '';
      queueCustomHandler(async (config) => {
        authorization = getHeader(config.headers, 'Authorization') ?? '';
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');
      expect(authorization).toBe('raw-token');
    });

    it('getAccessToken 返回 { token: undefined } 时不注入 Authorization', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => ({ token: undefined }) as any },
          refresh: () => null,
        }),
      });

      let authorization: unknown = 'unset';
      queueCustomHandler(async (config) => {
        authorization = getHeader(config.headers, 'Authorization') ?? '';
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');
      expect(authorization === undefined || authorization === '').toBe(true);
    });

    it('调用方显式小写 authorization 不会被工厂覆盖', async () => {
      const getAccessToken = vi.fn(async () => 'store-token');
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
      });

      let authorization = '';
      queueCustomHandler(async (config) => {
        authorization = getHeader(config.headers, 'Authorization') ?? '';
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile', {
        headers: { authorization: 'Bearer explicit-lower' },
      });

      expect(authorization).toBe('Bearer explicit-lower');
      expect(getAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('skipRefreshUrls exact/prefix', () => {
    it('配置 /auth 时匹配 /auth 与 /auth/login，但不匹配子串伪命中', async () => {
      const onExpired = vi.fn(async () => {});

      // skip 路径：不触发 refresh
      const skipRefresh = vi.fn(async () => 'new-access');
      const skipOnly = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'old-access' },
          refresh: skipRefresh,
          onExpired,
        }),
        skipRefreshUrls: ['/auth'],
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      await expect(skipOnly.get('/auth')).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      await expect(skipOnly.get('/auth/login')).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });
      expect(skipRefresh).not.toHaveBeenCalled();
      expect(onExpired).not.toHaveBeenCalled();

      // 非 skip 路径：/user/auth-history、/authorization 应刷新
      for (const path of ['/user/auth-history', '/authorization'] as const) {
        const tokenStore = createTokenStore('old-access', 'old-refresh');
        const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
        const http = createHttpClient({
          axiosConfig: { baseURL: '/api' },
          credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
          skipRefreshUrls: ['/auth'],
        });

        let pathAttempt = 0;
        queueMatchedHandler(
          (config) => config.url === path && pathAttempt === 0,
          async () => {
            pathAttempt += 1;
            throw { status: 401, data: { message: 'unauthorized' } };
          }
        );
        queueMatchedHandler(
          (config) => config.url === '/auth/refresh',
          async (config) => ({
            status: 200,
            data: {
              accessToken: `new-for-${path}`,
              refreshToken: 'new-refresh',
            },
            config,
          })
        );
        queueMatchedHandler(
          (config) => config.url === path && pathAttempt === 1,
          async (config) => {
            pathAttempt += 1;
            return {
              status: 200,
              data: {
                ok: true,
                path: config.url,
                auth: getHeader(config.headers, 'Authorization'),
              },
              config,
            };
          }
        );

        await expect(http.get(path)).resolves.toMatchObject({
          data: {
            ok: true,
            path,
            auth: `Bearer new-for-${path}`,
          },
        });
        expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      }
    });

    it('skipRefreshUrls 不应被 query string 破坏 prefix 语义', async () => {
      const refreshAccessToken = vi.fn(async () => 'new-access');
      const onExpired = vi.fn(async () => {});
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'old-access' },
          refresh: refreshAccessToken,
          onExpired,
        }),
        skipRefreshUrls: ['/auth'],
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      await expect(http.get('/auth/login', { params: { next: '/home' } })).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });

      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(onExpired).not.toHaveBeenCalled();
    });
  });

  describe('refresh 返回值与失败语义', () => {
    it("refresh 返回 { token: '' } 视为鉴权失败，触发 onExpired", async () => {
      const onExpired = vi.fn(async () => {});
      const onError = vi.fn();
      const refreshAccessToken = vi.fn(async () => ({ token: '' }) as any);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'old-access' as any },
          refresh: refreshAccessToken,
          onExpired,
        }),
        onError,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Credential expired',
      });

      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(onExpired).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Credential expired',
        }),
        { type: 'refresh' }
      );
    });

    it('refresh 返回 { token: null } 视为鉴权失败', async () => {
      const onExpired = vi.fn(async () => {});
      const refreshAccessToken = vi.fn(async () => ({ token: null }) as any);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'old-access' },
          refresh: refreshAccessToken,
          onExpired,
        }),
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Credential expired',
      });
      expect(onExpired).toHaveBeenCalledTimes(1);
    });
  });

  describe('headersProvider 与 refresh 交互', () => {
    it('headersProvider 抛错会失败当前请求，且不应静默吞掉', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
        headersProvider: () => {
          throw new Error('headers provider boom');
        },
      });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'headers provider boom',
      });
    });

    it('headersProvider 异步抛错会失败当前请求', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
        headersProvider: async () => {
          await wait(5);
          throw new Error('async headers boom');
        },
      });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'async headers boom',
      });
    });

    it('headersProvider 返回空字符串 Authorization 会被忽略，仍读 store token', async () => {
      const getAccessToken = vi.fn(async () => 'store-token');
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
        headersProvider: () => ({
          Authorization: '',
          'x-trace-id': 'trace-ignore-auth',
        }),
      });

      let headers: Record<string, string> = {};
      queueCustomHandler(async (config) => {
        headers = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-trace-id': getHeader(config.headers, 'x-trace-id') ?? '',
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');
      expect(headers).toEqual({
        Authorization: 'Bearer store-token',
        'x-trace-id': 'trace-ignore-auth',
      });
      expect(getAccessToken).toHaveBeenCalled();
    });

    it('refresh 重试时 headersProvider 非 Authorization 头仍会刷新，且新 token 优先', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      let providerCalls = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: tokenStore,
          refresh: createRefreshAccessToken(tokenStore),
        }),
        headersProvider: () => {
          providerCalls += 1;
          return {
            Authorization: 'Bearer old-access',
            'x-request-id': `rid-${providerCalls}`,
          };
        },
      });

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });

      let retried: Record<string, string> = {};
      queueCustomHandler(async (config) => {
        retried = {
          Authorization: getHeader(config.headers, 'Authorization') ?? '',
          'x-request-id': String(
            getHeader(config.headers, 'x-request-id') ??
              (config.headers as any)?.['x-request-id'] ??
              ''
          ),
        };
        return { status: 200, data: { ok: true }, config };
      });

      await http.get('/profile');
      expect(providerCalls).toBe(2);
      expect(retried).toEqual({
        Authorization: 'Bearer new-access',
        'x-request-id': 'rid-2',
      });
    });
  });

  describe('并发 refresh 与共享 Credential', () => {
    it('三个不同 URL 同时 401 时只 refresh 一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
      });

      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { path: config.url },
        config,
      }));
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { path: config.url },
        config,
      }));
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { path: config.url },
        config,
      }));

      const results = await Promise.all([http.get('/a'), http.get('/b'), http.get('/c')]);

      expect(results.map((item) => item.data)).toEqual([
        { path: '/a' },
        { path: '/b' },
        { path: '/c' },
      ]);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    it('新请求使用最新快照被拒绝时可以再次续期', async () => {
      vi.useFakeTimers();
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
      });

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });
      queueCustomHandler(async () => ({ status: 200, data: { ok: 1 } }));
      await http.get('/first');

      await vi.advanceTimersByTimeAsync(3_000);

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'newer-access', refreshToken: 'newer-refresh' },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { auth: getHeader(config.headers, 'Authorization') },
        config,
      }));
      const second = await http.get('/second');
      expect(second.data).toEqual({ auth: 'Bearer newer-access' });
      expect(refreshAccessToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('单 client 并发鉴权失败收尾', () => {
    it('并发 401 只通知一次失效，按请求分别报告错误', async () => {
      const refreshAccessToken = vi.fn(async () => {
        const err = new axios.AxiosError('refresh unauthorized');
        err.response = {
          status: 401,
          data: { message: 'expired' },
          statusText: 'Unauthorized',
          headers: {},
          config: {} as any,
        };
        throw err;
      });
      const onExpired = vi.fn(async () => {});
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => 'old' },
          refresh: refreshAccessToken,
          onExpired,
          isExpired: (error) => axios.isAxiosError(error) && error.response?.status === 401,
        }),
        onError,
      });

      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });

      const results = await Promise.allSettled([http.get('/a'), http.get('/b'), http.get('/c')]);
      expect(results.every((item) => item.status === 'rejected')).toBe(true);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(onExpired).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(3);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'refresh unauthorized',
        }),
        { type: 'refresh' }
      );
      // waiter 错误实例隔离
      const reasons = results.map((r) => (r.status === 'rejected' ? r.reason : null));
      expect(new Set(reasons).size).toBe(3);
    });
  });

  describe('更多 auth 交叉探针', () => {
    it('shouldRefreshByResponse 与 onBusinessResponse(Error) 同时命中时，refresh 优先于业务 Error', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const onBusinessResponse = vi.fn((response) => {
        const data = response.data as { code?: number };
        if (data.code === 40101) return new Error('should not win over refresh');
        if (data.code === 0) return;
        return new Error(`unexpected:${JSON.stringify(data)}`);
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
        shouldRefreshByResponse: (response) => {
          const data = response.data as { code?: number };
          return data.code === 40101;
        },
        onBusinessResponse,
      });

      queueResponse({ status: 200, data: { code: 40101, message: 'expired' } });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });
      queueResponse({ status: 200, data: { code: 0, ok: true } });

      await expect(http.get('/profile')).resolves.toMatchObject({
        data: { code: 0, ok: true },
      });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      // 触发 refresh 的中间响应不应先被业务 Error 打断
      expect(
        onBusinessResponse.mock.calls.some((call) => {
          const data = call[0]?.data as { code?: number };
          return data?.code === 40101;
        })
      ).toBe(false);
    });
  });

  describe('getAccessToken 异常', () => {
    it('getAccessToken 抛错时请求失败，且错误可被 onError(request) 观察到', async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: {
            read: async () => {
              throw new Error('token store unavailable');
            },
          },
          refresh: () => null,
        }),
        onError,
      });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'token store unavailable',
      });
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'token store unavailable' }),
        { type: 'request' }
      );
    });
  });
});
