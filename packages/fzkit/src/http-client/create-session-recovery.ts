import { DEFAULT_MESSAGES, SESSION_RECOVERY_RESULT } from './constants';
import { REFRESH_SKIPPED, TokenRefreshManager } from './token-refresh-manager';
import type { AccessTokenResult } from './types/token';
import { cloneError, normalizeError } from './utils/error';
import { normalizeTokenResult } from './utils/token';

interface SessionRecoveryState {
  usedToken: string;
  retriedWithStoreToken: boolean;
  retriedAfterRefresh: boolean;
}

type SessionRecoveryResult =
  | {
      type: typeof SESSION_RECOVERY_RESULT.retry;
      token: string;
      retriedWithStoreToken: boolean;
      retriedAfterRefresh: boolean;
    }
  | { type: typeof SESSION_RECOVERY_RESULT.reject }
  | { type: typeof SESSION_RECOVERY_RESULT.loginExpired };

interface CreateSessionRecoveryOptions<T extends AccessTokenResult> {
  getAccessToken: () => T | Promise<T>;
  refreshAccessToken?: () => T | Promise<T>;
  refreshManager: TokenRefreshManager;
  refreshOwner: symbol;
  isRefreshFailure: (error: unknown) => boolean;
  rejectRefreshAuthFailure: () => Promise<never>;
  rejectRefreshError: (error: Error) => Promise<never>;
}

/**
 * 协调同一鉴权域的 refresh 与 401 后 token 恢复决策。
 * 只返回下一步动作，不处理 Axios config、headers 或请求重放。
 *
 * @internal
 */
export const createSessionRecovery = <T extends AccessTokenResult>({
  getAccessToken,
  refreshAccessToken: requestRefreshAccessToken,
  refreshManager,
  refreshOwner,
  isRefreshFailure,
  rejectRefreshAuthFailure,
  rejectRefreshError,
}: CreateSessionRecoveryOptions<T>) => {
  let refreshAccessTokenDepth = 0;
  const refreshEnabled = requestRefreshAccessToken !== undefined;

  const runOwnRefreshTask = async (): Promise<AccessTokenResult> => {
    if (!requestRefreshAccessToken) {
      throw new Error(DEFAULT_MESSAGES.refreshDisabled);
    }

    let result: AccessTokenResult;
    try {
      let refreshResult: T | Promise<T>;
      refreshAccessTokenDepth += 1;
      try {
        refreshResult = requestRefreshAccessToken();
      } finally {
        queueMicrotask(() => {
          refreshAccessTokenDepth -= 1;
        });
      }
      result = await refreshResult;
    } catch (error) {
      if (isRefreshFailure(error)) {
        await rejectRefreshAuthFailure();
      }

      throw await rejectRefreshError(normalizeError(error));
    }

    if (!normalizeTokenResult(result).token) {
      await rejectRefreshAuthFailure();
    }

    return result;
  };

  const refresh = async (): Promise<AccessTokenResult | typeof REFRESH_SKIPPED> => {
    if (!refreshEnabled || !requestRefreshAccessToken) {
      throw new Error(DEFAULT_MESSAGES.refreshDisabled);
    }

    const sharedRefreshPromise = refreshManager.runRefresh(
      () => runOwnRefreshTask(),
      refreshOwner
    );
    void sharedRefreshPromise.catch(() => {});

    try {
      return await sharedRefreshPromise;
    } catch (error) {
      throw cloneError(error);
    }
  };

  const recoverUnauthorized = async (
    state: SessionRecoveryState
  ): Promise<SessionRecoveryResult> => {
    if (state.retriedAfterRefresh) {
      return { type: SESSION_RECOVERY_RESULT.reject };
    }

    const latestFromStore = normalizeTokenResult(await getAccessToken()).token;
    if (
      !state.retriedWithStoreToken &&
      latestFromStore &&
      state.usedToken &&
      latestFromStore !== state.usedToken
    ) {
      return {
        type: SESSION_RECOVERY_RESULT.retry,
        token: latestFromStore,
        retriedWithStoreToken: true,
        retriedAfterRefresh: false,
      };
    }

    const joinedOtherClientRefresh =
      refreshManager.isRefreshing() && refreshManager.getRefreshingOwner() !== refreshOwner;
    const refreshResult = await refresh();

    if (refreshResult === REFRESH_SKIPPED) {
      const storeToken = normalizeTokenResult(await getAccessToken()).token;
      const lastRefreshToken = normalizeTokenResult(refreshManager.getLastRefreshResult()).token;

      if (!storeToken) {
        return { type: SESSION_RECOVERY_RESULT.loginExpired };
      }

      if (
        storeToken === state.usedToken &&
        (!lastRefreshToken || storeToken !== lastRefreshToken)
      ) {
        return { type: SESSION_RECOVERY_RESULT.reject };
      }

      return {
        type: SESSION_RECOVERY_RESULT.retry,
        token: storeToken,
        retriedWithStoreToken: state.retriedWithStoreToken,
        retriedAfterRefresh: true,
      };
    }

    if (joinedOtherClientRefresh) {
      const storeToken = normalizeTokenResult(await getAccessToken()).token;
      if (!storeToken || storeToken === state.usedToken) {
        return { type: SESSION_RECOVERY_RESULT.reject };
      }

      return {
        type: SESSION_RECOVERY_RESULT.retry,
        token: storeToken,
        retriedWithStoreToken: state.retriedWithStoreToken,
        retriedAfterRefresh: true,
      };
    }

    const token = normalizeTokenResult(refreshResult).token;
    if (!token) {
      return { type: SESSION_RECOVERY_RESULT.loginExpired };
    }

    return {
      type: SESSION_RECOVERY_RESULT.retry,
      token,
      retriedWithStoreToken: state.retriedWithStoreToken,
      retriedAfterRefresh: true,
    };
  };

  return {
    isRefreshEnabled: () => refreshEnabled,
    isInsideRefreshCallback: () => refreshAccessTokenDepth > 0,
    refresh,
    recoverUnauthorized,
  };
};
