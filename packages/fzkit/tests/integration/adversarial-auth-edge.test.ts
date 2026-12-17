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
  queueResponse,
} from '../test-utils/http-test-server';

describe('adversarial / auth-edge', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("getAccessToken 返回 null / undefined / {token:''} 都不注入 Authorization", async () => {
    for (const value of [null, undefined, { token: '' }] as const) {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => value as any },
          refresh: () => null,
        }),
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

  it('自定义 isExpired 把 500 判为鉴权失败时会 onExpired', async () => {
    const onExpired = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => 'old' },
        refresh: async () => {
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
        onExpired,
        isExpired: (error) => axios.isAxiosError(error) && error.response?.status === 500,
      }),
    });
    queueAxiosError({ status: 401 });
    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'refresh 500',
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('accessTokenHeaderName 小写时，调用方显式同名头不被覆盖', async () => {
    const getAccessToken = vi.fn(async () => 'store');
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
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
      credential: createCredential({ store: tokenStore, refresh: refreshAccessToken }),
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
