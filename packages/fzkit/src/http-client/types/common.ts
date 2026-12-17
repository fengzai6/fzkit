import type { AxiosResponse } from 'axios';
import type { CredentialSnapshot } from '../../session';

/**
 * 请求内部状态（仅工厂内部使用，业务侧请勿写入）。
 *
 * @internal
 */
export interface InternalAxiosRequestState {
  __authRetried?: boolean;
  /** 仅供下一次重放注入，不作为 recover 的输入（Axios 会复制配置）。 */
  __credentialReplay?: CredentialSnapshot;
  /** 通用重试计数 */
  __retryCount?: number;
  __tokenInjected?: boolean;
  /**
   * 默认 dedupe key 使用的鉴权指纹。
   * 在 headers 准备完成后写入，隔离不同身份的 in-flight GET。
   */
  __dedupeAuthFingerprint?: string;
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
