import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import type { Credential } from '../../session';
import type { BusinessResponseResult, ErrorContext } from './common';
import type { AxiosInstance } from 'axios';
import type { SseOptions, SseSubscription } from '../sse/types';
import type {
  FzkitCallable,
  FzkitInterceptorManagers,
  FzkitRequestMethods,
} from './fzkit-request-config';

export type { RequestDedupePolicy } from './fzkit-request-config';

/**
 * createHttpClient 的返回类型。
 *
 * 通过类型交叉为实例的请求方法补充 FzkitAxiosRequestConfig（请求级 dedupePolicy），
 * 不通过 declare module 全局扩展 axios：普通 axios 实例不感知该字段。
 * 带 dedupePolicy 的调用自动命中 FzkitRequestMethods 签名，
 * 普通配置仍命中 axios 原生签名（原生泛型行为不变）。
 * interceptors 经 Omit + 品牌化替换（交集无法覆盖已有属性），
 * 使 request 拦截器回调可读请求级 dedupePolicy；调用签名经 FzkitCallable 补回。
 */
export type HttpClientInstance = Omit<AxiosInstance, 'interceptors'> &
  FzkitCallable &
  FzkitRequestMethods &
  FzkitInterceptorManagers & {
    sse(url: string, options?: SseOptions): SseSubscription;
  };

/**
 * 请求合并配置。
 */
export interface DedupePolicy {
  /** 是否启用请求合并。默认 false。仅合并 GET 请求。 */
  enabled?: boolean;

  /**
   * 自定义合并 key 生成器。
   * 默认：`method:baseURL:url:allowAbsoluteUrls:responseType:responseEncoding:stableParams:headersProviderSnapshot:authFingerprint`
   *
   * 默认实现纳入：
   * - `headersProvider()` 返回值快照（已剔除鉴权 header）
   * - 鉴权指纹：未配置 `credential` 时为 `bare token` / `__empty__` / `__none__`；配置 `credential` 时前置 `<version>:` 或 `explicit:`（如 `0:<token>`、`explicit:<token>`）
   * 不纳入调用方 `config.headers` 原文。
   * params 稳定序列化支持 plain object / array / URLSearchParams / Date / Map / Set；
   * 循环引用会抛错，避免误合并。
   */
  generateKey?: (config: AxiosRequestConfig) => string;
}

/**
 * 重试策略配置。
 */
export interface RetryPolicy {
  /**
   * 最大重试次数（不含首次请求）。默认 0（不重试）。
   * 硬上限 10：更大的值会被 clamp，防止配置成请求风暴。
   * 非整数会向下取整；取整后小于 1 时视为未启用。
   * 非有限数（NaN/Infinity）或负数视为未启用。
   */
  maxRetries?: number;

  /**
   * 判断是否需要重试。
   * 默认：网络错误（无 response）或 5xx 状态码时重试；用户取消不重试。
   */
  shouldRetry?: (error: unknown, retryCount: number) => boolean;

  /**
   * 计算重试延迟（毫秒）。
   * 默认：指数退避，公式 `1000 * 2^retryCount`，上限 30 秒。
   * 返回非有限数（NaN/Infinity）或负数时，按 0ms 处理。
   * shouldRetry / retryDelay 抛错会停止重试，并进入 onError({ type: "request" })。
   */
  retryDelay?: (retryCount: number) => number;
}

export type AuthReplayPolicy = {
  methods?: 'all' | readonly string[];
  shouldReplay?: (config: Readonly<AxiosRequestConfig>) => boolean;
};

export interface HttpClientOptions {
  axiosConfig?: AxiosRequestConfig;
  credential?: Credential;
  authReplayPolicy?: AuthReplayPolicy;

  /**
   * access token 注入到请求头时使用的字段名。
   * 默认 `Authorization`。
   *
   * 判定/注入/显式鉴权都按该字段名（axios header 大小写不敏感）：
   * - 请求级显式传入该 header（含空串）→ 工厂不覆盖，401 / shouldRefreshByResponse 不走主会话恢复
   * - `headersProvider` 返回同名 header → 静默忽略
   * - 未显式传入时，由 `credential` 注入
   */
  accessTokenHeaderName?: string;

  /**
   * access token 的前缀。
   * 默认 `Bearer`。
   */
  accessTokenPrefix?: string;

  /**
   * 通用重试策略。
   * 默认不重试（maxRetries: 0）。
   */
  retryPolicy?: RetryPolicy;

  /**
   * 请求合并策略。
   * 默认关闭（enabled: false）。
   */
  dedupePolicy?: DedupePolicy;

  /**
   * 运行时动态 headers 提供者。
   *
   * 每次请求时调用，返回的 headers 会合并到请求中。
   * 支持同步或异步返回。
   *
   * 典型场景：
   * - 请求追踪：`{ 'x-trace-id': crypto.randomUUID() }`
   *
   * 注意：
   * - 不得提供 `accessTokenHeaderName`（大小写不敏感）；若返回同名 header 会被静默忽略
   * - 鉴权 header 只来自请求级 headers、`credential`
   */
  headersProvider?: () => Record<string, string> | Promise<Record<string, string>>;

  /**
   * 触发刷新流程的 HTTP 状态码。
   * 默认 `401`。
   */
  unauthorizedStatusCode?: number;

  /**
   * 会话无关请求路径列表。
   *
   * 命中后：
   * - 不触发响应鉴权恢复；读取凭据时仍可能按时间续期
   * - 不禁止首次主会话 token 注入（完全无鉴权请用请求级 Authorization: ""）
   *
   * 仅 exact / prefix 匹配，不是任意子串 includes，也不做中间段滑动匹配。
   * 例如配置 `/auth` 会匹配 `/auth`、`/auth/login`，
   * 但不会匹配 `/user/auth-history`、`/authorization`、`/api/auth/login`。
   */
  skipRefreshUrls?: string[];

  /**
   * 通过业务响应判断是否需要刷新 token。
   *
   * 仅主会话路径生效。以下请求即使返回 true 也不会 refresh / 注入 store token：
   * - 请求级显式鉴权 header（空串或非空，字段名为 `accessTokenHeaderName`）
   * - 命中 `skipRefreshUrls`
   * - 未提供 `credential`
   */
  shouldRefreshByResponse?: (response: AxiosResponse<unknown>) => boolean;

  /**
   * 业务响应拦截器。
   * - 返回 void：继续正常流程（表示成功）
   * - 返回 Error：抛出错误（表示业务失败）
   * - throw Error / 非 Error：与返回 Error 一样，统一进入 onError({ type: "request" })
   * - 返回完整 AxiosResponse 形态：用新响应替换原响应，不会二次触发 onBusinessResponse
   * - 可以是 async
   */
  onBusinessResponse?: (
    response: AxiosResponse<unknown>
  ) => BusinessResponseResult | Promise<BusinessResponseResult>;

  /**
   * 全局错误钩子。
   * - 返回 Error：用新错误替换原错误
   * - 返回 void：继续抛出原错误
   * - 可以是 async
   *
   * error 类型为 AxiosError | Error：
   * - 请求失败时为 AxiosError，可通过 axios.isAxiosError(error) 收敛访问 response/config
   * - 内置 `createCredential` 刷新失败时为 `CredentialError`（`code: 'refresh-failed' | 'expired'`，原始异常位于 `.cause`）；自定义 `Credential` 在 `recover()` 中抛出的非状态类错误也会按 `'refresh'` 归类，发送前 `getCredential()` 阶段如需归类为 `'refresh'` 须抛出 `CredentialError('refresh-failed' | 'expired')`
   * - 已清理、递归刷新等非刷新状态错误归类为 `'request'`
   */
  onError?: (
    error: AxiosError | Error,
    context: ErrorContext
  ) => AxiosError | Error | void | Promise<AxiosError | Error | void>;
}
