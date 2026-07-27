import { describe, expect, it, vi } from "vitest";
import {
  REFRESH_SKIPPED,
  TokenRefreshManager,
} from "../../src/http-client/token-refresh-manager";

describe("TokenRefreshManager", () => {
  it("非法 cooldown（NaN/Infinity/负数）归一为默认 15000，不永久 skip / 不失效冷却", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);

    for (const dirty of [NaN, Infinity, -1, -1000] as const) {
      const manager = new TokenRefreshManager(dirty);
      let calls = 0;

      const first = await manager.runRefresh(async () => {
        calls += 1;
        return "t1";
      });
      expect(first).toBe("t1");

      // 默认冷却内应 skip
      const skipped = await manager.runRefresh(async () => {
        calls += 1;
        return "t2";
      });
      expect(skipped).toBe(REFRESH_SKIPPED);
      expect(calls).toBe(1);

      // 超过默认 15s 后可再 refresh
      vi.advanceTimersByTime(15_000);
      const second = await manager.runRefresh(async () => {
        calls += 1;
        return "t3";
      });
      expect(second).toBe("t3");
      expect(calls).toBe(2);
    }

    vi.useRealTimers();
  });

  it("合法 cooldown=0 允许连续 refresh（不强制默认）", async () => {
    const manager = new TokenRefreshManager(0);
    let calls = 0;
    await manager.runRefresh(async () => {
      calls += 1;
      return "a";
    });
    await manager.runRefresh(async () => {
      calls += 1;
      return "b";
    });
    expect(calls).toBe(2);
  });

  it("记录最近一次成功 refresh 的结果", async () => {
    const manager = new TokenRefreshManager(15_000);

    expect(manager.getLastRefreshResult()).toBeNull();
    await manager.runRefresh(async () => "new-token");
    expect(manager.getLastRefreshResult()).toBe("new-token");
  });

  it("同一 scope 可重复绑定，不同 scope 会被拒绝", () => {
    const manager = new TokenRefreshManager(15_000);
    const scope = Symbol("same-auth-scope");

    expect(() => manager.bindScope(scope)).not.toThrow();
    expect(() => manager.bindScope(scope)).not.toThrow();
    expect(() => manager.bindScope(Symbol("other-auth-scope"))).toThrow(
      "TokenRefreshManager cannot be shared across different refreshScopeKey values",
    );
  });
});
