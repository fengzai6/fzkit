import axios from "axios";
import { describe, expect, it, vi } from "vitest";
import "../test-utils/mock-axios";

import { createHttpClient } from "../../src";
import {
  createTokenStore,
  queueAxiosError,
  queueResponse,
} from "../test-utils/mock-axios";

describe('createHttpClient / hooks', () => {
  describe('onError', () => {
    it('刷新鉴权失败时 onError 只触发一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const onError = vi.fn();
      const onAuthFailure = vi.fn();
      const refreshAccessToken = vi.fn(async () => {
        // 空 token 由工厂按鉴权失败处理
        return '';
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        onError,
        onAuthFailure,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Refresh token is invalid or expired',
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Refresh token is invalid or expired' }),
        { type: 'refresh' }
      );
      expect(onAuthFailure).toHaveBeenCalledTimes(1);
    });

    it('刷新网络失败时 onError 只触发一次', async () => {
      const tokenStore = createTokenStore('old-access', 'old-refresh');
      const onError = vi.fn();
      const onAuthFailure = vi.fn();
      const refreshAccessToken = vi.fn(async () => {
        const error = new axios.AxiosError('Network error');
        error.isAxiosError = true;
        throw error;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        onError,
        onAuthFailure,
      });

      queueAxiosError({ status: 401, data: { message: 'unauthorized' } });

      await expect(http.get('/profile')).rejects.toMatchObject({
        message: 'Network error',
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Network error' }), {
        type: 'refresh',
      });
      expect(onAuthFailure).not.toHaveBeenCalled();
    });
  });

  describe('onBusinessResponse', () => {
    it('返回完整 AxiosResponse 形态对象时会替换原响应', async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: '/api' },
        getAccessToken: async () => '',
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
        getAccessToken: async () => '',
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
