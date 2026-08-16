/**
 * HTTP 与 SSE 两条传输路径共享的会话鉴权装配逻辑：
 * token 获取、主动刷新判定与执行、恢复终态错误消息构造。
 * 两条路径只保留各自的"形态"差异（AxiosHeaders/config vs Headers/决策）。
 *
 * @internal
 */
import { DEFAULT_MESSAGES, SESSION_RECOVERY_RESULT } from '../constants';
import type { ErrorMessages } from '../types/common';
import type { AccessTokenResult } from '../types/token';
import { shouldSkipRefreshUrl } from './refresh';
import { isTokenExpiringSoon, normalizeTokenResult } from './token';

/** sessionRecovery.refresh() 的结构化结果（只声明本 helper 需要的字段） */
export type SessionRefreshOutcome =
  | { type: 'success'; result: unknown }
  | { type: typeof SESSION_RECOVERY_RESULT.authFailure; error?: Error; owner?: symbol }
  | { type: typeof SESSION_RECOVERY_RESULT.transientFailure; error?: Error; owner?: symbol };

export interface ResolveSessionAuthorizationOptions<T extends AccessTokenResult> {
  getAccessToken: () => T | Promise<T>;
  refreshEnabled: boolean;
  refreshBufferMs: number;
  skipRefreshUrls: string[];
  refresh: () => Promise<SessionRefreshOutcome>;
  /**
   * notify：fire-and-forget 主动刷新，不阻塞当前操作（HTTP 请求路径）；
   * await：阻塞式刷新，成功后重读 store 用新 token，鉴权失败给出终态错误（SSE 建连路径）
   */
  refreshMode: 'notify' | 'await';
}

export interface ResolvedSessionAuthorization {
  /** 待注入的裸 token（无前缀） */
  token?: string;
  /** await 模式下主动 refresh 鉴权失败：不带旧 token 发起操作 */
  terminalError?: unknown;
}

/**
 * 读取主会话 token，并在即将过期时按模式触发主动刷新。
 * 显式鉴权意图（调用方自带 header）由调用方在进入本函数前处理。
 */
export const resolveSessionAuthorization = async <T extends AccessTokenResult>(
  options: ResolveSessionAuthorizationOptions<T>,
  requestUrl: string
): Promise<ResolvedSessionAuthorization> => {
  const { getAccessToken, refreshEnabled, refreshBufferMs, skipRefreshUrls, refresh, refreshMode } =
    options;

  const tokenDetails = normalizeTokenResult(await getAccessToken());
  const proactiveDue =
    refreshEnabled &&
    Boolean(tokenDetails.token && tokenDetails.expiresAt) &&
    refreshBufferMs > 0 &&
    isTokenExpiringSoon(tokenDetails.expiresAt as Date, refreshBufferMs) &&
    !shouldSkipRefreshUrl(skipRefreshUrls, requestUrl);

  if (!proactiveDue) {
    return { token: tokenDetails.token || undefined };
  }

  if (refreshMode === 'notify') {
    // fire-and-forget：refresh 管线内部已处理 onError/onAuthFailure，这里仅吞掉 rejection
    void refresh();
    return { token: tokenDetails.token || undefined };
  }

  const refreshResult = await refresh();
  if (refreshResult.type === SESSION_RECOVERY_RESULT.authFailure) {
    return {
      terminalError: refreshResult.error ?? new Error(DEFAULT_MESSAGES.refreshTokenExpired),
    };
  }
  if (refreshResult.type === 'success') {
    const afterRefresh = normalizeTokenResult(await getAccessToken());
    return { token: afterRefresh.token || tokenDetails.token || undefined };
  }
  // 瞬时失败：沿用当前 token，让重连周期内自然恢复
  return { token: tokenDetails.token || undefined };
};

/**
 * 会话恢复终态（loginExpired / authFailure）的统一错误消息构造。
 */
export const buildRecoveryTerminalError = (
  type: typeof SESSION_RECOVERY_RESULT.loginExpired | typeof SESSION_RECOVERY_RESULT.authFailure,
  errorMessages?: ErrorMessages
): Error =>
  new Error(
    type === SESSION_RECOVERY_RESULT.loginExpired
      ? (errorMessages?.loginExpired ?? DEFAULT_MESSAGES.loginExpired)
      : (errorMessages?.refreshTokenExpired ?? DEFAULT_MESSAGES.refreshTokenExpired)
  );
