import { describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  queueResponse,
} from "../test-utils/http-test-server";

describe("createHttpClient edge cases", () => {
  it("命中 skipRefreshUrls 时，401 不会触发 refresh", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken,
      skipRefreshUrls: ["/auth/login"],
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    const err = await http
      .post("/auth/login", { account: "u", password: "p" })
      .then(
        () => {
          throw new Error("expected request to fail");
        },
        (error) => error,
      );

    expect(err?.isAxiosError).toBe(true);
    expect(err.message).toBe("Request failed");
    expect(err.response?.status).toBe(401);

    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(tokenStore.getRefreshToken).not.toHaveBeenCalled();
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it("未启用 refresh 时，命中 skipRefreshUrls 的 401 也不触发 onAuthFailure", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      skipRefreshUrls: ["/auth/login"],
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    const err = await http
      .post("/auth/login", { account: "u", password: "p" })
      .then(
        () => {
          throw new Error("expected request to fail");
        },
        (error) => error,
      );

    expect(err?.isAxiosError).toBe(true);
    expect(err.response?.status).toBe(401);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it("命中 skipRefreshUrls 时，业务响应触发刷新也不会执行 refresh", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      skipRefreshUrls: ["/auth/login"],
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });

    queueResponse({
      status: 200,
      data: { code: 40101, message: "token expired" },
    });

    const response = await http.post("/auth/login", {
      account: "u",
      password: "p",
    });

    expect(response.data).toEqual({ code: 40101, message: "token expired" });
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(tokenStore.getRefreshToken).not.toHaveBeenCalled();
  });

  it("自定义 unauthorizedStatusCode 命中时会刷新并重试", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      unauthorizedStatusCode: 498,
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
    });

    queueAxiosError({ status: 498, data: { message: "token expired" } });
    queueResponse({
      status: 200,
      data: {
        accessToken: "new-access",
      },
    });

    let retriedAuthorization = "";

    queueCustomHandler(async (config) => {
      retriedAuthorization = getHeader(config.headers, 'Authorization') ?? "";
      return { status: 200, data: { ok: true }, config };
    });

    const response = await http.get("/profile");

    expect(response.data).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledWith("new-access");
    expect(retriedAuthorization).toBe("Bearer new-access");
  });

  it("业务响应要求刷新但未启用刷新时会直接返回原响应", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      shouldRefreshByResponse: () => true,
    });

    queueResponse({
      status: 200,
      data: { code: 40101, message: "token expired" },
    });

    const response = await http.get("/profile");

    expect(response.data).toEqual({ code: 40101, message: "token expired" });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it("refresh 成功响应缺少 accessToken 时默认不鉴权失败（业务 Error 需自定义 isRefreshFailure）", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});
    const onError = vi.fn();
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      onError,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueResponse({
      status: 200,
      data: {
        refreshToken: "new-refresh",
      },
    });

    await expect(http.get("/profile")).rejects.toMatchObject({
      message: "missing accessToken",
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).not.toHaveBeenCalled();
    expect(tokenStore.setRefreshToken).not.toHaveBeenCalled();
  });

  it("并发 401 请求在 refresh 返回 500 时不会触发 onAuthFailure（服务端错误不代表 token 失效）", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {
      tokenStore.clearAuth();
    });
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueAxiosError({
      message: "refresh server error",
      status: 500,
      data: { code: 50001, message: "server error" },
    });

    const results = await Promise.allSettled([
      http.get("/profile"),
      http.get("/me"),
    ]);

    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status !== "rejected") continue;
      const reason = result.reason as {
        isAxiosError?: boolean;
        message?: string;
        response?: { status?: number };
      };
      expect(reason.isAxiosError).toBe(true);
      expect(reason.message).toBe("refresh server error");
      expect(reason.response?.status).toBe(500);
    }
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(tokenStore.setAccessToken).not.toHaveBeenCalled();
  });

  it("重试后的业务响应再次命中刷新条件时只失败该请求，不退出登录", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});
    const onError = vi.fn();
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      onError,
      refreshAccessToken,
      shouldRefreshByResponse: (response) => {
        const data = response.data as { code?: number };
        return data.code === 40101;
      },
    });

    queueResponse({
      status: 200,
      data: { code: 40101, message: "token expired" },
    });
    queueResponse({
      status: 200,
      data: {
        accessToken: "new-access",
        refreshToken: "new-refresh",
      },
    });
    queueResponse({
      status: 200,
      data: { code: 40101, message: "still expired" },
    });

    await expect(http.get("/profile")).rejects.toMatchObject({
      isAxiosError: true,
      message: "Request failed with status code 401",
      response: { status: 401 },
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setRefreshToken).toHaveBeenCalledWith("new-refresh");
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Request failed with status code 401" }),
      { type: "request" },
    );
  });

  it("refresh 进行中时新来的 401 请求会复用同一次 refresh", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    let releaseRefresh: (value?: void | PromiseLike<void>) => void = () => {
      throw new Error("refresh resolver not initialized");
    };

    const refreshStarted = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    let notifyRefreshStarted: (() => void) | null = null;

    const waitRefreshStarted = new Promise<void>((resolve) => {
      notifyRefreshStarted = resolve;
    });

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
    });

    queueMatchedHandler(
      (config) => config.url === "/profile" && !(config as any).__authRetried,
      async (config) => {
        const error = new Error("unauthorized") as Error & {
          config: any;
          isAxiosError: boolean;
          response?: { status?: number; data?: unknown; config: any };
        };

        error.config = config;
        error.isAxiosError = true;
        error.response = {
          status: 401,
          data: { message: "unauthorized" },
          config,
        };

        throw error;
      },
    );
    queueMatchedHandler(
      (config) => config.url === "/me" && !(config as any).__authRetried,
      async (config) => {
        const error = new Error("unauthorized") as Error & {
          config: any;
          isAxiosError: boolean;
          response?: { status?: number; data?: unknown; config: any };
        };

        error.config = config;
        error.isAxiosError = true;
        error.response = {
          status: 401,
          data: { message: "unauthorized" },
          config,
        };

        throw error;
      },
    );
    queueMatchedHandler(
      (config) => config.url === "/auth/refresh",
      async (config) => {
        notifyRefreshStarted?.();
        await refreshStarted;

        return {
          status: 200,
          data: {
            accessToken: "new-access",
            refreshToken: "new-refresh",
          },
          config,
        };
      },
    );

    const retriedAuthorizations: string[] = [];

    const isAuthReplay = (config: any) =>
      !!(config.__authRetried || config.__authStoreRetried);

    queueMatchedHandler(
      (config) => config.url === "/profile" && isAuthReplay(config),
      async (config) => {
        retriedAuthorizations.push(getHeader(config.headers, "Authorization") ?? "");
        return { status: 200, data: { ok: "first" }, config };
      },
    );
    queueMatchedHandler(
      (config) => config.url === "/me" && isAuthReplay(config),
      async (config) => {
        retriedAuthorizations.push(getHeader(config.headers, "Authorization") ?? "");
        return { status: 200, data: { ok: "second" }, config };
      },
    );

    const firstRequest = http.get("/profile");
    await waitRefreshStarted;
    const secondRequest = http.get("/me");
    releaseRefresh();

    const [first, second] = await Promise.all([firstRequest, secondRequest]);

    expect(first.data).toEqual({ ok: "first" });
    expect(second.data).toEqual({ ok: "second" });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefreshToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore.setRefreshToken).toHaveBeenCalledWith("new-refresh");
    expect(retriedAuthorizations).toEqual([
      "Bearer new-access",
      "Bearer new-access",
    ]);
  });

  it("refresh 错误命中 refreshFailureCodes 时会视为登录过期", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      refreshFailureCodes: [1001002],
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken: createRefreshAccessToken(tokenStore),
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueAxiosError({
      message: "refresh forbidden",
      status: 403,
      data: { code: 1001002, message: "refresh expired" },
    });

    await expect(http.get("/profile")).rejects.toMatchObject({
      name: "Error",
      message: "Refresh token is invalid or expired",
    });

    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("refresh 抛出非 AxiosError 时默认不触发 onAuthFailure", async () => {
    const onAuthFailure = vi.fn(async () => {});
    const onError = vi.fn();

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: async () => "old-access",
      onAuthFailure,
      onError,
      refreshAccessToken: async () => {
        throw new TypeError("refresh broken");
      },
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    await expect(http.get("/profile")).rejects.toMatchObject({
      message: "refresh broken",
    });

    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "refresh broken" }),
      { type: "refresh" },
    );
  });

  it("自定义 isRefreshFailure 仍可把非 AxiosError 判为鉴权失败", async () => {
    const onAuthFailure = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: async () => "old-access",
      onAuthFailure,
      isRefreshFailure: () => true,
      refreshAccessToken: async () => {
        throw new Error("business refresh failed");
      },
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    await expect(http.get("/profile")).rejects.toMatchObject({
      message: "Refresh token is invalid or expired",
    });

    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("refresh 返回空 token 时触发鉴权失败且不进入冷却", async () => {
    const onAuthFailure = vi.fn(async () => {});
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("new-access");

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: async () => "old-access",
      onAuthFailure,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    await expect(http.get("/profile")).rejects.toMatchObject({
      message: "Refresh token is invalid or expired",
    });
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);

    // 空 token 刷新失败不应进入冷却，下一次 401 仍可再次 refresh
    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, 'Authorization') },
      config,
    }));

    const response = await http.get("/profile");
    expect(response.data).toEqual({ ok: true, auth: "Bearer new-access" });
    expect(refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it("冷却期内 getAccessToken 为空时不重试原请求，直接鉴权失败", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const onAuthFailure = vi.fn(async () => {});
    const refreshAccessToken = vi.fn(async () => {
      tokenStore.setAccessToken("new-access");
      tokenStore.setRefreshToken("new-refresh");
      return "new-access";
    });

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: tokenStore.getAccessToken,
      onAuthFailure,
      refreshAccessToken,
      refreshCooldownMs: 15000,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true },
      config,
    }));

    await http.get("/profile");
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);

    // 模拟 logout：清空 token，但仍处于冷却期
    tokenStore.clearAuth();

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    await expect(http.get("/me")).rejects.toMatchObject({
      message: "Login session has expired",
    });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1); // 冷却内未再次 refresh
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("onAuthFailure 抛错时透出回调错误，并通过 cause 保留原始鉴权错误", async () => {
    const onAuthFailure = vi.fn(async () => {
      throw new Error("cleanup failed");
    });

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: async () => "old-access",
      onAuthFailure,
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });

    const err = await http.get("/profile").then(
      () => {
        throw new Error("expected reject");
      },
      (error: unknown) => error as Error & { cause?: unknown; isAxiosError?: boolean },
    );

    expect(err).toMatchObject({ message: "cleanup failed" });
    expect(err.cause).toMatchObject({
      isAxiosError: true,
      message: "Request failed",
      response: { status: 401 },
    });

    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    const authFailureArg = (onAuthFailure.mock.calls as unknown as Array<[unknown]>)[0]?.[0] as {
      isAxiosError?: boolean;
      message?: string;
      response?: { status?: number };
    };
    expect(authFailureArg?.isAxiosError).toBe(true);
    expect(authFailureArg?.message).toBe("Request failed");
    expect(authFailureArg?.response?.status).toBe(401);
  });

  it("onBusinessResponse 抛出的特定消息能在 onError 中正常接收", async () => {
    const onError = vi.fn();

    const http = createHttpClient({
      axiosConfig: {
        baseURL: "/api",
      },
      getAccessToken: async () => "old-access",
      onBusinessResponse: () => new Error("业务错误：余额不足"),
      onError,
    });

    queueResponse({ status: 200, data: { ok: true } });

    await expect(http.get("/wallet/balance")).rejects.toMatchObject({
      message: "业务错误：余额不足",
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "业务错误：余额不足" }),
      { type: "request" },
    );
  });


  it("skipRefreshUrls 显式 undefined 应回退默认 []，401 时正常 refresh 而不崩溃", async () => {
    const tokenStore = createTokenStore("old-access", "old-refresh");
    const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
    const onAuthFailure = vi.fn(async () => {});

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: tokenStore.getAccessToken,
      refreshAccessToken,
      onAuthFailure,
      // 模拟 {...defaults, ...user} 后出现 undefined 字段
      skipRefreshUrls: undefined as unknown as string[],
      refreshFailureCodes: undefined as unknown as number[],
    });

    queueAxiosError({ status: 401, data: { message: "unauthorized" } });
    queueResponse({
      status: 200,
      data: { accessToken: "new-access", refreshToken: "new-refresh" },
    });
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, auth: getHeader(config.headers, "Authorization") },
      config,
    }));

    const response = await http.get("/profile");
    expect(response.data).toEqual({ ok: true, auth: "Bearer new-access" });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

});
