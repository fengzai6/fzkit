import type { AccessTokenResult } from "./types/token";

/** @internal 冷却期内跳过刷新时的哨兵值，不对业务侧开放。 */
export const REFRESH_SKIPPED = Symbol("REFRESH_SKIPPED");

export class TokenRefreshManager {
  private refreshingPromise: Promise<AccessTokenResult> | null = null;
  private refreshingOwner: symbol | null = null;
  private lastRefreshTime: number | null = null;
  private readonly cooldownMs: number;

  constructor(cooldownMs = 15_000) {
    this.cooldownMs = cooldownMs;
  }

  /** @internal 供 createHttpClient 内部调用。 */
  isRefreshing(): boolean {
    return this.refreshingPromise !== null;
  }

  /** @internal 供 createHttpClient 内部判断共享 refresh 是否来自同一 client。 */
  getRefreshingOwner(): symbol | null {
    return this.refreshingOwner;
  }

  /** @internal 供 createHttpClient 内部调用。 */
  async runRefresh(
    task: () => Promise<AccessTokenResult>,
    owner?: symbol,
  ): Promise<AccessTokenResult | typeof REFRESH_SKIPPED> {
    // 冷却期内跳过刷新
    if (
      this.lastRefreshTime !== null &&
      Date.now() - this.lastRefreshTime < this.cooldownMs
    ) {
      return REFRESH_SKIPPED;
    }

    if (!this.refreshingPromise) {
      this.refreshingOwner = owner ?? null;
      this.refreshingPromise = (async () => {
        try {
          const result = await task();
          this.lastRefreshTime = Date.now();
          return result;
        } finally {
          this.refreshingPromise = null;
          this.refreshingOwner = null;
        }
      })();
    }

    return this.refreshingPromise;
  }
}
