import type {
  AxiosInterceptorManager,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios';
import type { InternalAxiosRequestState } from './common';

// 本文件的泛型默认值（`D = any`、`T = any`）逐字对齐 axios 原生公开签名
// （AxiosRequestConfig<D = any>、get<T = any, R = AxiosResponse<T>, D = any>）。
// 不是随意写的 any：这些签名要与 AxiosInstance 做交叉并保持结构兼容，
// 且保证"普通配置命中原生签名、带 dedupePolicy 的配置命中本文件签名"时
// 两者的泛型默认行为完全一致（如 response.data 同为 any）。请勿改为 unknown
// 或移除默认值：前者会造成两种调用形态行为分叉，后者会让无推断来源的
// 调用（http.get(url)）编译失败。

/**
 * 请求级合并配置。
 * 仅允许覆盖 enabled；generateKey 只能在客户端级配置。
 */
export interface RequestDedupePolicy {
  /** 是否启用请求合并。覆盖客户端级 enabled。 */
  enabled?: boolean;
}

/**
 * createHttpClient 产物的请求配置：在 AxiosRequestConfig 基础上仅多一个
 * 请求级 dedupePolicy。不通过 declare module 全局扩展 axios，
 * 避免污染普通 axios 实例的类型。
 */
export interface FzkitAxiosRequestConfig<D = any> extends AxiosRequestConfig<D> {
  /**
   * 请求级合并策略。
   * 仅可覆盖 enabled，不能修改 generateKey。
   * 仅 createHttpClient 创建的实例生效。
   */
  dedupePolicy?: RequestDedupePolicy;
}

/**
 * 拦截器链内的请求配置形态（公开）：axios 内部字段 + 请求级 dedupePolicy。
 * 供 createHttpClient 实例的 request 拦截器回调使用。
 * 不包含 fzkit 内部状态（__* 字段）：内部实现细节不作为公开 API 暴露。
 */
export type FzkitInterceptedRequestConfig<D = any> = InternalAxiosRequestConfig<D> &
  FzkitAxiosRequestConfig<D>;

/**
 * 拦截器链内带 fzkit 内部状态的完整形态，仅供工厂内部使用。
 *
 * @internal
 */
export type FzkitInterceptedRequestConfigWithState<D = any> =
  FzkitInterceptedRequestConfig<D> & InternalAxiosRequestState;

/**
 * AxiosInstance 的可调用签名（实例直接以函数形式发起请求）。
 * Omit 会抹掉调用签名，因此与 Omit 结果做交叉时显式补回。
 *
 * 每个形态两条 overload、原生在前：
 * - 普通配置命中原生签名（原生泛型行为不变）
 * - 带 dedupePolicy 的对象字面量因 excess property 跳过原生签名，
 *   落到更具体的 FzkitAxiosRequestConfig 签名
 * 与运行时一致：函数式调用与 http.request / http.get 一样会经过 dedupe adapter。
 */
export interface FzkitCallable {
  <T = any, R = AxiosResponse<T>, D = any>(config: AxiosRequestConfig<D>): Promise<R>;
  <T = any, R = AxiosResponse<T>, D = any>(config: FzkitAxiosRequestConfig<D>): Promise<R>;
  <T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: AxiosRequestConfig<D>
  ): Promise<R>;
  <T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
}

/**
 * 仅 createHttpClient 实例拥有的请求方法签名：
 * 与 AxiosInstance 方法一一对应，只是 config 换成了 FzkitAxiosRequestConfig。
 * 与 AxiosInstance 做类型交叉后，带 dedupePolicy 的调用自动命中这些签名；
 * 普通配置仍命中 axios 原生签名（原生泛型行为不变）。
 */
export interface FzkitRequestMethods {
  request<T = any, R = AxiosResponse<T>, D = any>(
    config: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  get<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  delete<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  head<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  options<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  post<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  put<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  patch<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  postForm<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  putForm<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
  patchForm<T = any, R = AxiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: FzkitAxiosRequestConfig<D>
  ): Promise<R>;
}

/**
 * createHttpClient 实例的拦截器类型：
 * request 拦截器可读请求级 dedupePolicy（对齐此前全局扩展下的行为），
 * response 拦截器与 axios 原生一致。
 */
export interface FzkitInterceptorManagers {
  interceptors: {
    request: AxiosInterceptorManager<FzkitInterceptedRequestConfig>;
    response: AxiosInterceptorManager<AxiosResponse>;
  };
}
