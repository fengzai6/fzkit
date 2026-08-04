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
  it("外部 refreshManager 缺少 refreshScopeKey 时立即报错", () => {
    const shared = new TokenRefreshManager(15_000);

    expect(() =>
      createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "token",
        refreshAccessToken: async () => "new-token",
        refreshManager: shared,
      } as any),
    ).toThrow("refreshScopeKey is required when refreshManager is provided");
  });

  it("同一 refreshManager 绑定不同 refreshScopeKey 时立即报错", () => {
    const shared = new TokenRefreshManager(15_000);

    createHttpClient({
      axiosConfig: { baseURL: "/tenant-a" },
      getAccessToken: async () => "a",
      refreshAccessToken: async () => "a-new",
      refreshManager: shared,
      refreshScopeKey: "tenant-a",
    });

    expect(() =>
      createHttpClient({
        axiosConfig: { baseURL: "/tenant-b" },
        getAccessToken: async () => "b",
        refreshAccessToken: async () => "b-new",
        refreshManager: shared,
        refreshScopeKey: "tenant-b",
      }),
    ).toThrow("TokenRefreshManager cannot be shared across different refreshScopeKey values");
  });

  it("同一 refreshManager 使用相同 refreshScopeKey 时允许创建多个 client", () => {
    const shared = new TokenRefreshManager(15_000);
    const refreshScopeKey = Symbol("same-auth-scope");
    const createClient = (baseURL: string) =>
      createHttpClient({
        axiosConfig: { baseURL },
        getAccessToken: async () => "token",
        refreshAccessToken: async () => "new-token",
        refreshManager: shared,
        refreshScopeKey,
      });

    expect(() => {
      createClient("/service-a");
      createClient("/service-b");
    }).not.toThrow();
  });

  it("冷却期内 store token 未变化时直接失败，不使用旧 token 重试", async () => {
    const shared = new TokenRefreshManager(15_000);
    const refreshAccessToken = vi.fn(async () => "new-token");
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "old-token",
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
    });

    queueAxiosError({ status: 401 });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true },
      config,
    }));
    await http.get("/first");

    let replayAuthorization: string | undefined;
    queueAxiosError({ status: 401 });
    queueCustomHandler(async (config) => {
      replayAuthorization = getHeader(config.headers, "Authorization");
      return { status: 200, data: { ok: true }, config };
    });

    await expect(http.get("/second")).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(replayAuthorization).toBeUndefined();
  });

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
      refreshScopeKey: "test-auth-scope",
    });
    const httpB = createHttpClient({
      axiosConfig: { baseURL: "/service-b" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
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

  it("refreshAccessToken 内 await 后再发同 client 请求 401：不保证防死锁（浏览器无 async context）", async () => {
    let refreshCalls = 0;
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "old-access",
      refreshAccessToken: async () => {
        refreshCalls += 1;
        // await 后 depth 已降：可能自等待；应 skipRefreshUrls / 裸 axios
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
    // 契约：不应假装成功；允许 rejected 或 timeout（已知限制）
    expect(result).not.toBe("resolved");
  });

  it("refreshAccessToken 内 await 另一共享 manager client 且对方 401：不保证防死锁", async () => {
    const shared = new TokenRefreshManager(15_000);
    let refreshA = 0;

    const httpB = createHttpClient({
      axiosConfig: { baseURL: "/b" },
      getAccessToken: async () => "b-old",
      refreshAccessToken: async () => "b-new",
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
    });

    const httpA = createHttpClient({
      axiosConfig: { baseURL: "/a" },
      getAccessToken: async () => "a-old",
      refreshAccessToken: async () => {
        refreshA += 1;
        await wait(0);
        await httpB.get("/from-a-refresh");
        return "a-new";
      },
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
    });

    queueMatchedHandler(
      (config) => String(config.baseURL) === "/a" && config.url === "/outer",
      async () => {
        throw { status: 401, data: { message: "a" } };
      },
    );
    queueMatchedHandler(
      (config) => String(config.baseURL) === "/b" && config.url === "/from-a-refresh",
      async () => {
        throw { status: 401, data: { message: "b" } };
      },
    );

    const result = await Promise.race([
      httpA.get("/outer").then(
        () => "resolved" as const,
        () => "rejected" as const,
      ),
      wait(400).then(() => "timeout" as const),
    ]);

    expect(refreshA).toBe(1);
    // 跨 client 异步再入：浏览器无法区分嵌套与并发 join，可能 timeout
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

  it("共享 refreshManager：C 先 401 刷新时，仍在飞的 A 请求不会被连带重试", async () => {
    const shared = new TokenRefreshManager(15_000);
    let accessToken = "shared-old";
    const refreshAccessToken = vi.fn(async () => {
      await wait(20);
      accessToken = "shared-new";
      return accessToken;
    });

    const httpA = createHttpClient({
      axiosConfig: { baseURL: "/service-a" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
    });
    const httpC = createHttpClient({
      axiosConfig: { baseURL: "/service-c" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
    });

    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyC401!: () => void;
    const c401Seen = new Promise<void>((resolve) => {
      notifyC401 = resolve;
    });

    const aAuths: string[] = [];
    const cAuths: string[] = [];
    let aHits = 0;
    let cHits = 0;

    for (let i = 0; i < 4; i += 1) {
      queueMatchedHandler(
        (config) => String(config.baseURL) === "/service-a",
        async (config) => {
          aHits += 1;
          aAuths.push(getHeader(config.headers, "Authorization") ?? "");
          await holdA;
          return {
            status: 200,
            data: {
              service: "a",
              auth: getHeader(config.headers, "Authorization"),
            },
            config,
          };
        },
      );
    }
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === "/service-c" &&
        !(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, "Authorization") ?? "");
        notifyC401();
        throw { status: 401, data: { message: "c expired" } };
      },
    );
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === "/service-c" &&
        !!(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, "Authorization") ?? "");
        return {
          status: 200,
          data: {
            service: "c",
            auth: getHeader(config.headers, "Authorization"),
          },
          config,
        };
      },
    );

    const aRequests = [
      httpA.get("/one"),
      httpA.get("/two"),
      httpA.get("/three"),
      httpA.get("/four"),
    ];
    const cRequest = httpC.get("/needs-refresh");

    await c401Seen;
    // 等 C 完成 refresh + 重试；A 仍被 hold，证明没有被连带重发
    const cResult = await cRequest;
    expect(cResult.data).toEqual({
      service: "c",
      auth: "Bearer shared-new",
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
    expect(aAuths).toEqual([
      "Bearer shared-old",
      "Bearer shared-old",
      "Bearer shared-old",
      "Bearer shared-old",
    ]);
    expect(cAuths).toEqual(["Bearer shared-old", "Bearer shared-new"]);

    releaseA();
    const aResults = await Promise.all(aRequests);

    expect(aResults.map((item) => item.data.service)).toEqual([
      "a",
      "a",
      "a",
      "a",
    ]);
    expect(aResults.every((item) => item.data.auth === "Bearer shared-old")).toBe(
      true,
    );
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
  });

  it("共享 refreshManager：A 并发 500 与 C 401 互不干扰，A 不进鉴权恢复", async () => {
    const shared = new TokenRefreshManager(15_000);
    let accessToken = "shared-old";
    const onAuthFailure = vi.fn(async () => {});
    const refreshAccessToken = vi.fn(async () => {
      await wait(20);
      accessToken = "shared-new";
      return accessToken;
    });

    const httpA = createHttpClient({
      axiosConfig: { baseURL: "/service-a" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
      onAuthFailure,
    });
    const httpC = createHttpClient({
      axiosConfig: { baseURL: "/service-c" },
      getAccessToken: async () => accessToken,
      refreshAccessToken,
      refreshManager: shared,
      refreshScopeKey: "test-auth-scope",
      onAuthFailure,
    });

    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyC401!: () => void;
    const c401Seen = new Promise<void>((resolve) => {
      notifyC401 = resolve;
    });

    const aAuths: string[] = [];
    const cAuths: string[] = [];
    let aHits = 0;
    let cHits = 0;

    for (let i = 0; i < 4; i += 1) {
      queueMatchedHandler(
        (config) => String(config.baseURL) === "/service-a",
        async (config) => {
          aHits += 1;
          aAuths.push(getHeader(config.headers, "Authorization") ?? "");
          await holdA;
          throw {
            status: 500,
            data: { message: "service a down" },
          };
        },
      );
    }

    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === "/service-c" &&
        !(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, "Authorization") ?? "");
        notifyC401();
        throw { status: 401, data: { message: "c expired" } };
      },
    );
    queueMatchedHandler(
      (config) =>
        String(config.baseURL) === "/service-c" &&
        !!(config as { __authRetried?: boolean }).__authRetried,
      async (config) => {
        cHits += 1;
        cAuths.push(getHeader(config.headers, "Authorization") ?? "");
        return {
          status: 200,
          data: {
            service: "c",
            auth: getHeader(config.headers, "Authorization"),
          },
          config,
        };
      },
    );

    const aRequests = [
      httpA.get("/one"),
      httpA.get("/two"),
      httpA.get("/three"),
      httpA.get("/four"),
    ];
    const cRequest = httpC.get("/needs-refresh");

    await c401Seen;
    const cResult = await cRequest;
    expect(cResult.data).toEqual({
      service: "c",
      auth: "Bearer shared-new",
    });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
    expect(aAuths).toEqual([
      "Bearer shared-old",
      "Bearer shared-old",
      "Bearer shared-old",
      "Bearer shared-old",
    ]);
    expect(cAuths).toEqual(["Bearer shared-old", "Bearer shared-new"]);

    releaseA();
    const aResults = await Promise.allSettled(aRequests);

    expect(aResults.every((item) => item.status === "rejected")).toBe(true);
    for (const item of aResults) {
      if (item.status !== "rejected") {
        throw new Error("expected all A requests to reject");
      }
      expect(item.reason).toMatchObject({
        isAxiosError: true,
        response: { status: 500, data: { message: "service a down" } },
      });
    }

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(aHits).toBe(4);
    expect(cHits).toBe(2);
  });

  it("脏 getAccessToken 类型不抛 TypeError，请求仍可完成（空 token 不注入）", async () => {
    for (const dirty of [0, false, true, { token: 12345 }] as const) {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => dirty as any,
      });

      let authorization: string | undefined = "unset";
      queueCustomHandler(async (config) => {
        authorization = getHeader(config.headers, "Authorization");
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(authorization === undefined || authorization === "").toBe(true);
    }
  });

  it("共享 manager 鉴权失败：多 waiter 全部 reject 且无 unhandled rejection", async () => {
    const shared = new TokenRefreshManager(15_000);
    const onAuthA = vi.fn(async () => {});
    const onAuthB = vi.fn(async () => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    // 包 tsconfig 仅引入 vitest/globals，不引入 node types；避免直接引用 process 全局
    type ProcessLike = {
      on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
      off(event: "unhandledRejection", listener: (reason: unknown) => void): void;
    };
    const nodeProcess = (globalThis as unknown as { process: ProcessLike }).process;
    nodeProcess.on("unhandledRejection", onUnhandled);

    try {
      const httpA = createHttpClient({
        axiosConfig: { baseURL: "/a" },
        getAccessToken: async () => "a",
        refreshAccessToken: async () => {
          await wait(30);
          const err = Object.assign(new Error("refresh dead"), {
            isAxiosError: true,
            response: { status: 401, data: {} },
          });
          throw err;
        },
        refreshManager: shared,
        refreshScopeKey: "test-auth-scope",
        onAuthFailure: onAuthA,
      });
      const httpB = createHttpClient({
        axiosConfig: { baseURL: "/b" },
        getAccessToken: async () => "b",
        refreshAccessToken: async () => "b-new",
        refreshManager: shared,
        refreshScopeKey: "test-auth-scope",
        onAuthFailure: onAuthB,
      });

      queueMatchedHandler(
        (config) => String(config.baseURL) === "/a",
        async () => {
          throw { status: 401, data: { where: "a" } };
        },
      );
      queueMatchedHandler(
        (config) => String(config.baseURL) === "/b",
        async () => {
          throw { status: 401, data: { where: "b" } };
        },
      );

      const results = await Promise.allSettled([
        httpA.get("/x"),
        (async () => {
          await wait(5);
          return httpB.get("/x");
        })(),
      ]);

      // 给 microtask/unhandled 探测留一点时间
      await wait(20);

      expect(results.every((item) => item.status === "rejected")).toBe(true);
      expect(onAuthA).toHaveBeenCalledTimes(1);
      // 设计：共享 refresh 事务只触发 owner 的 onAuthFailure
      expect(onAuthB).toHaveBeenCalledTimes(0);
      expect(unhandled).toEqual([]);
    } finally {
      nodeProcess.off("unhandledRejection", onUnhandled);
    }
  });

  it("显式 Authorization 空串遇 401：不自动 refresh 成 store token 成功", async () => {
    const refresh = vi.fn(async () => "new-token");
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "store-token",
      refreshAccessToken: refresh,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { auth: getHeader(config.headers, "Authorization") },
      config,
    }));

    await expect(
      http.get("/profile", { headers: { Authorization: "" } }),
    ).rejects.toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });
});
