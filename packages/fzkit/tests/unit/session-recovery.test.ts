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

  it('冷却检查期间 store 更新时复用新 token，不触发额外刷新', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'token-1');
    const refreshAccessToken = vi.fn(async () => 'unexpected');
    const recovery = createRecovery({
      getAccessToken: vi.fn(async () => 'token-2').mockResolvedValueOnce('token-1'),
      refreshAccessToken,
      refreshManager: manager,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'token-1',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toMatchObject({ type: 'retry', token: 'token-2' });
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('冷却期内最新刷新 token 被拒绝时再刷新一次', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'new-token');
    const refreshAccessToken = vi.fn(async () => 'newer-token');
    const recovery = createRecovery({
      getAccessToken: async () => 'new-token',
      refreshManager: manager,
      refreshAccessToken,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'new-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({
      type: 'retry',
      token: 'newer-token',
      retriedWithStoreToken: false,
      retriedAfterRefresh: true,
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('冷却期绕过刷新得到的新 token 仍 401 后，不再继续绕过冷却刷新', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'token-1');
    await manager.runRefresh(async () => 'token-2', undefined, { ignoreCooldown: true });
    const refreshAccessToken = vi.fn(async () => 'token-3');
    const recovery = createRecovery({
      getAccessToken: async () => 'token-2',
      refreshManager: manager,
      refreshAccessToken,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'token-2',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toEqual({
      type: 'retry',
      token: 'token-2',
      retriedWithStoreToken: false,
      retriedAfterRefresh: true,
    });
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('并发绕过冷却时，等待方在共享 store 未更新时拒绝重试', async () => {
    const manager = new TokenRefreshManager(15_000);
    await manager.runRefresh(async () => 'token-1');
    const refreshAccessToken = vi.fn(async () => 'token-2');
    const options = {
      getAccessToken: async () => 'token-1',
      refreshAccessToken,
      refreshManager: manager,
    };
    const state = {
      usedToken: 'token-1',
      retriedWithStoreToken: false,
      retriedAfterRefresh: false,
    };
    const [leader, waiter] = await Promise.all([
      createRecovery(options).recoverUnauthorized(state),
      createRecovery(options).recoverUnauthorized(state),
    ]);

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(leader).toMatchObject({ type: 'retry', token: 'token-2' });
    expect(waiter).toEqual({ type: 'reject' });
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

  it('刷新返回空 token 时返回 auth-failure', async () => {
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => '',
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toMatchObject({
      type: 'auth-failure',
      handled: true,
      error: { message: 'refresh auth failure' },
    });
  });

  it('刷新错误按 isRefreshFailure 返回 auth-failure 或 transient-failure', async () => {
    const authError = new Error('refresh unauthorized');
    const recovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => {
        throw authError;
      },
      isRefreshFailure: (error) => error === authError,
    });

    await expect(
      recovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toMatchObject({
      type: 'auth-failure',
      error: { message: 'refresh auth failure' },
      handled: true,
    });

    const networkError = new Error('network down');
    const networkRecovery = createRecovery({
      getAccessToken: async () => 'old-token',
      refreshAccessToken: async () => {
        throw networkError;
      },
    });

    await expect(
      networkRecovery.recoverUnauthorized({
        usedToken: 'old-token',
        retriedWithStoreToken: false,
        retriedAfterRefresh: false,
      })
    ).resolves.toMatchObject({
      type: 'transient-failure',
      error: { message: networkError.message },
      handled: true,
    });
  });
});
