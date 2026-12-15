import { DEFAULT_COOLDOWN_MS } from './constants';
import type { AccessTokenResult } from './types/token';

/** @internal 冷却期内跳过刷新时的哨兵值，不对业务侧开放。 */
export const REFRESH_SKIPPED = Symbol('REFRESH_SKIPPED');

const normalizeCooldownMs = (cooldownMs: number | undefined): number => {
  if (cooldownMs === undefined) {
    return DEFAULT_COOLDOWN_MS;
  }
  // NaN / Infinity / 负数静默归一默认，避免永久 skip 或冷却失效
  if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
    return DEFAULT_COOLDOWN_MS;
  }
  return cooldownMs;
};

export class TokenRefreshManager {
  private refreshingPromise: Promise<AccessTokenResult> | null = null;
  private refreshingOwner: symbol | null = null;
  private lastRefreshTime: number | null = null;
  private lastRefreshResult: AccessTokenResult = null;
  private lastRefreshIgnoredCooldown = false;
  private readonly cooldownMs: number;
  private refreshScopeKey: string | symbol | null = null;

  constructor(cooldownMs = DEFAULT_COOLDOWN_MS) {
    this.cooldownMs = normalizeCooldownMs(cooldownMs);
  }

  /** @internal 绑定共享 manager 所属的唯一鉴权域。 */
  bindScope(refreshScopeKey: string | symbol): void {
    if (this.refreshScopeKey === null) {
      this.refreshScopeKey = refreshScopeKey;
      return;
    }

    if (this.refreshScopeKey !== refreshScopeKey) {
      throw new Error(
        'TokenRefreshManager cannot be shared across different refreshScopeKey values'
      );
    }
  }

  /** @internal 供 createHttpClient 内部调用。 */
  isRefreshing(): boolean {
    return this.refreshingPromise !== null;
  }

  /** @internal 供 createHttpClient 内部判断共享 refresh 是否来自同一 client。 */
  getRefreshingOwner(): symbol | null {
    return this.refreshingOwner;
  }

  /** @internal 供 createHttpClient 校验冷却期内 token store 是否已写回。 */
  getLastRefreshResult(): AccessTokenResult {
    return this.lastRefreshResult;
  }

  /** @internal 供 createHttpClient 避免冷却期最新 token 401 后重复强刷。 */
  wasLastRefreshCooldownBypass(): boolean {
    return this.lastRefreshIgnoredCooldown;
  }

  /** @internal 供 createHttpClient 内部调用。 */
  async runRefresh(
    task: () => Promise<AccessTokenResult>,
    owner?: symbol,
    options: { ignoreCooldown?: boolean } = {}
  ): Promise<AccessTokenResult | typeof REFRESH_SKIPPED> {
    if (this.refreshingPromise) {
      return this.refreshingPromise;
    }

    // 冷却期内跳过刷新
    if (
      !options.ignoreCooldown &&
      this.lastRefreshTime !== null &&
      Date.now() - this.lastRefreshTime < this.cooldownMs
    ) {
      return REFRESH_SKIPPED;
    }

    this.refreshingOwner = owner ?? null;
    this.refreshingPromise = (async () => {
      try {
        const result = await task();
        this.lastRefreshTime = Date.now();
        this.lastRefreshResult = result;
        this.lastRefreshIgnoredCooldown = options.ignoreCooldown === true;
        return result;
      } finally {
        this.refreshingPromise = null;
        this.refreshingOwner = null;
      }
    })();

    return this.refreshingPromise;
  }
}
