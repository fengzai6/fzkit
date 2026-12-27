import { createCredential } from '../../src/session';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
} from '../test-utils/http-test-server';

describe('createHttpClient / core', () => {
  it('会透传 axiosConfig 到客户端 defaults', () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
        timeout: 20 * 1000,
        withCredentials: true,
        headers: {
          'X-App': 'web',
        },
      },
      credential: createCredential({ store: tokenStore, refresh: () => null }),
    });

    expect(http.defaults.baseURL).toBe('/api');
    expect(http.defaults.timeout).toBe(20 * 1000);
    expect(http.defaults.withCredentials).toBe(true);
    expect(http.defaults.headers.common?.['X-App'] ?? http.defaults.headers['X-App']).toBe('web');
  });

  it('显式传入的鉴权 header 不会被 token 注入覆盖', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: tokenStore,
        refresh: createRefreshAccessToken(tokenStore),
      }),
    });

    let receivedAuthorization = '';

    queueCustomHandler(async (config) => {
      receivedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    await http.get('/profile', {
      headers: {
        Authorization: 'Bearer explicit-token',
      },
    });

    expect(receivedAuthorization).toBe('Bearer explicit-token');
    expect(tokenStore.read).not.toHaveBeenCalled();
  });

  it('显式传入空 Authorization 不会被 token 注入覆盖', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: tokenStore, refresh: () => null }),
    });

    let receivedAuthorization: unknown = 'unset';

    queueCustomHandler(async (config) => {
      receivedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    await http.get('/profile', {
      headers: {
        Authorization: '',
      },
    });

    expect(receivedAuthorization).toBe('');
    expect(tokenStore.read).not.toHaveBeenCalled();
  });

  it('getAccessToken 为空时不会注入鉴权 header', async () => {
    const getAccessToken = vi.fn(async () => '');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
    });

    let receivedAuthorization: unknown;

    queueCustomHandler(async (config) => {
      receivedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    const response = await http.get('/profile');

    expect(response.data).toEqual({ ok: true });
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    // 真实 axios 下“未注入”可能表现为 undefined，或被归一成空字符串
    expect(receivedAuthorization === undefined || receivedAuthorization === '').toBe(true);
  });

  it('getAccessToken 返回 { token: null } 时不会注入 "Bearer null"', async () => {
    const getAccessToken = vi.fn(async () => ({ token: null }) as any);

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({ store: { read: getAccessToken }, refresh: () => null }),
    });

    let receivedAuthorization: unknown;

    queueCustomHandler(async (config) => {
      receivedAuthorization = getHeader(config.headers, 'Authorization') ?? '';
      return { status: 200, data: { ok: true }, config };
    });

    const response = await http.get('/profile');

    expect(response.data).toEqual({ ok: true });
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(receivedAuthorization).not.toBe('Bearer null');
    expect(receivedAuthorization === undefined || receivedAuthorization === '').toBe(true);
  });

  it('非 401 的 axios 错误会透传原始错误', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');

    const http = createHttpClient({
      axiosConfig: {
        baseURL: '/api',
      },
      credential: createCredential({
        store: tokenStore,
        refresh: createRefreshAccessToken(tokenStore),
      }),
    });

    queueAxiosError({
      message: 'Request failed',
      status: 500,
      data: { code: 50001, message: 'server error' },
    });

    await expect(http.get('/profile')).rejects.toMatchObject({
      isAxiosError: true,
      message: 'Request failed',
      response: {
        status: 500,
        data: { code: 50001, message: 'server error' },
      },
    });

    expect(tokenStore.write).not.toHaveBeenCalled();
  });
});
