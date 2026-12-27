import { createCredential } from '../../src/session';
import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import { createTokenStore, queueAxiosError, queueResponse } from '../test-utils/http-test-server';

describe('createHttpClient / hooks', () => {
  describe('onError', () => {
    it('共享提前续期被取消时，每个等待者都能识别独立的取消错误', async () => {
      const failure = new axios.CanceledError('renewal canceled');
      const refresh = vi.fn().mockRejectedValue(failure);
      const credential = createCredential({
        store: { read: () => ({ token: 'old', expiresAt: 1 }) },
        refresh,
      });
      const onError = vi.fn();
      const http = createHttpClient({ credential, onError });
      const results = await Promise.allSettled([http.get('/one'), http.get('/two')]);
      expect(refresh).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledTimes(2);
      for (const result of results) {
        if (result.status !== 'rejected') throw new Error('expected cancellation');
        expect(result.reason).toMatchObject({ name: 'CredentialError', code: 'refresh-failed' });
        expect(axios.isCancel(result.reason.cause)).toBe(true);
        expect(result.reason.cause).toBeInstanceOf(axios.CanceledError);
        expect(onError).toHaveBeenCalledWith(result.reason, { type: 'refresh' });
      }
      expect(onError.mock.calls[0][0]).not.toBe(onError.mock.calls[1][0]);
    });

    it('401 恢复失败保留业务异常类型及 cause', async () => {
      class RenewalError extends Error {}
      const cause = new Error('offline');
      const failure = new RenewalError('renewal failed', { cause });
      const credential = createCredential({
        store: { read: () => 'old' },
        refresh: () => {
          throw failure;
        },
      });
      const onError = vi.fn();
      const http = createHttpClient({ credential, onError });
      queueAxiosError({ status: 401 });
      await expect(http.get('/profile')).rejects.toMatchObject({
        name: 'CredentialError',
        code: 'refresh-failed',
        cause: expect.any(RenewalError),
      });
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: 'CredentialError',
          code: 'refresh-failed',
          cause: expect.any(RenewalError),
        }),
        { type: 'refresh' }
      );
      expect(onError.mock.calls[0][0].cause.cause).toBe(cause);
    });

    it('共享续期失败保留 Axios 原因并隔离响应数据', async () => {
      const cause = new Error('unavailable');
      const credential = createCredential({
        store: { read: () => ({ token: 'old', expiresAt: 1 }) },
        refresh: async () => {
          const response = await axios.post('/renew');
          throw axios.AxiosError.from(cause, 'ERR_BAD_RESPONSE', response.config, null, response);
        },
      });
      const onError = vi.fn();
      const http = createHttpClient({ credential, onError });
      queueResponse({ status: 503, data: { detail: { reason: 'offline' } } });
      await Promise.allSettled([http.get('/one'), http.get('/two')]);
      expect(onError).toHaveBeenCalledTimes(2);
      const [[first], [second]] = onError.mock.calls;
      expect(first.cause.cause).toBe(cause);
      expect(second.cause.cause).toBe(cause);
      first.cause.response.data.detail.reason = 'changed';
      expect(second.cause.response.data.detail.reason).toBe('offline');
    });

    it('刷新鉴权失败时 onError 只触发一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const onError = vi.fn();
      const onExpired = vi.fn();
      const refreshAccessToken = vi.fn(async () => null);

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
        onError,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Credential expired',
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Credential expired' }),
        { type: 'refresh' }
      );
      expect(onExpired).toHaveBeenCalledTimes(1);
    });

    it('刷新网络失败时 onError 只触发一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const onError = vi.fn();
      const onExpired = vi.fn();
      const refreshAccessToken = vi.fn(async () => {
        const error = new axios.AxiosError('Network error');
        error.isAxiosError = true;
        throw error;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        credential: createCredential({ store: tokenStore, refresh: refreshAccessToken, onExpired }),
        onError,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Network error',
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Network error' }), {
        type: 'refresh',
      });
      expect(onExpired).not.toHaveBeenCalled();
    });
  });

  describe('onBusinessResponse', () => {
    it('返回完整 AxiosResponse 形态对象时会替换原响应', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        onBusinessResponse: () => ({
          status: 200,
          data: { replaced: true },
          statusText: 'OK',
          headers: {},
          config: {} as any,
        }),
      });

      queueResponse({ status: 200, data: { original: true } });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ replaced: true });
    });

    it('仅含 status/data 的业务对象不会被当成响应替换', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        onBusinessResponse: () =>
          ({
            status: 0,
            data: { business: true },
          }) as unknown as import('axios').AxiosResponse,
      });

      queueResponse({ status: 200, data: { original: true } });

      const response = await http.get('/profile');

      expect(response.data).toEqual({ original: true });
    });
  });
});
