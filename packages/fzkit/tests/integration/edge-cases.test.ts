import axios from 'axios';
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

describe('createHttpClient edge cases', () => {
  it('命中 skipRefreshUrls 时，401 不会触发 refresh', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onExpired = vi.fn(async () => {});
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
      skipRefreshUrls: ['/auth/login'],
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

    const err = await http.post('/auth/login', { account: 'u', password: 'p' }).then(
      () => {
        throw new Error('expected request to fail');
      },
      (error) => error
    );

    expect(err?.isAxiosError).toBe(true);
    expect(err.message).toBe('Request failed');
    expect(err.response?.status).toBe(401);

    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(tokenStore.getRefreshToken).not.toHaveBeenCalled();
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('命中 skipRefreshUrls 时，业务响应触发刷新也不会执行 refresh', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
      skipRefreshUrls: ['/auth/login'],
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });

    queueResponse({
      status: 200,
      data: { code: 40101, message: 'token expired' },
    });

    const response = await http.post('/auth/login', {
      account: 'u',
      password: 'p',
    });

    expect(response.data).toEqual({ code: 40101, message: 'token expired' });
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(tokenStore.getRefreshToken).not.toHaveBeenCalled();
  });

  it('自定义 unauthorizedStatusCode 命中时会刷新并重试', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      unauthorizedStatusCode: 498,
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
    });

    queueAxiosError({ status: 498, data: { message: 'token expired' } });
    queueResponse({
      status: 200,
      data: {
        accessToken: 'new-access',
      },
    });

    let retriedAuthorization = '';

    queueCustomHandler(async (config) => {
      retriedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    const response = await http.get('/profile');

    expect(response.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.write).toHaveBeenCalledWith(expect.objectContaining({ token: 'new-access' }));
    expect(retriedAuthorization).toBe('Bearer new-access');
  });

  it('refresh 成功响应缺少 accessToken 时默认不鉴权失败（业务 Error 需自定义 isExpired）', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onExpired = vi.fn(async () => {});
    const onError = vi.fn();
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
      onError,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: {
        refreshToken: 'new-refresh',
      },
    });

    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'missing accessToken',
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(tokenStore.write).not.toHaveBeenCalled();
  });

  it('并发 401 请求在 refresh 返回 500 时不会触发 onExpired（服务端错误不代表 token 失效）', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onExpired = vi.fn();
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({
      message: 'refresh server error',
      status: 500,
      data: { code: 50001, message: 'server error' },
    });

    const results = await Promise.allSettled([http.get('/profile'), http.get('/me')]);

    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status !== 'rejected') continue;
      const reason = result.reason as {
        name?: string;
        code?: string;
        message?: string;
        cause?: { isAxiosError?: boolean; message?: string; response?: { status?: number } };
      };
      expect(reason.name).toBe('CredentialError');
      expect(reason.code).toBe('refresh-failed');
      expect(reason.message).toBe('refresh server error');
      expect(reason.cause?.isAxiosError).toBe(true);
      expect(reason.cause?.response?.status).toBe(500);
    }
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
    expect(tokenStore.write).not.toHaveBeenCalled();
  });

  it('isExpired 按刷新响应业务码判断登录过期，并保留原始错误', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const onExpired = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: tokenStore,
        refresh: createRefreshAccessToken(tokenStore),
        onExpired,
        isExpired: (error) => axios.isAxiosError(error) && error.response?.data.code === 1001002,
      }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueAxiosError({
      message: 'refresh forbidden',
      status: 403,
      data: { code: 1001002, message: 'refresh expired' },
    });

    await expect(http.get('/profile')).rejects.toMatchObject({
      name: 'CredentialError',
      code: 'expired',
      message: 'refresh forbidden',
      cause: { response: { status: 403, data: { code: 1001002 } } },
    });

    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('refresh 抛出非 AxiosError 时默认不触发 onExpired', async () => {
    const onExpired = vi.fn(async () => {});
    const onError = vi.fn();

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: { read: async () => 'old-access' },
        refresh: async () => {
          throw new TypeError('refresh broken');
        },
        onExpired,
      }),
      onError,
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'refresh broken',
    });

    expect(onExpired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'refresh broken' }), {
      type: 'refresh',
    });
  });

  it('自定义 isExpired 仍可把非 AxiosError 判为鉴权失败', async () => {
    const onExpired = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: { read: async () => 'old-access' },
        refresh: async () => {
          throw new Error('business refresh failed');
        },
        onExpired,
        isExpired: () => true,
      }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'business refresh failed',
    });

    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('refresh 返回空 token 后永久停用实例', async () => {
    const onExpired = vi.fn(async () => {});
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('new-access');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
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
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    await expect(http.get('/profile')).rejects.toThrow(/cleared/i);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('onBusinessResponse 抛出的特定消息能在 onError 中正常接收', async () => {
    const onError = vi.fn();

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: { read: async () => 'old-access' },
        refresh: () => null,
      }),
      onBusinessResponse: () => new Error('业务错误：余额不足'),
      onError,
    });

    queueResponse({ status: 200, data: { ok: true } });

    await expect(http.get('/wallet/balance')).rejects.toMatchObject({
      message: '业务错误：余额不足',
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '业务错误：余额不足' }),
      { type: 'request' }
    );
  });

  it('skipRefreshUrls 显式 undefined 应回退默认 []，401 时正常 refresh 而不崩溃', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const onExpired = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
      // 模拟 {...defaults, ...user} 后出现 undefined 字段
      skipRefreshUrls: undefined as unknown as string[],
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    const response = await http.get('/profile');
    expect(response.data).toEqual({ ok: true, auth: 'Bearer new-access' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
  });
});
