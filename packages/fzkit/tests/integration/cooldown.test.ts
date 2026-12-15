import axios from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src';
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from '../test-utils/http-test-server';

describe('Token 刷新冷却期机制', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('场景 3：刷新完成后，旧请求陆续返回 401 → 跳过刷新，用新 Token 重试', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    let releaseOldRequest: () => void;
    const oldRequestGate = new Promise<void>((resolve) => {
      releaseOldRequest = resolve;
    });
    let markOldRequestStarted: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => {
      markOldRequestStarted = resolve;
    });

    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer old-access');
      markOldRequestStarted();
      await oldRequestGate;
      throw { status: 401, data: { message: 'old request unauthorized' } };
    });

    const oldRequest = http.get('/me');
    await oldRequestStarted;

    // 另一个请求 401，触发刷新
    queueAxiosError({ status: 401, data: { message: 'unauthorized' } });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { result: 'first-retry' },
      config,
    }));

    await http.get('/profile');

    // 刷新完成后 5 秒，旧请求返回 401
    await vi.advanceTimersByTimeAsync(5000);

    queueCustomHandler(async (config) => {
      // 应该使用新 token 重试，不会再次刷新
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer new-access');
      return { status: 200, data: { result: 'second-retry' }, config };
    });
    releaseOldRequest!();

    const secondRequest = await oldRequest;

    expect(secondRequest.data).toEqual({ result: 'second-retry' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1); // 只刷新了一次
  });

  it('场景 4：冷却期内绕过刷新后，同一窗口内不会再次绕过冷却刷新', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-1', refreshToken: 'refresh-1' },
    });
    queueCustomHandler(async () => ({
      status: 200,
      data: { result: 'first' },
    }));

    await http.get('/fast');

    await vi.advanceTimersByTimeAsync(3000);

    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-2', refreshToken: 'refresh-2' },
    });
    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-2');
      return { status: 200, data: { result: 'forced-refresh' } };
    });

    await http.get('/latest-token-rejected-once');

    await vi.advanceTimersByTimeAsync(3000);

    const rejected = vi.fn<Parameters<typeof queueCustomHandler>[0]>(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-2');
      throw { status: 401, data: { message: 'still rejected' } };
    });
    queueCustomHandler(rejected);
    queueCustomHandler(rejected);

    await expect(http.get('/latest-token-rejected-again')).rejects.toMatchObject({
      response: { status: 401, data: { message: 'still rejected' } },
    });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it('场景 5：冷却期过后（16 秒）又收到 401 → 正常执行刷新', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    // 第一次刷新
    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-1', refreshToken: 'refresh-1' },
    });
    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));

    await http.get('/first');

    // 16 秒后，冷却期已过
    await vi.advanceTimersByTimeAsync(16000);

    // 再次 401，应该触发第二次刷新
    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-2', refreshToken: 'refresh-2' },
    });
    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-2');
      return { status: 200, data: { result: 'second' } };
    });

    const secondResponse = await http.get('/second');

    expect(secondResponse.data).toEqual({ result: 'second' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it('场景 6：刷新失败后重试 → 下次可以重新刷新', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    let refreshAttempts = 0;

    const refreshAccessToken = vi.fn(async () => {
      refreshAttempts++;

      // 第一次刷新失败（模拟网络错误：AxiosError 无 response）
      if (refreshAttempts === 1) {
        const error = new axios.AxiosError('Network error');
        error.isAxiosError = true;
        throw error;
      }

      // 第二次刷新成功
      const response = await axios.post('/auth/refresh', {
        refreshToken: await tokenStore.getRefreshToken(),
      });
      const data = response.data as {
        accessToken: string;
        refreshToken: string;
      };

      tokenStore.setAccessToken(data.accessToken);
      tokenStore.setRefreshToken(data.refreshToken);

      return data.accessToken;
    });

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    // 第一次刷新失败
    queueAxiosError({ status: 401 });

    await expect(http.get('/first')).rejects.toThrow('Network error');

    // 第二次刷新成功
    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'new-token', refreshToken: 'new-refresh' },
    });
    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));

    const secondResponse = await http.get('/second');

    expect(secondResponse.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it('场景 7：冷却期边界测试（14.9 秒 vs 15.1 秒）', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    let releaseOldRequest: () => void;
    const oldRequestGate = new Promise<void>((resolve) => {
      releaseOldRequest = resolve;
    });
    let markOldRequestStarted: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => {
      markOldRequestStarted = resolve;
    });

    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer old-access');
      markOldRequestStarted();
      await oldRequestGate;
      throw { status: 401 };
    });

    const oldRequest = http.get('/within');
    await oldRequestStarted;

    // 第一次刷新
    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-1', refreshToken: 'refresh-1' },
    });
    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));

    await http.get('/first');

    // 14.9 秒后，仍在冷却期内
    await vi.advanceTimersByTimeAsync(14900);

    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-1');
      return { status: 200, data: { result: 'within-cooldown' } };
    });
    releaseOldRequest!();

    await oldRequest;

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);

    // 再过 300ms，总共 15.2 秒，冷却期已过
    await vi.advanceTimersByTimeAsync(300);

    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-2', refreshToken: 'refresh-2' },
    });
    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-2');
      return { status: 200, data: { result: 'after-cooldown' } };
    });

    await http.get('/after');

    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it('冷却期内已使用最新刷新 token 仍 401 时允许再次刷新一次', async () => {
    const tokenStore = createTokenStore('old-access', 'old-refresh');
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-1', refreshToken: 'refresh-1' },
    });
    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));

    await http.get('/first');
    await vi.advanceTimersByTimeAsync(3_000);

    queueAxiosError({ status: 401 });
    queueResponse({
      status: 200,
      data: { accessToken: 'token-2', refreshToken: 'refresh-2' },
    });
    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe('Bearer token-2');
      return { status: 200, data: { result: 'refreshed-again' }, config };
    });

    const secondResponse = await http.get('/latest-token-rejected');

    expect(secondResponse.data).toEqual({ result: 'refreshed-again' });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });
});
