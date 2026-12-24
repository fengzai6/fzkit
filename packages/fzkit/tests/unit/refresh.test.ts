import type { InternalAxiosRequestConfig } from 'axios';
import { AxiosHeaders } from 'axios';
import { describe, expect, it } from 'vitest';
import { InternalAxiosRequestState } from '../../src/http-client/types/common';
import { shouldSkipRefresh, shouldSkipRefreshUrl } from '../../src/http-client/utils/refresh';

const createRequestConfig = (
  config: Partial<InternalAxiosRequestConfig & InternalAxiosRequestState> = {}
): InternalAxiosRequestConfig & InternalAxiosRequestState => {
  return {
    headers: new AxiosHeaders(),
    ...config,
  } as InternalAxiosRequestConfig & InternalAxiosRequestState;
};

describe('shouldSkipRefresh', () => {
  it('绝对 URL、相对 URL 与 query/hash 都按 exact/prefix 匹配', () => {
    expect(shouldSkipRefreshUrl(['/auth'], 'https://api.test/auth/login?next=/')).toBe(true);
    expect(shouldSkipRefreshUrl(['/auth'], '/auth#section')).toBe(true);
    expect(shouldSkipRefreshUrl(['/auth'], '/authorization')).toBe(false);
  });

  it.each([
    ['https://api.example:443/v1/auth?next=/home#form', true],
    ['https://api.example/v10/auth/login', false],
    ['https://other.example/v1/auth/login', false],
    ['https://api.example/v1/users/auth/login', false],
    ['https://api.example/v1/authorization', false],
  ] as const)('只按同源的完整基础路径段剥离前缀 %s', (url, expected) => {
    const config = createRequestConfig({ baseURL: 'https://api.example/v1/', url });
    expect(shouldSkipRefresh(['/auth'], config)).toBe(expected);
  });

  it('禁止绝对地址覆盖时按 Axios 实际拼接的路径判断', () => {
    const config = createRequestConfig({
      baseURL: 'https://api.example/v1',
      url: 'https://other.example/auth/login',
      allowAbsoluteUrls: false,
    });
    expect(shouldSkipRefresh(['/auth'], config)).toBe(false);
  });

  it('config 为 undefined → false', () => {
    expect(shouldSkipRefresh(['/auth'], undefined)).toBe(false);
  });

  it('config.url 为 undefined → false', () => {
    expect(shouldSkipRefresh(['/auth'], createRequestConfig())).toBe(false);
  });

  it('URL exact 命中 skipRefreshUrl → true', () => {
    expect(shouldSkipRefresh(['/auth/login'], createRequestConfig({ url: '/auth/login' }))).toBe(
      true
    );
  });

  it('URL 以 prefix path 命中 skipRefreshUrl → true', () => {
    expect(shouldSkipRefresh(['/public'], createRequestConfig({ url: '/public/data' }))).toBe(true);
    expect(shouldSkipRefresh(['/auth'], createRequestConfig({ url: '/auth/login' }))).toBe(true);
  });

  it('中间段/子串路径不会跳过刷新', () => {
    expect(shouldSkipRefresh(['/auth'], createRequestConfig({ url: '/user/auth-history' }))).toBe(
      false
    );
    expect(shouldSkipRefresh(['/auth'], createRequestConfig({ url: '/authorization' }))).toBe(
      false
    );
    expect(
      shouldSkipRefresh(['/auth'], createRequestConfig({ url: '/gateway/user/auth/session' }))
    ).toBe(false);
    expect(
      shouldSkipRefresh(['/auth/login'], createRequestConfig({ url: '/api/auth/login' }))
    ).toBe(false);
  });

  it('URL 不匹配任何 skipRefreshUrl → false', () => {
    expect(shouldSkipRefresh(['/auth/login'], createRequestConfig({ url: '/api/profile' }))).toBe(
      false
    );
  });

  it('skipRefreshUrls 为空数组 → 始终 false', () => {
    expect(shouldSkipRefresh([], createRequestConfig({ url: '/auth/login' }))).toBe(false);
  });
});
