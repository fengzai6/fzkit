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
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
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
    expect(tokenStore.write).toHaveBeenCalledExactlyOnceWith({
      token: 'new-access',
      refreshToken: 'new-refresh',
    });
    expect(retriedAuthHeaders).toEqual(['Bearer new-access', 'Bearer new-access']);
  });

  it('内部 refresh 重试不会污染 config 上的 __skipDedupe', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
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

  it('refresh 失败时会触发一次 onExpired 并返回登录过期错误', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onExpired = vi.fn();
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: tokenStore,
        refresh: refreshAccessToken,
        onExpired,
        isExpired: (error) => axios.isAxiosError(error) && error.response?.status === 401,
      }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({ status: 401, data: { message: 'refresh expired' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      name: 'CredentialError',
      code: 'expired',
      cause: { response: { status: 401, data: { message: 'refresh expired' } } },
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.write).toHaveBeenCalledExactlyOnceWith(null);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('业务响应命中 accessToken 失效 code 时会刷新并重试', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: tokenStore,
        refresh: createRefreshAccessToken(tokenStore),
      }),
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
    expect(tokenStore.write).toHaveBeenCalledTimes(1);
    expect(retriedAuthorization).toBe('Bearer new-access');
  });

  it('refresh 返回空字符串 refreshToken 时会交给使用者自行处理', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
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
    expect(tokenStore.write).toHaveBeenCalledExactlyOnceWith({
      token: 'new-access',
      refreshToken: '',
    });
  });

  it('重试后的请求再次返回 401 时只失败该请求，不退出登录', async () => {
    const onExpired = vi.fn(async () => {});
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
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
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('共享 Credential 时，永久 401 的服务不会拖垮正常服务，也不会无限 refresh', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const onExpired = vi.fn(async () => {});

    const credential = createCredential({
      store: tokenStore,
      refresh: refreshAccessToken,
      onExpired,
    });
    const rejectedHttp = createHttpClient({
      axiosConfig: { baseURL: '/rejected' },
      credential,
    });

    const healthyHttp = createHttpClient({
      axiosConfig: { baseURL: '/healthy' },
      credential,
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

    // 正常服务在共享 Credential 下仍可工作，且不触发登出
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    const healthy = await healthyHttp.get('/profile');

    expect(healthy.data).toEqual({ ok: true, auth: 'Bearer newer-access' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('多个客户端共享 Credential 时只刷新一次', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const credential = createCredential({ store: tokenStore, refresh: refreshAccessToken });
    const http1 = createHttpClient({
      axiosConfig: { baseURL: '/api1' },
      credential,
    });

    const http2 = createHttpClient({
      axiosConfig: { baseURL: '/api2' },
      credential,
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
    expect(tokenStore.write).toHaveBeenCalledTimes(1);
  });

  it('显式 Authorization 命中 shouldRefreshByResponse：不 refresh、不注入 store token', async () => {
    const refreshAccessToken = vi.fn(async () => 'from-refresh');
    const onExpired = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => 'store-token' },
        refresh: refreshAccessToken,
        onExpired,
      }),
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
    expect(onExpired).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer third-party']);
  });

  it('自定义 accessTokenHeaderName 下显式头命中 shouldRefreshByResponse 也不改写', async () => {
    const refreshAccessToken = vi.fn(async () => 'from-refresh');
    const getAccessToken = vi.fn(async () => 'store-token');
    const seen: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: getAccessToken },
        refresh: refreshAccessToken,
      }),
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

  it('显式 Authorization 遇 401：不 refresh、不注入 store token、不 onExpired', async () => {
    let accessToken = 'store-v1';
    const getAccessToken = vi.fn(async () => accessToken);
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'store-from-refresh';
      return accessToken;
    });
    const onExpired = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: getAccessToken },
        refresh: refreshAccessToken,
        onExpired,
      }),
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
    expect(onExpired).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer explicit-old']);
  });

  it('显式空 Authorization 遇 401：不 refresh、不 onExpired', async () => {
    const refreshAccessToken = vi.fn(async () => 'new-access');
    const onExpired = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => 'store-token' },
        refresh: refreshAccessToken,
        onExpired,
      }),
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
    expect(onExpired).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['']);
  });

  it('headersProvider 返回 Authorization 被忽略，迟到的 401 复用更新的快照', async () => {
    let accessToken = 'old-access';
    const getAccessToken = vi.fn(async () => accessToken);
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'new-access';
      return accessToken;
    });
    const onExpired = vi.fn(async () => {});
    const seenAuth: string[] = [];

    const credential = createCredential({
      store: { read: getAccessToken },
      refresh: refreshAccessToken,
      onExpired,
    });
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential,
      headersProvider: async () => ({ Authorization: 'Bearer provider-old' }),
    });

    queueCustomHandler(async (config) => {
      seenAuth.push(getHeader(config.headers, 'Authorization') ?? '');
      await credential.refresh();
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
    expect(refreshAccessToken).toHaveBeenCalledOnce();
    expect(onExpired).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['Bearer old-access', 'Bearer new-access']);
    expect(response.data).toEqual({ ok: true, auth: 'Bearer new-access' });
  });

  it('主会话无 token 且启用 refresh：先 refresh，失败才 onExpired', async () => {
    const onExpired = vi.fn(async () => {});
    let accessToken = '';
    const refreshAccessToken = vi.fn(async () => {
      accessToken = 'refreshed-access';
      return accessToken;
    });
    const seenAuth: string[] = [];

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => accessToken },
        refresh: refreshAccessToken,
        onExpired,
      }),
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
    expect(onExpired).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(['', 'Bearer refreshed-access']);
    expect(response.data).toEqual({ ok: true, auth: 'Bearer refreshed-access' });
  });
});
