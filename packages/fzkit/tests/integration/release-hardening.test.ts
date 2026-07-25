import { describe, expect, it, vi } from "vitest";
import { createHttpClient, TokenRefreshManager } from "../../src/http-client";
import {
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  wait,
} from "../test-utils/http-test-server";

describe("release hardening / http-client", () => {
  it("refreshAccessToken 内同 client 再 401 时应失败而不是死锁", async () => {
    let refreshCalls = 0;
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "old-access",
      refreshAccessToken: async () => {
        refreshCalls += 1;
        await http.get("/nested");
        return "new-access";
      },
    });

    queueAxiosError({ status: 401, data: { message: "outer" } });
    queueAxiosError({ status: 401, data: { message: "nested" } });

    const result = await Promise.race([
      http.get("/profile").then(
        () => "resolved" as const,
        () => "rejected" as const,
      ),
      wait(300).then(() => "timeout" as const),
    ]);

    expect(refreshCalls).toBe(1);
    expect(result).toBe("rejected");
  });

  it("refreshAccessToken 返回空白字符串时按空 token 处理", async () => {
    const onAuthFailure = vi.fn(async () => {});
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "old-access",
      refreshAccessToken: async () => "   ",
      onAuthFailure,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, "Authorization") },
      config,
    }));

    await expect(http.get("/profile")).rejects.toMatchObject({
      message: "Refresh token is invalid or expired",
    });
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("getAccessToken 返回空白字符串时不注入 Authorization", async () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "\t  ",
    });

    let authorization: string | undefined;
    queueCustomHandler(async (config) => {
      authorization = getHeader(config.headers, "Authorization");
      return { status: 200, data: { ok: true }, config };
    });

    await http.get("/profile");
    expect(authorization).toBeUndefined();
  });

  it("共享 TokenRefreshManager 的同鉴权域 waiter 应拿到 store 新 token 且只 refresh 一次", async () => {
    const shared = new TokenRefreshManager(15_000);
    let accessToken = "shared-old";
    const refreshAccessToken = vi.fn(async () => {
      await wait(30);
      accessToken = "shared-new";
      return accessToken;
    });
    const retried: string[] = [];

    // 同鉴权域：共享 manager + 同一 token store
    const httpA = createHttpClient({
      axiosConfig: { baseURL: "/service-a" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
    });
    const httpB = createHttpClient({
      axiosConfig: { baseURL: "/service-b" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
    });

    queueMatchedHandler(
      (config) => String(config.baseURL) === "/service-a" && !(config as any).__authRetried,
      async () => {
        throw { status: 401, data: { message: "a expired" } };
      },
    );
    queueMatchedHandler(
      (config) => String(config.baseURL) === "/service-b" && !(config as any).__authRetried,
      async () => {
        throw { status: 401, data: { message: "b expired" } };
      },
    );
    queueMatchedHandler(
      (config) => String(config.baseURL) === "/service-a" && !!(config as any).__authRetried,
      async (config) => {
        retried.push(`A:${getHeader(config.headers, "Authorization") ?? ""}`);
        return { status: 200, data: { ok: "a" }, config };
      },
    );
    queueMatchedHandler(
      (config) => String(config.baseURL) === "/service-b" && !!(config as any).__authRetried,
      async (config) => {
        retried.push(`B:${getHeader(config.headers, "Authorization") ?? ""}`);
        return { status: 200, data: { ok: "b" }, config };
      },
    );

    const a = httpA.get("/profile");
    await wait(5);
    const b = httpB.get("/profile");
    await Promise.all([a, b]);

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(retried).toContain("A:Bearer shared-new");
    expect(retried).toContain("B:Bearer shared-new");
  });

  it("refreshAccessToken 内 shouldRefreshByResponse 命中时不重入 refresh", async () => {
    let refreshCalls = 0;
    let accessToken = "old-access";
    const nestedCodes: number[] = [];
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => accessToken,
      refreshAccessToken: async () => {
        refreshCalls += 1;
        // 同步启动：被 depth 标记为 inside-refresh
        const nested = await http.get("/nested-business");
        nestedCodes.push((nested.data as { code: number }).code);
        accessToken = "new-access";
        return accessToken;
      },
      shouldRefreshByResponse: (response) =>
        (response.data as { code?: number } | undefined)?.code === 40101,
    });

    queueAxiosError({ status: 401, data: { message: "outer" } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { code: 40101, message: "business auth expired" },
      config,
    }));
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, "Authorization") },
      config,
    }));

    const result = await Promise.race([
      http.get("/profile").then(
        (response) => ({ status: "resolved" as const, data: response.data }),
        () => ({ status: "rejected" as const }),
      ),
      wait(300).then(() => ({ status: "timeout" as const })),
    ]);

    expect(refreshCalls).toBe(1);
    expect(nestedCodes).toEqual([40101]);
    expect(result).toEqual({
      status: "resolved",
      data: { ok: true, auth: "Bearer new-access" },
    });
  });

  it("refreshAccessToken 内 await 后再发同 client 请求 401：不保证防死锁（可能 timeout）", async () => {
    let refreshCalls = 0;
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "old-access",
      refreshAccessToken: async () => {
        refreshCalls += 1;
        // 先 yield：depth 已降，异步嵌套不再带 __insideRefreshAccessToken
        // 文档约束：仅保证同步启动的嵌套请求；异步嵌套可能自等待
        await wait(0);
        await http.get("/nested-async");
        return "new-access";
      },
    });

    queueAxiosError({ status: 401, data: { message: "outer" } });
    queueAxiosError({ status: 401, data: { message: "nested-async" } });

    const result = await Promise.race([
      http.get("/profile").then(
        () => "resolved" as const,
        () => "rejected" as const,
      ),
      wait(300).then(() => "timeout" as const),
    ]);

    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    // 锁定：不应“假装成功”；当前实现允许 rejected 或 timeout
    expect(result).not.toBe("resolved");
  });

  it("onError 返回非 Error 值时仍以 Error 实例 reject", async () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "token",
      onError: (() => "not-an-error") as any,
    });

    queueAxiosError({ status: 500, message: "server error" });

    const error = await http.get("/boom").catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
  });

  it("dedupe generateKey 返回空字符串时不合并不同 GET", async () => {
    let hits = 0;
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "",
      dedupePolicy: {
        enabled: true,
        generateKey: () => "",
      },
    });

    queueCustomHandler(async (config) => {
      hits += 1;
      await wait(20);
      return { status: 200, data: { url: config.url, hits }, config };
    });
    queueCustomHandler(async (config) => {
      hits += 1;
      return { status: 200, data: { url: config.url, hits }, config };
    });

    const [users, orders] = await Promise.all([
      http.get("/users"),
      http.get("/orders"),
    ]);

    expect(hits).toBe(2);
    expect(users.data.url).toBe("/users");
    expect(orders.data.url).toBe("/orders");
  });
});
