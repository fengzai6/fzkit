import { DEFAULT_MESSAGES, SESSION_RECOVERY_RESULT } from './constants';
import { REFRESH_SKIPPED, TokenRefreshManager } from './token-refresh-manager';
import type { AccessTokenResult } from './types/token';
import { cloneError, normalizeError } from './utils/error';
import { normalizeTokenResult } from './utils/token';

export interface SessionRecoveryState {
  usedToken: string;
  retriedWithStoreToken: boolean;
  retriedAfterRefresh: boolean;
}

export type SessionRecoveryResult =
  | {
      type: typeof SESSION_RECOVERY_RESULT.retry;
      token: string;
      retriedWithStoreToken: boolean;
      retriedAfterRefresh: boolean;
    }
  | { type: typeof SESSION_RECOVERY_RESULT.reject }
  | { type: typeof SESSION_RECOVERY_RESULT.loginExpired }
  | { type: typeof SESSION_RECOVERY_RESULT.authFailure; error?: Error; handled: boolean }
  | { type: typeof SESSION_RECOVERY_RESULT.transientFailure; error: Error; handled: boolean };

type RefreshResult =
  | { type: 'success'; result: AccessTokenResult | typeof REFRESH_SKIPPED }
  | { type: typeof SESSION_RECOVERY_RESULT.authFailure; error?: Error; owner: symbol }
  | { type: typeof SESSION_RECOVERY_RESULT.transientFailure; error: Error; owner: symbol };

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

    let result: AccessTokenResult | undefined;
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
        try {
          await rejectRefreshAuthFailure();
        } catch (handledError) {
          throw {
            type: SESSION_RECOVERY_RESULT.authFailure,
            error: normalizeError(handledError),
            owner: refreshOwner,
          };
        }
      }
      try {
        await rejectRefreshError(normalizeError(error));
      } catch (handledError) {
        throw {
          type: SESSION_RECOVERY_RESULT.transientFailure,
          error: normalizeError(handledError),
          owner: refreshOwner,
        };
      }
    }

    if (!normalizeTokenResult(result!).token) {
      try {
        await rejectRefreshAuthFailure();
      } catch (handledError) {
        throw {
          type: SESSION_RECOVERY_RESULT.authFailure,
          error: normalizeError(handledError),
          owner: refreshOwner,
        };
      }
    }

    return result!;
  };

  const refresh = async (options: { ignoreCooldown?: boolean } = {}): Promise<RefreshResult> => {
    if (!refreshEnabled || !requestRefreshAccessToken) {
      return {
        type: SESSION_RECOVERY_RESULT.transientFailure,
        error: new Error(DEFAULT_MESSAGES.refreshDisabled),
        owner: refreshOwner,
      };
    }

    const sharedRefreshPromise = refreshManager.runRefresh(
      () => runOwnRefreshTask(),
      refreshOwner,
      options
    );
    void sharedRefreshPromise.catch(() => {});

    try {
      return { type: 'success', result: await sharedRefreshPromise };
    } catch (error) {
      const recoveryError = error as Partial<RefreshResult>;
      if (
        recoveryError.type === SESSION_RECOVERY_RESULT.authFailure ||
        recoveryError.type === SESSION_RECOVERY_RESULT.transientFailure
      ) {
        return {
          ...recoveryError,
          error: recoveryError.error ? cloneError(recoveryError.error) : undefined,
        } as RefreshResult;
      }
      return {
        type: SESSION_RECOVERY_RESULT.transientFailure,
        error: normalizeError(cloneError(normalizeError(error))),
        owner: refreshOwner,
      };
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

    const isJoiningOtherClient = () =>
      refreshManager.isRefreshing() && refreshManager.getRefreshingOwner() !== refreshOwner;
    let joinedOtherClientRefresh = isJoiningOtherClient();
    let refreshOutcome = await refresh();

    if (refreshOutcome.type === 'success' && refreshOutcome.result === REFRESH_SKIPPED) {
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

      if (
        storeToken === state.usedToken &&
        storeToken === lastRefreshToken &&
        !refreshManager.wasLastRefreshCooldownBypass()
      ) {
        // 读取 store 期间，其他 client 可能已经开始刷新。
        joinedOtherClientRefresh = isJoiningOtherClient();
        refreshOutcome = await refresh({ ignoreCooldown: true });
      } else {
        return {
          type: SESSION_RECOVERY_RESULT.retry,
          token: storeToken,
          retriedWithStoreToken: state.retriedWithStoreToken,
          retriedAfterRefresh: true,
        };
      }
    }

    if (refreshOutcome.type !== 'success') {
      if (refreshOutcome.type === SESSION_RECOVERY_RESULT.authFailure) {
        return {
          type: SESSION_RECOVERY_RESULT.authFailure,
          error: refreshOutcome.error,
          handled: true,
        };
      }
      return {
        type: SESSION_RECOVERY_RESULT.transientFailure,
        error: refreshOutcome.error,
        handled: true,
      };
    }

    const refreshResult = refreshOutcome.result;
    if (refreshResult === REFRESH_SKIPPED) {
      return { type: SESSION_RECOVERY_RESULT.reject };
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
