import { createCredential } from '../../src/session';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import {
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  wait,
} from '../test-utils/http-test-server';

describe('release hardening / http-client', () => {
  it('refreshAccessToken 返回空白字符串时按空 token 处理', async () => {
    const onExpired = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => 'old-access' },
        refresh: async () => '   ',
        onExpired,
      }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    await expect(http.get('/profile')).rejects.toMatchObject({
      message: 'Credential expired',
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('getAccessToken 返回空白字符串时不注入 Authorization', async () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({ store: { read: async () => '\t  ' }, refresh: () => null }),
    });

    let authorization: string | undefined;
    queueCustomHandler(async (config) => {
      authorization = getHeader(config.headers, 'Authorization');
      return { status: 200, data: { ok: true }, config };
    });

    await http.get('/profile');
    expect(authorization).toBeUndefined();
  });

  it('onError 返回非 Error 值时仍以 Error 实例 reject', async () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({ store: { read: async () => 'token' }, refresh: () => null }),
      onError: (() => 'not-an-error') as any,
    });

    queueAxiosError({ status: 500, message: 'server error' });

    const error = await http.get('/boom').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
  });

  it('dedupe generateKey 返回空字符串时不合并不同 GET', async () => {
    let hits = 0;
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      dedupePolicy: {
        enabled: true,
        generateKey: () => '',
      },
    });

    queueCustomHandler(async (config) => {
      hits += 1;
      await wait(20);
      return { status: 200, data: { url: config.url, hits }, config };
    });
    queueCustomHandler(async (config) => {
      hits += 1;
      return { status: 200, data: { url: config.url, hits }, config };
    });

    const [users, orders] = await Promise.all([http.get('/users'), http.get('/orders')]);

    expect(hits).toBe(2);
    expect(users.data.url).toBe('/users');
    expect(orders.data.url).toBe('/orders');
  });

  it('共享 Credential：C 先 401 刷新时，仍在飞的 A 请求不会被连带重试', async () => {
    let accessToken = 'shared-old';
    const refreshAccessToken = vi.fn(async () => {
      await wait(20);
      accessToken = 'shared-new';
      return accessToken;
    });

    const credential = createCredential({
      store: { read: async () => accessToken },
      refresh: refreshAccessToken,
    });
    const httpA = createHttpClient({
      axiosConfig: { baseURL: '/service-a' },
      credential,
    });
    const httpC = createHttpClient({
      axiosConfig: { baseURL: '/service-c' },
      credential,
    });

    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyC401!: () => void;
    const c401Seen = new Promise<void>((resolve) => {
      notifyC401 = resolve;
    });

    const aAuths: string[] = [];
    const cAuths: string[] = [];
    let aHits = 0;
    let cHits = 0;

    for (let i = 0; i < 4; i += 1) {
      queueMatchedHandler(
        (config) => String(config.baseURL) === '/service-a',
        async (config) => {
          aHits += 1;
          aAuths.push(getHeader(config.headers, 'Authorization') ?? '');
          await holdA;
          return {
            status: 200,
            data: {
              service: 'a',
              auth: getHeader(config.headers, 'Authorization'),
            },
            config,
          };
        }
      );
    }
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === '/service-c' &&
        !(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, 'Authorization') ?? '');
        notifyC401();
        throw { status: 401, data: { message: 'c expired' } };
      }
    );
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === '/service-c' &&
        !!(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, 'Authorization') ?? '');
        return {
          status: 200,
          data: {
            service: 'c',
            auth: getHeader(config.headers, 'Authorization'),
          },
          config,
        };
      }
    );

    const aRequests = [
      httpA.get('/one'),
      httpA.get('/two'),
      httpA.get('/three'),
      httpA.get('/four'),
    ];
    const cRequest = httpC.get('/needs-refresh');

    await c401Seen;
    // 等 C 完成 refresh + 重试；A 仍被 hold，证明没有被连带重发
    const cResult = await cRequest;
    expect(cResult.data).toEqual({
      service: 'c',
      auth: 'Bearer shared-new',
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
    expect(aAuths).toEqual([
      'Bearer shared-old',
      'Bearer shared-old',
      'Bearer shared-old',
      'Bearer shared-old',
    ]);
    expect(cAuths).toEqual(['Bearer shared-old', 'Bearer shared-new']);

    releaseA();
    const aResults = await Promise.all(aRequests);

    expect(aResults.map((item) => item.data.service)).toEqual(['a', 'a', 'a', 'a']);
    expect(aResults.every((item) => item.data.auth === 'Bearer shared-old')).toBe(true);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
  });

  it('共享 Credential：A 并发 500 与 C 401 互不干扰，A 不进鉴权恢复', async () => {
    let accessToken = 'shared-old';
    const onExpired = vi.fn(async () => {});
    const refreshAccessToken = vi.fn(async () => {
      await wait(20);
      accessToken = 'shared-new';
      return accessToken;
    });

    const credential = createCredential({
      store: { read: async () => accessToken },
      refresh: refreshAccessToken,
      onExpired,
    });
    const httpA = createHttpClient({
      axiosConfig: { baseURL: '/service-a' },
      credential,
    });
    const httpC = createHttpClient({
      axiosConfig: { baseURL: '/service-c' },
      credential,
    });

    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyC401!: () => void;
    const c401Seen = new Promise<void>((resolve) => {
      notifyC401 = resolve;
    });

    const aAuths: string[] = [];
    const cAuths: string[] = [];
    let aHits = 0;
    let cHits = 0;

    for (let i = 0; i < 4; i += 1) {
      queueMatchedHandler(
        (config) => String(config.baseURL) === '/service-a',
        async (config) => {
          aHits += 1;
          aAuths.push(getHeader(config.headers, 'Authorization') ?? '');
          await holdA;
          throw {
            status: 500,
            data: { message: 'service a down' },
          };
        }
      );
    }

    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === '/service-c' &&
        !(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, 'Authorization') ?? '');
        notifyC401();
        throw { status: 401, data: { message: 'c expired' } };
      }
    );
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === '/service-c' &&
        !!(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, 'Authorization') ?? '');
        return {
          status: 200,
          data: {
            service: 'c',
            auth: getHeader(config.headers, 'Authorization'),
          },
          config,
        };
      }
    );

    const aRequests = [
      httpA.get('/one'),
      httpA.get('/two'),
      httpA.get('/three'),
      httpA.get('/four'),
    ];
    const cRequest = httpC.get('/needs-refresh');

    await c401Seen;
    const cResult = await cRequest;
    expect(cResult.data).toEqual({
      service: 'c',
      auth: 'Bearer shared-new',
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
    expect(aAuths).toEqual([
      'Bearer shared-old',
      'Bearer shared-old',
      'Bearer shared-old',
      'Bearer shared-old',
    ]);
    expect(cAuths).toEqual(['Bearer shared-old', 'Bearer shared-new']);

    releaseA();
    const aResults = await Promise.allSettled(aRequests);

    expect(aResults.every((item) => item.status === 'rejected')).toBe(true);
    for (const item of aResults) {
      if (item.status !== 'rejected') {
        throw new Error('expected all A requests to reject');
      }
      expect(item.reason).toMatchObject({
        isAxiosError: true,
        response: { status: 500, data: { message: 'service a down' } },
      });
    }

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
  });

  it('脏 getAccessToken 类型不抛 TypeError，请求仍可完成（空 token 不注入）', async () => {
    for (const dirty of [0, false, true, { token: 12345 }] as const) {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({
          store: { read: async () => dirty as any },
          refresh: () => null,
        }),
      });

      let authorization: string | undefined = 'unset';
      queueCustomHandler(async (config) => {
        authorization = getHeader(config.headers, 'Authorization');
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get('/profile')).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(authorization === undefined || authorization === '').toBe(true);
    }
  });

  it('显式 Authorization 空串遇 401：不自动 refresh 成 store token 成功', async () => {
    const refresh = vi.fn(async () => 'new-token');
    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      credential: createCredential({
        store: { read: async () => 'store-token' },
        refresh: refresh,
      }),
    });

    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    await expect(http.get('/profile', { headers: { Authorization: '' } })).rejects.toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });
});
