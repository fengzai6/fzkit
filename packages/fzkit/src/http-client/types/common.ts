import type { AxiosResponse } from 'axios';

/**
 * 传输层传给纯 dedupe 适配器的上下文快照，避免向 AxiosRequestConfig 写入私有字段。
 *
 * @internal
 */
export interface DedupeContext {
  authFingerprint: string;
  providerHeaders: Record<string, string> | null;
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
