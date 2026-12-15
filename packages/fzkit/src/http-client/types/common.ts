import type { AxiosResponse } from 'axios';
import type { CredentialSnapshot } from '../../session';

/**
 * 请求内部状态（仅工厂内部使用，业务侧请勿写入）。
 *
 * @internal
 */
export interface InternalAxiosRequestState {
  /** 鉴权恢复重试标记：已走过 refresh（或冷却跳过）后的重放 */
  __authRetried?: boolean;
  /** 仅供下一次重放注入，不作为 recover 的输入（Axios 会复制配置）。 */
  __credentialReplay?: CredentialSnapshot;
  /**
   * 已用 store 最新 token 做过一次直重试（未 refresh）。
   * 用于避免 headersProvider 覆盖恢复后的 Authorization；
   * 若仍 401，允许继续走 refresh。
   */
  __authStoreRetried?: boolean;
  /** 通用重试计数 */
  __retryCount?: number;
  /** 内部标记：请求 headers 已完成注入，避免 dedupe / interceptor 重复处理 */
  __headersPrepared?: boolean;
  /**
   * 内部标记：鉴权 header 由工厂注入（非调用方显式传入）。
   * 通用重试时据此清除旧 token，以便重新 getAccessToken。
   */
  __tokenInjected?: boolean;
  /**
   * 内部记录：本次请求实际使用的 access token 原文（不含前缀）。
   * 用于判断 401 时 token 是否已落后于 store，避免误触发 refresh。
   */
  __accessTokenUsed?: string;
  /**
   * 调用方显式提供了鉴权 header（含空串与非空第三方 token）。
   * 表示非主会话路径：401 不 refresh、不注入 store token、不 onAuthFailure。
   */
  __explicitAuthorization?: boolean;
  /**
   * 默认 dedupe key 使用的鉴权指纹。
   * 在 headers 准备完成后写入，隔离不同身份的 in-flight GET。
   */
  __dedupeAuthFingerprint?: string;
  /**
   * 请求是在 refreshAccessToken 回调内部由同一 createHttpClient 发起。
   * 若该请求再遇到鉴权失败，不再进入 refresh，避免 refresh promise 自等待。
   */
  __insideRefreshAccessToken?: boolean;
  /**
   * 内部快照：headersProvider 本次返回值。
   * 仅用于 dedupe key，不含调用方显式 headers / 工厂 token 注入。
   */
  __dedupeProviderHeaders?: Record<string, string> | null;
}

/**
 * onBusinessResponse 的返回值类型。
 * - void：继续正常流程（表示成功）
 * - Error：抛出错误（表示业务失败）
 * - AxiosResponse：用完整响应形态（status/data/headers/config/statusText）替换原响应，不会二次触发 onBusinessResponse
 */
export type BusinessResponseResult = void | Error | AxiosResponse;

/**
 * 错误上下文，传递给 onError 钩子。
 */
export interface ErrorContext {
  /**
   * 错误来源类型。
   */
  type: 'request' | 'refresh';
}

/**
 * 自定义错误消息。
 */
export interface ErrorMessages {
  refreshTokenExpired?: string;
  loginExpired?: string;
}
