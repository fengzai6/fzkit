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

describe('createHttpClient / auth-refresh', () => {
  it('并发 401 请求只刷新一次，并在重试时使用新 token', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
      },
    });

    const retriedAuthHeaders: string[] = [];

    queueCustomHandler(async (config) => {
      retriedAuthHeaders.push(getHeader(config.headers, 'Authorization') ?? '');
      return { status: 200, data: { ok: true }, config };
    });

    queueCustomHandler(async (config) => {
      retriedAuthHeaders.push(getHeader(config.headers, 'Authorization') ?? '');
      return { status: 200, data: { ok: true }, config };
    });

    const [first, second] = await Promise.all([http.get('/profile'), http.get('/me')]);

    expect(first.data).toEqual({ ok: true });
    expect(second.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setRefreshToken).toHaveBeenCalledWith('new-refresh');
    expect(retriedAuthHeaders).toEqual(['Bearer new-access', 'Bearer new-access']);
  });

  it('内部 refresh 重试不会污染 config 上的 __skipDedupe', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      dedupePolicy: { enabled: true },
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
      },
    });

    let retriedConfig: { __skipDedupe?: unknown } | undefined;
    queueCustomHandler(async (config) => {
      retriedConfig = config as { __skipDedupe?: unknown };
      return { status: 200, data: { ok: true }, config };
    });

    await http.get('/profile');

    expect(retriedConfig?.__skipDedupe).toBeUndefined();
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('refresh 失败时会触发一次 onAuthFailure 并返回登录过期错误', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onAuthFailure = vi.fn(async () => {
      tokenStore.clearAuth();
    });
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({ status: 401, data: { message: 'refresh expired' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      name: 'Error',
      message: 'Refresh token is invalid or expired',
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.clearAuth).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).not.toHaveBeenCalled();
  });

  it('业务响应命中 accessToken 失效 code 时会刷新并重试', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken: createRefreshAccessToken(tokenStore),
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });

    queueResponse({
      status: 200,
      data: { code: 40101, message: 'token expired' },
    });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
      },
    });

    let retriedAuthorization = '';

    queueCustomHandler(async (config) => {
      retriedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    const response = await http.get('/profile');

    expect(response.data).toEqual({ ok: true });
    expect(tokenStore.setAccessToken).toHaveBeenCalledTimes(1);
    expect(retriedAuthorization).toBe('Bearer new-access');
  });

  it('refresh 返回空字符串 refreshToken 时会交给使用者自行处理', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
        refreshToken: '',
      },
    });
    queueResponse({
      status: 200,
      data: { ok: true },
    });

    const response = await http.get('/profile');

    expect(response.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledWith('new-access');
    expect(tokenStore.setRefreshToken).toHaveBeenCalledWith('');
  });

  it('未启用刷新时，401 会触发 onAuthFailure 且不会读取 refreshToken', async () => {
    const onAuthFailure = vi.fn(async () => {});
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      isAxiosError: true,
      message: 'Request failed',
      response: { status: 401 },
    });

    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).not.toHaveBeenCalled();
  });

  it('重试后的请求再次返回 401 时只失败该请求，不退出登录', async () => {
    const onAuthFailure = vi.fn(async () => {});
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
      },
    });
    queueAxiosError({ status: 401, data: { message: 'still unauthorized' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      isAxiosError: true,
      response: { status: 401, data: { message: 'still unauthorized' } },
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('共享 TokenRefreshManager 时，永久 401 的服务不会拖垮正常服务，也不会无限 refresh', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const onAuthFailure = vi.fn(async () => {});
    const { TokenRefreshManager } = await import('../../src/http-client/token-refresh-manager');
    const sharedManager = new TokenRefreshManager(15000);

    const rejectedHttp = createHttpClient({
      axiosConfig: { baseURL: '/rejected' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshManager: sharedManager,
      refreshScopeKey: 'test-auth-scope',
      onAuthFailure,
    });

    const healthyHttp = createHttpClient({
      axiosConfig: { baseURL: '/healthy' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshManager: sharedManager,
      refreshScopeKey: 'test-auth-scope',
      onAuthFailure,
    });

    // 永久拒绝服务：首次 401 -> refresh -> 重试仍 401
    queueAxiosError({ status: 401, data: { message: 'service rejects token' } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueAxiosError({ status: 401, data: { message: 'service still rejects' } });

    await expect(rejectedHttp.get('/forbidden')).rejects.toMatchObject({
      isAxiosError: true,
      response: { status: 401, data: { message: 'service still rejects' } },
    });

    // 冷却期内该服务再次用最新 token 401：允许绕过冷却再刷新一次，重试仍 401 后失败
    queueAxiosError({ status: 401, data: { message: 'service rejects again' } });
    queueResponse({
      status: 200,
      data: { accessToken: 'newer-access', refreshToken: 'newer-refresh' },
    });
    queueAxiosError({ status: 401, data: { message: 'service rejects newer token' } });

    await expect(rejectedHttp.get('/forbidden-again')).rejects.toMatchObject({
      isAxiosError: true,
      response: { status: 401, data: { message: 'service rejects newer token' } },
    });

    // 正常服务在共享 manager 下仍可工作，且不触发登出
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    const healthy = await healthyHttp.get('/profile');

    expect(healthy.data).toEqual({ ok: true, auth: 'Bearer newer-access' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('多个客户端共享 TokenRefreshManager 时只刷新一次', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const { TokenRefreshManager } = await import('../../src/http-client/token-refresh-manager');
    const sharedManager = new TokenRefreshManager(15000);

    const http1 = createHttpClient({
      axiosConfig: { baseURL: '/api1' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshManager: sharedManager,
      refreshScopeKey: 'test-auth-scope',
    });

    const http2 = createHttpClient({
      axiosConfig: { baseURL: '/api2' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshManager: sharedManager,
      refreshScopeKey: 'test-auth-scope',
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true },
      config,
    }));
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true },
      config,
    }));

    const [result1, result2] = await Promise.all([http1.get('/profile'), http2.get('/users')]);

    expect(result1.data).toEqual({ ok: true });
    expect(result2.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledTimes(1);
  });

  it('显式 Authorization 命中 shouldRefreshByResponse：不 refresh、不注入 store token', async () => {
    const refreshAccessToken = vi.fn(async () => 'from-refresh');
    const onAuthFailure = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => 'store-token',
      refreshAccessToken,
      onAuthFailure,
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      return { status: 200, data: { code: 40101, message: 'business expired' }, config };
    });
    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      return {
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      };
    });

    const response = await http.get('/partner', {
      headers: { Authorization: 'Bearer third-party' },
    });

    expect(response.data).toEqual({ code: 40101, message: 'business expired' });
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer third-party']);
  });

  it('自定义 accessTokenHeaderName 下显式头命中 shouldRefreshByResponse 也不改写', async () => {
    const refreshAccessToken = vi.fn(async () => 'from-refresh');
    const getAccessToken = vi.fn(async () => 'store-token');
    const seen: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken,
      refreshAccessToken,
      accessTokenHeaderName: 'X-Access-Token',
      accessTokenPrefix: 'Token',
      shouldRefreshByResponse: () => true,
    });

    queueCustomHandler(async (config) => {
      seen.push(getHeader(config.headers, 'X-Access-Token') ?? '');
      return { status: 200, data: { code: 40101 }, config };
    });

    const response = await http.get('/partner', {
      headers: { 'X-Access-Token': 'Token third-party' },
    });

    expect(response.data).toEqual({ code: 40101 });
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(seen).toEqual(['Token third-party']);
  });

  it('显式 Authorization 遇 401：不 refresh、不注入 store token、不 onAuthFailure', async () => {
    let accessToken = 'store-v1';
    const getAccessToken = vi.fn(async () => accessToken);
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'store-from-refresh';
      return accessToken;
    });
    const onAuthFailure = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken,
      refreshAccessToken,
      onAuthFailure,
      refreshCooldownMs: 0,
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      accessToken = 'store-v2';
      throw { status: 401, data: { message: 'explicit stale' } };
    });
    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      return {
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      };
    });

    const err = await http
      .get('/profile', {
        headers: { Authorization: 'Bearer explicit-old' },
      })
      .then(
        () => {
          throw new Error('expected request to fail');
        },
        (error) => error
      );

    expect(err?.response?.status).toBe(401);
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer explicit-old']);
  });

  it('显式空 Authorization 遇 401：不 refresh、不 onAuthFailure', async () => {
    const refreshAccessToken = vi.fn(async () => 'new-access');
    const onAuthFailure = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => 'store-token',
      refreshAccessToken,
      onAuthFailure,
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      throw { status: 401, data: { message: 'anonymous unauthorized' } };
    });

    const err = await http
      .get('/public', {
        headers: { Authorization: '' },
      })
      .then(
        () => {
          throw new Error('expected request to fail');
        },
        (error) => error
      );

    expect(err?.response?.status).toBe(401);
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['']);
  });

  it('未启用 refresh 时，显式 Authorization 401 不 onAuthFailure', async () => {
    const onAuthFailure = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => 'store-token',
      onAuthFailure,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

    await expect(
      http.get('/partner', {
        headers: { Authorization: 'Bearer third-party' },
      })
    ).rejects.toMatchObject({ response: { status: 401 } });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('headersProvider 返回 Authorization 被忽略后，主会话 401 仍可 store 直重试', async () => {
    let accessToken = 'old-access';
    const getAccessToken = vi.fn(async () => accessToken);
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'from-refresh';
      return accessToken;
    });
    const onAuthFailure = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken,
      refreshAccessToken,
      onAuthFailure,
      refreshCooldownMs: 0,
      headersProvider: async () => ({ Authorization: 'Bearer provider-old' }),
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      accessToken = 'new-access';
      throw { status: 401, data: { message: 'provider ignored' } };
    });
    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      return {
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      };
    });

    const response = await http.get('/profile');
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer old-access', 'Bearer new-access']);
    expect(response.data).toEqual({ ok: true, auth: 'Bearer new-access' });
  });

  it('主会话无 token 且启用 refresh：先 refresh，失败才 onAuthFailure', async () => {
    const onAuthFailure = vi.fn(async () => {});
    let accessToken = '';
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'refreshed-access';
      return accessToken;
    });
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      onAuthFailure,
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      throw { status: 401, data: { message: 'no token yet' } };
    });
    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      return {
        status: 200,
        data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
        config,
      };
    });

    const response = await http.get('/profile');
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['', 'Bearer refreshed-access']);
    expect(response.data).toEqual({ ok: true, auth: 'Bearer refreshed-access' });
  });
});
