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
 * auth 边界补刀：聚焦 proactive expiresAt 缓存、proactive×401 合并、
 * skip/isRefreshFailure/业务 refresh 交叉。
 */
describe('adversarial / auth-edge', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("getAccessToken 返回 null / undefined / {token:''} 都不注入 Authorization", async () => {
    for (const value of [null, undefined, { token: '' }] as const) {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => value as any,
      });
      let auth: unknown = 'unset';
      queueCustomHandler(async (config) => {
        auth = getHeader(config.headers, 'Authorization') ?? '';
        return { status: 200, data: { ok: true }, config };
      });
      await http.get('/profile');
      expect(auth === undefined || auth === '').toBe(true);
    }
  });

  it('自定义 isRefreshFailure 把 500 判为鉴权失败时会 onAuthFailure', async () => {
    const onAuthFailure = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => 'old',
      refreshAccessToken: async () => {
        const err = new axios.AxiosError('refresh 500');
        err.response = {
          status: 500,
          data: { message: 'server' },
          statusText: 'Error',
          headers: {},
          config: {} as any,
        };
        throw err;
      },
      isRefreshFailure: (error) => axios.isAxiosError(error) && error.response?.status === 500,
      onAuthFailure,
    });
    queueAxiosError({ status: 401 });
    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'Refresh token is invalid or expired',
    });
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('未配置 refreshAccessToken 时 shouldRefreshByResponse 不触发 refresh 也不登出', async () => {
    const onAuthFailure = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => 'old',
      onAuthFailure,
      shouldRefreshByResponse: () => true,
    });
    queueResponse({ status: 200, data: { code: 40101 } });
    await expect(http.get('/profile')).resolves.toMatchObject({
      data: { code: 40101 },
    });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('refresh 成功后业务重放再次命中 shouldRefreshByResponse 只失败该请求', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onAuthFailure = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken: createRefreshAccessToken(tokenStore),
      onAuthFailure,
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });
    queueResponse({ status: 200, data: { code: 40101 } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueResponse({ status: 200, data: { code: 40101 } });
    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'Request failed with status code 401',
    });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('accessTokenHeaderName 小写时，调用方显式同名头不被覆盖', async () => {
    const getAccessToken = vi.fn(async () => 'store');
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken,
      accessTokenHeaderName: 'x-token',
      accessTokenPrefix: '',
    });
    let value = '';
    queueCustomHandler(async (config) => {
      value = getHeader(config.headers, 'x-token') ?? '';
      return { status: 200, data: { ok: true }, config };
    });
    await http.get('/profile', { headers: { 'x-token': 'explicit' } });
    expect(value).toBe('explicit');
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('refreshAccessToken 写回 store 的新 expiresAt 后，后续请求不再重复 proactive', async () => {
    // 契约：库不缓存 token；业务必须在 refreshAccessToken 中写回 getAccessToken 数据源。
    let store = {
      token: 't1',
      expiresAt: Date.now() + 30_000, // 在 buffer 内，触发 proactive
    };
    const refreshAccessToken = vi.fn(async () => {
      store = {
        token: 't2',
        expiresAt: Date.now() + 3_600_000,
      };
      return store;
    });
    const getAccessToken = vi.fn(async () => store);

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60_000,
      refreshCooldownMs: 0,
    });

    queueCustomHandler(async () => ({ status: 200, data: { ok: 1 } }));
    await http.get('/one');
    await vi.waitFor(() => expect(refreshAccessToken).toHaveBeenCalledTimes(1));

    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, 'Authorization') },
      config,
    }));
    const second = await http.get('/two');
    await wait(30);

    expect(second.data).toEqual({ auth: 'Bearer t2' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('proactive refresh 进行中遇到业务 401 应复用同一次 refresh', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => {
      started = resolve;
    });
    const refreshAccessToken = vi.fn(async () => {
      started();
      await gate;
      return {
        token: 'new-access',
        expiresAt: Date.now() + 3_600_000,
      };
    });

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => ({
        token: 'old-access',
        expiresAt: Date.now() + 20_000,
      }),
      refreshAccessToken,
      refreshBufferMs: 60_000,
      refreshCooldownMs: 0,
    });

    // 业务请求直接 401，同时 proactive 也会触发
    queueAxiosError({ status: 401 });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    const p = http.get('/profile');
    await startedP;
    // 给 reactive 401 路径一点时间挂上 in-flight refresh
    await wait(10);
    release();
    const response = await p;
    expect(response.data).toEqual({ auth: 'Bearer new-access' });
    // 期望 proactive 与 reactive 合并为 1 次
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('共享 manager 时冷却由 manager 构造参数决定', async () => {
    vi.useFakeTimers();
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    // 冷却只能在 manager 构造时配置，不可再传 refreshCooldownMs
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

  it('shouldRefreshByResponse 命中时优先 refresh，不先被 onBusinessResponse Error 打断', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const onBusinessResponse = vi.fn((response) => {
      const data = response.data as { code?: number };
      if (data.code === 40101) return new Error('should not win');
      return;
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
    queueResponse({ status: 200, data: { code: 40101 } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueResponse({ status: 200, data: { code: 0, ok: true } });
    await expect(http.get('/profile')).resolves.toMatchObject({
      data: { code: 0, ok: true },
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });
});
