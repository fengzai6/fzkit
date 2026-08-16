import axios from 'axios';
import type { AxiosInstance } from 'axios';
import { describe, expectTypeOf, it } from 'vitest';
import { createHttpClient } from '../../src';
import type {
  FzkitAxiosRequestConfig,
  FzkitInterceptedRequestConfig,
  HttpClientInstance,
  RequestDedupePolicy,
} from '../../src/http-client';

/**
 * P1 类型边界回归：请求级 dedupePolicy 只存在于 createHttpClient 实例，
 * 不再通过 declare module 全局扩展 axios。
 * 本文件的断言在 tsc（yarn type-check）阶段生效。
 */
describe('dedupe 类型边界', () => {
  it('普通 axios 实例与静态方法不再接受 dedupePolicy', () => {
    // @ts-expect-error 全局扩展已移除：普通 axios 配置不接受 dedupePolicy
    axios.create({ dedupePolicy: { enabled: true } });

    const neverCalled = () => {
      // @ts-expect-error 全局扩展已移除：普通 axios 请求配置不接受 dedupePolicy
      void axios.get('/x', { dedupePolicy: { enabled: false } });
      // @ts-expect-error 普通实例请求同样拒绝
      void axios.create().request({ url: '/x', dedupePolicy: { enabled: true } });
    };
    void neverCalled;
  });

  it('createHttpClient 实例的方法接受请求级 dedupePolicy', () => {
    const http = createHttpClient({ axiosConfig: {}, getAccessToken: () => 't' });

    const neverCalled = () => {
      http.get('/a', { dedupePolicy: { enabled: false } });
      http.request({ url: '/a', dedupePolicy: { enabled: true } });
      http.post('/a', { x: 1 }, { dedupePolicy: { enabled: true } });
      http.postForm('/a', { x: 1 }, { dedupePolicy: { enabled: true } });
      // 不带 dedupe 的普通配置仍命中 axios 原生签名
      http.get<{ ok: boolean }>('/a', { params: { q: 'plain' } }).then((r) => r.data.ok);
    };
    void neverCalled;
  });

  it('函数式调用形态同样接受 dedupePolicy（与运行时一致）', () => {
    const http = createHttpClient({ axiosConfig: {}, getAccessToken: () => 't' });

    const neverCalled = () => {
      // 配置形态：带 dedupePolicy 命中 FzkitCallable 的具体 overload
      http({ url: '/a', dedupePolicy: { enabled: true } });
      // url 形态：同样接受
      http('/a', { dedupePolicy: { enabled: false } });
      // 普通配置仍走原生签名
      http('/a', { params: { q: 'plain' } });
    };
    void neverCalled;
  });

  it('request 拦截器回调可读请求级 dedupePolicy，但不暴露内部 __* 状态', () => {
    const http = createHttpClient({ axiosConfig: {}, getAccessToken: () => 't' });
    http.interceptors.request.use((config) => {
      const enabled: boolean | undefined = config.dedupePolicy?.enabled;
      expectTypeOf(enabled).toEqualTypeOf<boolean | undefined>();
      return config;
    });

    const denyInternalState = () => {
      // @ts-expect-error 公开拦截器类型不暴露 fzkit 内部 __* 状态
      void ({} as FzkitInterceptedRequestConfig).__dedupeAuthFingerprint;
    };
    void denyInternalState;
  });

  it('HttpClientInstance 结构兼容 AxiosInstance，且保留 sse', () => {
    const http: HttpClientInstance = createHttpClient({
      axiosConfig: {},
      getAccessToken: () => 't',
    });
    const asPlain: AxiosInstance = http;
    expectTypeOf(http).toMatchTypeOf(asPlain);
    expectTypeOf(http.sse).toBeFunction();
  });

  it('FzkitAxiosRequestConfig / FzkitInterceptedRequestConfig 可从 http-client 入口导入', () => {
    const config: FzkitAxiosRequestConfig = { url: '/x', dedupePolicy: { enabled: true } };
    expectTypeOf(config.url).toEqualTypeOf<string | undefined>();
    expectTypeOf<FzkitInterceptedRequestConfig['dedupePolicy']>().toEqualTypeOf<
      RequestDedupePolicy | undefined
    >();
  });
});
