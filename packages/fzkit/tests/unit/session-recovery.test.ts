import { describe, expect, it, vi } from 'vitest';
import { createSessionRecovery } from '../../src/http-client/create-session-recovery';
import { TokenRefreshManager } from '../../src/http-client/token-refresh-manager';

const createRecovery = (
  options: {
    getAccessToken?: () => Promise<string | null>;
    refreshAccessToken?: () => Promise<string | null>;
    refreshManager?: TokenRefreshManager;
    refreshOwner?: symbol;
    isRefreshFailure?: (error: unknown) => boolean;
    rejectRefreshAuthFailure?: () => Promise<never>;
    rejectRefreshError?: (error: Error) => Promise<never>;
  } = {}
) =>
  createSessionRecovery({
    getAccessToken: options.getAccessToken ?? (async () => 'latest-token'),
    refreshAccessToken: options.refreshAccessToken ?? (async () => 'refreshed-token'),
    refreshManager: options.refreshManager ?? new TokenRefreshManager(15_000),
    refreshOwner: options.refreshOwner ?? Symbol('test-owner'),
    isRefreshFailure: options.isRefreshFailure ?? (() => false),
    rejectRefreshAuthFailure:
      options.rejectRefreshAuthFailure ??
      (async () => {
        throw new Error('refresh auth failure');
      }),
    rejectRefreshError:
      options.rejectRefreshError ??
      (async (error) => {
        throw error;
      }),
  });

describe('createSessionRecovery', () => {
  it('请求使用的 token 落后于 store 时，先用最新 token 重试而不刷新', async () => {
    const refreshAccessToken = vi.fn(async () => 'refreshed-token');
    const recovery = createRecovery({
      getAccessToken: async () => 'latest-token',
      refreshAccessToken,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'stale-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({
      type: 'retry',
      token: 'latest-token',
      retriedWithStoreToken: true,
      retriedAfterRefresh: false,
    });
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('已经用 refresh 后 token 重放过的请求不再进入恢复流程', async () => {
    const refreshAccessToken = vi.fn(async () => 'refreshed-token');
    const recovery = createRecovery({
      getAccessToken: async () => 'latest-token',
      refreshAccessToken,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'latest-token',
        retriedWithStoreToken: true,
        retriedAfterRefresh: true,
      })
    ).resolves.toEqual({ type: 'reject' });
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('冷却期内 store 没有 token 时返回 login-expired', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'last-refresh-token');
    const recovery = createRecovery({
      getAccessToken: async () => null,
      refreshManager: manager,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({ type: 'login-expired' });
  });

  it('冷却期内 store 仍是旧 token 时拒绝重试', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'new-token');
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshManager: manager,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({ type: 'reject' });
  });

  it('冷却期内正在使用最新刷新 token 时继续重试', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'new-token');
    const recovery = createRecovery({
      getAccessToken: async () => 'new-token',
      refreshManager: manager,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'new-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({
      type: 'retry',
      token: 'new-token',
      retriedWithStoreToken: false,
      retriedAfterRefresh: true,
    });
  });

  it('加入其他 client 的刷新后从共享 store 读取新 token', async () => {
    const manager = new TokenRefreshManager(0);
    const owner = Symbol('leader');
    let accessToken = 'old-token';
    let releaseRefresh: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const leader = createRecovery({
      getAccessToken: async () => accessToken,
      refreshAccessToken: async () => {
        await refreshStarted;
        accessToken = 'new-token';
        return accessToken;
      },
      refreshManager: manager,
      refreshOwner: owner,
    });
    const waiter = createRecovery({
      getAccessToken: async () => accessToken,
      refreshManager: manager,
      refreshOwner: Symbol('waiter'),
    });

    const leaderRefresh = leader.refresh();
    await vi.waitFor(() => {
      expect(manager.isRefreshing()).toBe(true);
    });
    const waiterRecovery = waiter.recoverUnauthorized({
      usedToken: 'old-token',
      retriedWithStoreToken: false,
      retriedAfterRefresh: false,
    });

    releaseRefresh!();
    await leaderRefresh;

    await expect(waiterRecovery).resolves.toEqual({
      type: 'retry',
      token: 'new-token',
      retriedWithStoreToken: false,
      retriedAfterRefresh: true,
    });
  });

  it('自身刷新成功后返回新 token 重试', async () => {
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => 'new-token',
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({
      type: 'retry',
      token: 'new-token',
      retriedWithStoreToken: false,
      retriedAfterRefresh: true,
    });
  });

  it('刷新返回空 token 时执行鉴权失败收尾', async () => {
    const rejectRefreshAuthFailure = vi.fn(async () => {
      throw new Error('empty refresh token');
    });
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => '',
      rejectRefreshAuthFailure,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).rejects.toThrow('empty refresh token');
    expect(rejectRefreshAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('刷新错误按 isRefreshFailure 选择鉴权或普通错误收尾', async () => {
    const authError = new Error('refresh unauthorized');
    const rejectRefreshAuthFailure = vi.fn(async () => {
      throw new Error('auth failure');
    });
    const rejectRefreshError = vi.fn(async (error: Error) => {
      throw new Error(`refresh error: ${error.message}`);
    });
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => {
        throw authError;
      },
      isRefreshFailure: (error) => error === authError,
      rejectRefreshAuthFailure,
      rejectRefreshError,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).rejects.toThrow('auth failure');
    expect(rejectRefreshAuthFailure).toHaveBeenCalledTimes(1);
    expect(rejectRefreshError).not.toHaveBeenCalled();

    const networkRecovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => {
        throw new Error('network down');
      },
      rejectRefreshAuthFailure,
      rejectRefreshError,
    });

    await expect(
      networkRecovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).rejects.toThrow('refresh error: network down');
    expect(rejectRefreshError).toHaveBeenCalledTimes(1);
  });
});
