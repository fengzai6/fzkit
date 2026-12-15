import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient, TokenRefreshManager } from '../../src/http-client';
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
 * 对抗测试：auth / refresh / token / headersProvider / 共享 manager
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
        getAccessToken: async () => 'raw-token',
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
        getAccessToken: async () => 'raw-token',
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
        getAccessToken: async () => ({ token: undefined }) as any,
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
        getAccessToken,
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
      const onAuthFailure = vi.fn(async () => {});

      // skip 路径：不触发 refresh
      const skipRefresh = vi.fn(async () => 'new-access');
      const skipOnly = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken: skipRefresh,
        onAuthFailure,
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
      expect(onAuthFailure).not.toHaveBeenCalled();

      // 非 skip 路径：/user/auth-history、/authorization 应刷新
      // 使用独立 client + refreshCooldownMs:0，避免冷却影响后续断言
      for (const path of ['/user/auth-history', '/authorization'] as const) {
        const tokenStore = createTokenStore('old-access', 'old-refresh');
        const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
        const http = createHttpClient({
          axiosConfig: { baseURL: '/api' },
          getAccessToken: tokenStore.getAccessToken,
          refreshAccessToken,
          skipRefreshUrls: ['/auth'],
          refreshCooldownMs: 0,
        });

        queueMatchedHandler(
          (config) => config.url === path && !(config as any).__authRetried,
          async () => {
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
          (config) => config.url === path && !!(config as any).__authRetried,
          async (config) => ({
            status: 200,
            data: {
              ok: true,
              path: config.url,
              auth: getHeader(config.headers, 'Authorization'),
            },
            config,
          })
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
      const onAuthFailure = vi.fn(async () => {});
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken,
        onAuthFailure,
        skipRefreshUrls: ['/auth'],
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
      await expect(http.get('/auth/login', { params: { next: '/home' } })).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });

      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(onAuthFailure).not.toHaveBeenCalled();
    });
  });

  describe('refresh 返回值与失败语义', () => {
    it("refresh 返回 { token: '' } 视为鉴权失败，触发 onAuthFailure", async () => {
      const onAuthFailure = vi.fn(async () => {});
      const onError = vi.fn();
      const refreshAccessToken = vi.fn(async () => ({ token: '' }) as any);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access' as any,
        refreshAccessToken,
        onAuthFailure,
        onError,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Refresh token is invalid or expired',
      });

      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(onAuthFailure).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Refresh token is invalid or expired',
        }),
        { type: 'refresh' }
      );
    });

    it('refresh 返回 { token: null } 视为鉴权失败', async () => {
      const onAuthFailure = vi.fn(async () => {});
      const refreshAccessToken = vi.fn(async () => ({ token: null }) as any);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken,
        onAuthFailure,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Refresh token is invalid or expired',
      });
      expect(onAuthFailure).toHaveBeenCalledTimes(1);
    });

    it('errorMessages 可覆盖 refreshTokenExpired 文案', async () => {
      const onAuthFailure = vi.fn(async () => {});

      const httpEmpty = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken: async () => '',
        onAuthFailure,
        errorMessages: {
          refreshTokenExpired: '刷新令牌已失效',
          loginExpired: '会话已过期',
        },
      });
      queueAxiosError({ status: 401 });
      await expect(httpEmpty.get('/profile')).rejects.toMatchObject({
        message: '刷新令牌已失效',
      });

      // 刷新成功但业务仍 401 时，不再走 loginExpired；透传原始 401
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const httpRetryRejected = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken: createRefreshAccessToken(tokenStore),
        onAuthFailure,
        errorMessages: {
          refreshTokenExpired: '刷新令牌已失效',
          loginExpired: '会话已过期',
        },
      });
      queueAxiosError({ status: 401 });
      queueResponse({ status: 200, data: { accessToken: 'new-access' } });
      queueAxiosError({ status: 401, data: { message: 'still unauthorized' } });
      await expect(httpRetryRejected.get('/profile')).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401, data: { message: 'still unauthorized' } },
      });
      expect(onAuthFailure).toHaveBeenCalledTimes(1); // 仅 empty-token 那次
    });

    it('自定义 unauthorizedStatusCode 时，refresh 返回同状态码才算鉴权失败', async () => {
      const onAuthFailure = vi.fn(async () => {});
      const onError = vi.fn();
      const refreshAccessToken = vi.fn(createRefreshAccessToken(createTokenStore('a', 'r')));

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken,
        unauthorizedStatusCode: 498,
        onAuthFailure,
        onError,
      });

      queueAxiosError({ status: 498, data: { message: 'token expired' } });
      queueAxiosError({ status: 401, data: { message: 'refresh rejected' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });
      expect(onAuthFailure).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[1]).toEqual({ type: 'refresh' });
      const refreshError = onError.mock.calls[0]?.[0] as {
        isAxiosError?: boolean;
        response?: { status?: number };
      };
      expect(refreshError?.isAxiosError).toBe(true);
      expect(refreshError?.response?.status).toBe(401);

      const onAuthFailure2 = vi.fn(async () => {});
      const http2 = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old-access',
        refreshAccessToken: async () => {
          const err = new axios.AxiosError('refresh 498');
          err.response = {
            status: 498,
            data: { message: 'expired' },
            statusText: 'Token Expired',
            headers: {},
            config: {} as any,
          };
          throw err;
        },
        unauthorizedStatusCode: 498,
        onAuthFailure: onAuthFailure2,
      });
      queueAxiosError({ status: 498 });
      await expect(http2.get('/profile')).rejects.toMatchObject({
        message: 'Refresh token is invalid or expired',
      });
      expect(onAuthFailure2).toHaveBeenCalledTimes(1);
    });
  });

  describe('headersProvider 与 refresh 交互', () => {
    it('headersProvider 抛错会失败当前请求，且不应静默吞掉', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'token',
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
        getAccessToken: async () => 'token',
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
        getAccessToken,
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
      // store 与 provider 初始 token 一致，避免先走 store 直重试；直接 401 -> refresh -> 重放
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      let providerCalls = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken: createRefreshAccessToken(tokenStore),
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

  describe('并发 refresh 与共享 manager', () => {
    it('三个不同 URL 同时 401 时只 refresh 一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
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

    it('共享 TokenRefreshManager 的两个 client 并发 401 只 refresh 一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const shared = new TokenRefreshManager(15_000);

      const http1 = createHttpClient({
        axiosConfig: { baseURL: '/api1' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
      });
      const http2 = createHttpClient({
        axiosConfig: { baseURL: '/api2' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
      });

      let releaseRefresh!: () => void;
      const holdRefresh = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });

      queueMatchedHandler(
        (config) => config.url === '/left' && !(config as any).__authRetried,
        async () => {
          throw { status: 401, data: { message: 'unauthorized' } };
        }
      );
      queueMatchedHandler(
        (config) => config.url === '/right' && !(config as any).__authRetried,
        async () => {
          throw { status: 401, data: { message: 'unauthorized' } };
        }
      );
      queueMatchedHandler(
        (config) => config.url === '/auth/refresh',
        async (config) => {
          notifyStarted();
          await holdRefresh;
          return {
            status: 200,
            data: { accessToken: 'shared-new', refreshToken: 'shared-refresh' },
            config,
          };
        }
      );
      const isAuthReplay = (config: any) => !!(config.__authRetried || config.__authStoreRetried);

      queueMatchedHandler(
        (config) => config.url === '/left' && isAuthReplay(config),
        async (config) => ({
          status: 200,
          data: {
            side: 'left',
            auth: getHeader(config.headers, 'Authorization'),
          },
          config,
        })
      );
      queueMatchedHandler(
        (config) => config.url === '/right' && isAuthReplay(config),
        async (config) => ({
          status: 200,
          data: {
            side: 'right',
            auth: getHeader(config.headers, 'Authorization'),
          },
          config,
        })
      );

      const p1 = http1.get('/left');
      await started;
      const p2 = http2.get('/right');
      releaseRefresh();

      const [left, right] = await Promise.all([p1, p2]);
      expect(left.data).toEqual({
        side: 'left',
        auth: 'Bearer shared-new',
      });
      expect(right.data).toEqual({
        side: 'right',
        auth: 'Bearer shared-new',
      });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    it('共享 manager 下 refresh 鉴权失败时，onAuthFailure 按事务只触发一次', async () => {
      // 契约：共享 manager 表示同一鉴权域；一次合并 refresh 失败
      // 只执行一次 onAuthFailure，避免重复登出。所有 waiter 分别 reject。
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
      const shared = new TokenRefreshManager(15_000);
      const onAuthFailure1 = vi.fn(async () => {});
      const onAuthFailure2 = vi.fn(async () => {});

      const http1 = createHttpClient({
        axiosConfig: { baseURL: '/api1' },
        getAccessToken: async () => 'old',
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
        onAuthFailure: onAuthFailure1,
      });
      const http2 = createHttpClient({
        axiosConfig: { baseURL: '/api2' },
        getAccessToken: async () => 'old',
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
        onAuthFailure: onAuthFailure2,
      });

      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });

      const results = await Promise.allSettled([http1.get('/a'), http2.get('/b')]);

      expect(results.every((item) => item.status === 'rejected')).toBe(true);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);

      for (const result of results) {
        if (result.status !== 'rejected') {
          throw new Error('expected rejected');
        }
        expect(result.reason).toMatchObject({
          message: 'Refresh token is invalid or expired',
        });
      }
      if (results[0]?.status === 'rejected' && results[1]?.status === 'rejected') {
        expect(results[0].reason).not.toBe(results[1].reason);
      }

      const totalAuthFailures = onAuthFailure1.mock.calls.length + onAuthFailure2.mock.calls.length;
      expect(totalAuthFailures).toBe(1);
    });

    it('冷却期内最新刷新 token 401 时允许再刷新一次', async () => {
      vi.useFakeTimers();
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshCooldownMs: 15_000,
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

  describe('主动刷新旁路', () => {
    it('主动刷新返回空 token 时触发 onAuthFailure，但不影响当前请求成功', async () => {
      const getAccessToken = vi.fn(async () => ({
        token: 'valid-token',
        expiresAt: Date.now() + 30_000,
      }));
      const refreshAccessToken = vi.fn(async () => ({
        token: '',
        expiresAt: Date.now() + 3_600_000,
      }));
      const onAuthFailure = vi.fn(async () => {});
      const onError = vi.fn();

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken,
        refreshAccessToken,
        refreshBufferMs: 60_000,
        onAuthFailure,
        onError,
      });

      queueCustomHandler(async (config) => {
        expect(getHeader(config.headers, 'Authorization')).toBe('Bearer valid-token');
        return { status: 200, data: { ok: true }, config };
      });

      const response = await http.get('/profile');
      expect(response.data).toEqual({ ok: true });

      await vi.waitFor(() => {
        expect(refreshAccessToken).toHaveBeenCalledTimes(1);
        expect(onAuthFailure).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
      });
    });

    it('主动刷新网络失败不触发 onAuthFailure，也不影响当前请求', async () => {
      const getAccessToken = vi.fn(async () => ({
        token: 'valid-token',
        expiresAt: Date.now() + 30_000,
      }));
      const refreshAccessToken = vi.fn(async () => {
        throw new axios.AxiosError('network down');
      });
      const onAuthFailure = vi.fn(async () => {});
      const onError = vi.fn();

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken,
        refreshAccessToken,
        refreshBufferMs: 60_000,
        onAuthFailure,
        onError,
      });

      queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));
      const response = await http.get('/profile');
      expect(response.data).toEqual({ ok: true });

      await vi.waitFor(() => {
        expect(onError).toHaveBeenCalled();
      });
      expect(onAuthFailure).not.toHaveBeenCalled();
    });
  });

  describe('共享冷却与多 client 语义', () => {
    it('共享 manager 的冷却状态对两个 client 生效', async () => {
      vi.useFakeTimers();
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const shared = new TokenRefreshManager(15_000);

      const http1 = createHttpClient({
        axiosConfig: { baseURL: '/api1' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
      });
      const http2 = createHttpClient({
        axiosConfig: { baseURL: '/api2' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
      });

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });
      queueCustomHandler(async () => ({ status: 200, data: { ok: 1 } }));
      await http1.get('/first');

      await vi.advanceTimersByTimeAsync(2_000);

      // client2 在冷却期内用最新刷新 token 401，应受控再刷新一次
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
      const second = await http2.get('/second');
      expect(second.data).toEqual({ auth: 'Bearer newer-access' });
      expect(refreshAccessToken).toHaveBeenCalledTimes(2);
    });

    it('共享 manager 下 refresh 网络失败时两边都不 onAuthFailure', async () => {
      const refreshAccessToken = vi.fn(async () => {
        throw new axios.AxiosError('shared refresh network');
      });
      const shared = new TokenRefreshManager(15_000);
      const onAuthFailure1 = vi.fn(async () => {});
      const onAuthFailure2 = vi.fn(async () => {});
      const onError1 = vi.fn();
      const onError2 = vi.fn();

      const http1 = createHttpClient({
        axiosConfig: { baseURL: '/api1' },
        getAccessToken: async () => 'old',
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
        onAuthFailure: onAuthFailure1,
        onError: onError1,
      });
      const http2 = createHttpClient({
        axiosConfig: { baseURL: '/api2' },
        getAccessToken: async () => 'old',
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
        onAuthFailure: onAuthFailure2,
        onError: onError2,
      });

      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });

      const results = await Promise.allSettled([http1.get('/a'), http2.get('/b')]);
      expect(results.every((item) => item.status === 'rejected')).toBe(true);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(onAuthFailure1).not.toHaveBeenCalled();
      expect(onAuthFailure2).not.toHaveBeenCalled();
      // 每个 waiter 至少应能观察到 refresh 错误
      expect(onError1.mock.calls.length + onError2.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('单 client 并发鉴权失败收尾', () => {
    it('单 client 并发 401 时 onAuthFailure 与 onError(refresh) 均按事务触发一次', async () => {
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
      const onAuthFailure = vi.fn(async () => {});
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => 'old',
        refreshAccessToken,
        onAuthFailure,
        onError,
      });

      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });
      queueAxiosError({ status: 401 });

      const results = await Promise.allSettled([http.get('/a'), http.get('/b'), http.get('/c')]);
      expect(results.every((item) => item.status === 'rejected')).toBe(true);
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      // 一次合并 refresh 事务：登出与 refresh 错误钩子各一次
      expect(onAuthFailure).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Refresh token is invalid or expired',
        }),
        { type: 'refresh' }
      );
      // waiter 错误实例隔离
      const reasons = results.map((r) => (r.status === 'rejected' ? r.reason : null));
      expect(new Set(reasons).size).toBe(3);
    });
  });

  describe('更多 auth 交叉探针', () => {
    it('运行时同时传入 refreshManager 与 refreshCooldownMs 时以 manager 为准且不抛错', async () => {
      vi.useFakeTimers();
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      // manager 冷却 15s；即使断言同时传 refreshCooldownMs: 1000，也不应抛错，冷却仍由 manager 决定
      const shared = new TokenRefreshManager(15_000);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        refreshManager: shared,
        refreshScopeKey: 'test-auth-scope',
        // 类型上互斥，运行时通过断言模拟误传
        refreshCooldownMs: 1_000,
      } as unknown as Parameters<typeof createHttpClient>[0]);

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
      });
      queueCustomHandler(async () => ({ status: 200, data: { ok: 1 } }));
      await http.get('/first');

      await vi.advanceTimersByTimeAsync(2_000);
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
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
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
        getAccessToken: async () => {
          throw new Error('token store unavailable');
        },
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
