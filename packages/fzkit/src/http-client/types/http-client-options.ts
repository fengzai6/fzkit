import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import type { Credential } from '../../session';
import type { TokenRefreshManager } from '../token-refresh-manager';
import type { BusinessResponseResult, ErrorContext, ErrorMessages } from './common';
import type { AccessTokenResult } from './token';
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
   * 默认：`method:baseURL:url:stableParams:headersProviderSnapshot:authFingerprint`
   *
   * 默认实现纳入：
   * - `headersProvider()` 返回值快照（`config.__dedupeProviderHeaders`，已剔除鉴权 header）
   * - 鉴权指纹（`config.__dedupeAuthFingerprint`：bare token / `__empty__` / `__none__`）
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

/**
 * refresh 冷却配置：二选一，不可同时传。
 * - 仅传 refreshCooldownMs：工厂内部创建 TokenRefreshManager
 * - 传 refreshManager + refreshScopeKey：使用外部共享 manager（冷却由其构造参数决定）
 */
type HttpClientRefreshControl =
  | {
      /**
       * 刷新 token 后的冷却期（毫秒）。
       * 冷却期内，使用旧 token 发出的请求收到 401 时会跳过刷新，直接使用新 token 重试。
       * 若请求已经使用最近一次刷新得到的 token 仍 401，可绕过当前冷却再刷新一次；
       * 绕过刷新后的 token 在同一冷却窗口内仍 401 时，不会继续强制刷新。
       * 默认 15000（15 秒）。
       *
       * 与 `refreshManager` 互斥；传外部 manager 时请在 `new TokenRefreshManager(ms)` 中配置冷却。
       */
      refreshCooldownMs?: number;
      refreshManager?: never;
      refreshScopeKey?: never;
    }
  | {
      refreshCooldownMs?: never;
      /**
       * 外部传入的 TokenRefreshManager 实例。
       * 用于多个客户端共享同一鉴权域的 refresh / 冷却状态。
       * 不传则自动创建独立实例。
       *
       * 与 `refreshCooldownMs` 互斥；外部 manager 的 cooldown 由构造参数决定。
       *
       * 共享 manager 时（同一鉴权域，勿跨 tenant/token 源）：
       * - 一次合并 refresh 事务的鉴权失败只会触发一次 onAuthFailure
       * - 使用发起该次 refresh 的 client 回调
       * - 共享 client 必须使用同一 token 数据源与等价 logout 行为
       * - 所有共享 client 必须传入相同的 refreshScopeKey
       */
      refreshManager: TokenRefreshManager;
      /**
       * 共享 manager 所属的鉴权域标识。
       * 同一 manager 的所有 client 必须使用严格相等的 key。
       */
      refreshScopeKey: string | symbol;
    };

/**
 * 创建 HTTP 客户端时可传入的配置。
 *
 * @typeParam T - getAccessToken / refreshAccessToken 的统一返回类型，
 *   默认为 `AccessTokenResult`。当 T 为 `AccessTokenDetail` 时启用主动刷新。
 */
type LegacyHttpClientOptions<T extends AccessTokenResult> = {
  /**
   * 透传给 axios.create 的初始化配置。
   */
  axiosConfig: AxiosRequestConfig;

  // ---- Token ----

  /**
   * 获取当前 access token。
   *
   * 返回 `string` 时仅注入 token，不做主动刷新判断。
   * 返回 `AccessTokenDetail` 时，会在 token 即将过期前主动触发刷新。
   */
  getAccessToken: () => T | Promise<T>;

  /**
   * access token 注入到请求头时使用的字段名。
   * 默认 `Authorization`。
   *
   * 判定/注入/显式鉴权都按该字段名（axios header 大小写不敏感）：
   * - 请求级显式传入该 header（含空串）→ 工厂不覆盖，401 / shouldRefreshByResponse 不走主会话恢复
   * - `headersProvider` 返回同名 header → 静默忽略
   * - 未显式传入时，由 `getAccessToken` / refresh 写回注入
   */
  accessTokenHeaderName?: string;

  /**
   * access token 的前缀。
   * 默认 `Bearer`。
   */
  accessTokenPrefix?: string;

  // ---- Auth failure ----

  /**
   * 刷新失败判定的业务 code 列表。
   *
   * 仅用于 `defaultIsRefreshFailure`：当 refresh 请求响应体存在 `data.code`
   * 且命中该列表时，视为刷新鉴权失败。
   *
   * 不会影响普通业务请求的鉴权识别；更通用的入口是 `isRefreshFailure`。
   * 默认假设响应体形状为 `{ code?: number }`。
   */
  refreshFailureCodes?: number[];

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
   * - 业务标识：从 store 读取 `{ 'x-tenant-id': tenantId }`
   *
   * 注意：
   * - 不得提供 `accessTokenHeaderName`（大小写不敏感）；若返回同名 header 会被静默忽略
   * - 鉴权 header 只来自请求级 headers、`getAccessToken` 或 refresh / store 直重试写回
   */
  headersProvider?: () => Record<string, string> | Promise<Record<string, string>>;

  /**
   * 触发刷新流程的 HTTP 状态码。
   * 默认 `401`。
   */
  unauthorizedStatusCode?: number;

  /**
   * 自定义错误消息，覆盖内部默认值。
   */
  errorMessages?: ErrorMessages;

  /**
   * 判断刷新 token 请求本身是否已经失败到需要退出登录。
   *
   * 默认行为：
   * - 非 AxiosError（编程错误 / 业务自定义 Error）不视为刷新鉴权失败
   * - AxiosError 无 response（网络错误）或状态码 >= 500 时不视为刷新失败
   * - 状态码 === unauthorizedStatusCode 时视为刷新失败
   * - 响应 data.code 在 refreshFailureCodes 列表中时视为刷新鉴权失败
   *
   * 若业务需要“refresh 抛 Error 即登出”，请自定义该函数。
   */
  isRefreshFailure?: (error: unknown) => boolean;

  // ---- Refresh ----

  /**
   * 自定义刷新逻辑，返回类型必须与 getAccessToken 一致。
   *
   * 库不缓存 token。若返回 AccessTokenDetail，业务必须把新 token / expiresAt
   * 写回 getAccessToken 使用的数据源，后续请求才会读到新过期时间。
   */
  refreshAccessToken?: () => T | Promise<T>;

  /**
   * 会话无关请求路径列表。
   *
   * 命中后：
   * - 不触发 refresh
   * - 不触发 onAuthFailure
   * - 不禁止首次主会话 token 注入（完全无鉴权请用请求级 Authorization: ""）
   *
   * 仅 exact / prefix 匹配，不是任意子串 includes，也不做中间段滑动匹配。
   * 例如配置 `/auth` 会匹配 `/auth`、`/auth/login`，
   * 但不会匹配 `/user/auth-history`、`/authorization`、`/api/auth/login`。
   */
  skipRefreshUrls?: string[];

  /**
   * 提前刷新的毫秒数，默认 0（不提前刷新）。
   * 设置为大于 0 的值时，会在 token 即将过期前主动触发刷新。
   */
  refreshBufferMs?: number;

  /**
   * 通过业务响应判断是否需要刷新 token。
   *
   * 仅主会话路径生效。以下请求即使返回 true 也不会 refresh / 注入 store token：
   * - 请求级显式鉴权 header（空串或非空，字段名为 `accessTokenHeaderName`）
   * - 命中 `skipRefreshUrls`
   * - 未启用 `refreshAccessToken`
   */
  shouldRefreshByResponse?: (response: AxiosResponse<unknown>) => boolean;

  // ---- Callbacks ----

  /**
   * 登录失效后的统一收尾回调。
   */
  onAuthFailure?: (error?: unknown) => void | Promise<void>;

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
   * - 刷新失败时可能为 AxiosError 或业务侧抛出的任意 Error
   * - 登录过期等内部构造的错误为普通 Error
   */
  onError?: (
    error: AxiosError | Error,
    context: ErrorContext
  ) => AxiosError | Error | void | Promise<AxiosError | Error | void>;
} & HttpClientRefreshControl;

/** @internal */
export const LEGACY_TOKEN_OPTIONS = [
  'getAccessToken',
  'refreshAccessToken',
  'refreshManager',
  'refreshScopeKey',
  'refreshCooldownMs',
  'onAuthFailure',
  'refreshBufferMs',
  'refreshFailureCodes',
  'isRefreshFailure',
  'errorMessages',
] as const;

type LegacyTokenOption = (typeof LEGACY_TOKEN_OPTIONS)[number];

/** 共享凭据模式只对无请求体的 GET、HEAD、OPTIONS 自动恢复一次。 */
export type HttpClientOptions<T extends AccessTokenResult = AccessTokenResult> =
  | (LegacyHttpClientOptions<T> & { credential?: never })
  | (Omit<LegacyHttpClientOptions<T>, 'axiosConfig' | LegacyTokenOption> & {
      [K in LegacyTokenOption]?: never;
    } & {
      credential: Credential;
      axiosConfig?: AxiosRequestConfig;
    });

/**
 * 补齐默认值后的完整配置类型，仅供内部使用。
 *
 * @internal
 */
type ResolvedHttpClientOptionKeys =
  | 'accessTokenHeaderName'
  | 'accessTokenPrefix'
  | 'refreshFailureCodes'
  | 'unauthorizedStatusCode'
  | 'errorMessages'
  | 'isRefreshFailure'
  | 'skipRefreshUrls'
  | 'refreshBufferMs'
  | 'shouldRefreshByResponse';

type ResolvedHttpClientOptionOverrides<T extends AccessTokenResult> = {
  [K in ResolvedHttpClientOptionKeys]-?: NonNullable<HttpClientOptions<T>[K]>;
};

/** @internal */
export type ResolvedHttpClientOptions<T extends AccessTokenResult = AccessTokenResult> = Omit<
  HttpClientOptions<T>,
  ResolvedHttpClientOptionKeys
> &
  ResolvedHttpClientOptionOverrides<T>;
