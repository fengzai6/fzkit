import type { AxiosResponse } from 'axios';

/**
 * 请求内部状态（仅工厂内部使用，业务侧请勿写入）。
 *
 * @internal
 */
export interface RequestRetryState {
  /** token 刷新重试标记 */
  _retry?: boolean;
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
