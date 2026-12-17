import { describe, expect, it } from 'vitest';
import { resolveHttpClientOptions } from '../../src/http-client/resolve-http-client-options';

describe('resolveHttpClientOptions', () => {
  it('保留原型 getter 提供的重试和合并策略', () => {
    class Options {
      get retryPolicy() {
        return { maxRetries: 2 };
      }
      get dedupePolicy() {
        return { enabled: true };
      }
    }
    const resolved = resolveHttpClientOptions(new Options());
    expect(resolved.retryPolicy?.maxRetries).toBe(2);
    expect(resolved.dedupePolicy?.enabled).toBe(true);
  });

  it('忽略显式 undefined，并补齐内部默认值', () => {
    const resolved = resolveHttpClientOptions({
      axiosConfig: { baseURL: '/api' },
      accessTokenHeaderName: undefined,
      accessTokenPrefix: undefined,
    });

    expect(resolved.accessTokenHeaderName).toBe('Authorization');
    expect(resolved.accessTokenPrefix).toBe('Bearer');
    expect(resolved.credential).toBeUndefined();
    expect(resolved.skipRefreshUrls).toEqual([]);
    expect(resolved.shouldRefreshByResponse({} as never)).toBe(false);
  });
});
