import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueMatchedHandler,
  queueResponse,
  wait,
} from "../test-utils/http-test-server";

/**
 * 对抗测试：retry / hooks / 鉴权与重试交叉
 * 约束：只按 README + public 类型契约断言；可顺带经过 dedupe 开启的 client，
 * 但断言不验证“是否合并成 1 次请求”。
 */
describe("adversarial / retry-hooks", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("通用重试边界", () => {
    it("401 不被通用 retry 空耗次数", async () => {
      const shouldRetry = vi.fn(() => true);
      const refreshAccessToken = vi.fn(async () => {
        throw new axios.AxiosError("refresh network");
      });
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken,
        retryPolicy: {
          maxRetries: 3,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 401, data: { message: "unauthorized" } });

      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "refresh network",
      });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(shouldRetry).not.toHaveBeenCalled();
    });

    it("AbortSignal 取消不触发通用重试", async () => {
      let attempt = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });

      const controller = new AbortController();
      queueCustomHandler(async (config) => {
        attempt += 1;
        controller.abort();
        // 模拟适配层观察到 abort
        const error = new axios.CanceledError("canceled");
        error.config = config;
        throw error;
      });

      await expect(
        http.get("/profile", { signal: controller.signal }),
      ).rejects.toMatchObject({
        code: "ERR_CANCELED",
      });
      expect(attempt).toBe(1);
    });

    it("5xx 重试时工厂注入 token 会重读 getAccessToken", async () => {
      let token = "token-1";
      const getAccessToken = vi.fn(async () => token);
      const authorizations: string[] = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken,
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, "Authorization") ?? "");
        token = "token-2";
        throw { status: 500, data: { message: "server error" } };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, "Authorization") ?? "");
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(authorizations).toEqual(["Bearer token-1", "Bearer token-2"]);
      expect(getAccessToken.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("5xx 重试时调用方显式 Authorization 保持不变且不读 store", async () => {
      const getAccessToken = vi.fn(async () => "store-token");
      const authorizations: string[] = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken,
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, "Authorization") ?? "");
        throw { status: 502, data: { message: "bad gateway" } };
      });
      queueCustomHandler(async (config) => {
        authorizations.push(getHeader(config.headers, "Authorization") ?? "");
        return { status: 200, data: { ok: true }, config };
      });

      await http.get("/profile", {
        headers: { Authorization: "Bearer explicit-token" },
      });

      expect(authorizations).toEqual([
        "Bearer explicit-token",
        "Bearer explicit-token",
      ]);
      expect(getAccessToken).not.toHaveBeenCalled();
    });

    it("shouldRetry 返回 false 时即使未达 maxRetries 也不再重试", async () => {
      const shouldRetry = vi.fn(() => false);
      let attempt = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 5,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 500, data: { message: "server error" } };
      });

      await expect(http.get("/profile")).rejects.toMatchObject({
        response: { status: 500 },
      });
      expect(attempt).toBe(1);
      expect(shouldRetry).toHaveBeenCalledTimes(1);
    });

    it("retryDelay 自定义边界：延迟按 retryCount 传入", async () => {
      vi.useFakeTimers();
      const retryDelay = vi.fn((retryCount: number) => retryCount * 100);
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 2,
          retryDelay,
        },
      });

      queueAxiosError({ status: 500 });
      queueAxiosError({ status: 500 });
      queueResponse({ status: 200, data: { ok: true } });

      const promise = http.get("/profile");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);
      await expect(promise).resolves.toMatchObject({ data: { ok: true } });
      expect(retryDelay.mock.calls.map((call) => call[0])).toEqual([0, 1]);
    });

    it("重试中途再 401 会转入 refresh，而不是继续空耗 retry 次数", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const shouldRetry = vi.fn(() => true);
      const attempts: Array<{ status?: number; auth?: string }> = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        retryPolicy: {
          maxRetries: 3,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      // 首次 500
      queueCustomHandler(async (config) => {
        attempts.push({
          status: 500,
          auth: getHeader(config.headers, "Authorization"),
        });
        throw { status: 500, data: { message: "server error" } };
      });
      // 第一次重试 401
      queueCustomHandler(async (config) => {
        attempts.push({
          status: 401,
          auth: getHeader(config.headers, "Authorization"),
        });
        throw { status: 401, data: { message: "unauthorized" } };
      });
      // refresh
      queueResponse({
        status: 200,
        data: { accessToken: "new-access", refreshToken: "new-refresh" },
      });
      // refresh 后重放成功
      queueCustomHandler(async (config) => {
        attempts.push({
          status: 200,
          auth: getHeader(config.headers, "Authorization"),
        });
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(attempts).toEqual([
        { status: 500, auth: "Bearer old-access" },
        { status: 401, auth: "Bearer old-access" },
        { status: 200, auth: "Bearer new-access" },
      ]);
    });

    it("网络错误重试后成功，onError 不应在最终成功路径上触发", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ networkError: true, message: "Network Error" });
      queueResponse({ status: 200, data: { ok: true } });

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe("hooks 语义", () => {
    it("onBusinessResponse 返回 Error 时走 onError(request) 并拒绝", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: () => new Error("业务失败：库存不足"),
        onError,
      });

      queueResponse({ status: 200, data: { code: 1 } });

      await expect(http.get("/stock")).rejects.toMatchObject({
        message: "业务失败：库存不足",
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "业务失败：库存不足" }),
        { type: "request" },
      );
    });

    it("onBusinessResponse 返回完整响应会替换 data，且不会二次触发自身", async () => {
      let calls = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: (response) => {
          calls += 1;
          return {
            ...response,
            data: { replaced: true, original: response.data },
          };
        },
      });

      queueResponse({ status: 200, data: { original: true } });
      const response = await http.get("/profile");
      expect(calls).toBe(1);
      expect(response.data).toEqual({
        replaced: true,
        original: { original: true },
      });
    });

    it("onBusinessResponse 返回非法半对象时不替换响应", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: () =>
          ({
            data: { half: true },
            // 缺 status/headers/config/statusText
          }) as any,
      });

      queueResponse({ status: 200, data: { original: true } });
      const response = await http.get("/profile");
      expect(response.data).toEqual({ original: true });
    });

    it("onError 返回新 Error 会替换原错误", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError: () => new Error("mapped client error"),
      });

      queueAxiosError({ status: 500, data: { message: "server error" } });

      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "mapped client error",
      });
    });

    it("onError 抛异常时回退原错误", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError: () => {
          throw new Error("onError boom");
        },
      });

      queueAxiosError({
        message: "Request failed",
        status: 500,
        data: { message: "server error" },
      });

      await expect(http.get("/profile")).rejects.toMatchObject({
        isAxiosError: true,
        message: "Request failed",
        response: { status: 500 },
      });
    });

    it("普通请求失败 onError context.type 为 request", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
      });

      queueAxiosError({ status: 400, data: { message: "bad request" } });
      await expect(http.get("/profile")).rejects.toBeTruthy();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.anything(), {
        type: "request",
      });
    });

    it("鉴权失败链路中 onAuthFailure 与 onError 各触发一次，且 onError type=refresh", async () => {
      const onError = vi.fn();
      const onAuthFailure = vi.fn(async (_error?: unknown) => {});
      const order: string[] = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken: async () => "",
        onError: async (error, context) => {
          order.push(`onError:${context.type}`);
          onError(error, context);
        },
        onAuthFailure: async (error) => {
          order.push("onAuthFailure");
          await onAuthFailure(error);
        },
      });

      queueAxiosError({ status: 401 });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "Refresh token is invalid or expired",
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onAuthFailure).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Refresh token is invalid or expired",
        }),
        { type: "refresh" },
      );
      // 顺序未在 README 中写死；这里只记录实际顺序，供文档补齐参考。
      expect(new Set(order)).toEqual(new Set(["onError:refresh", "onAuthFailure"]));
      expect(order.length).toBe(2);
    });

    it("refresh 网络失败时只 onError(refresh)，不 onAuthFailure", async () => {
      const onError = vi.fn();
      const onAuthFailure = vi.fn(async (_error?: unknown) => {});
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken: async () => {
          throw new axios.AxiosError("refresh network down");
        },
        onError,
        onAuthFailure,
      });

      queueAxiosError({ status: 401 });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "refresh network down",
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "refresh network down" }),
        { type: "refresh" },
      );
      expect(onAuthFailure).not.toHaveBeenCalled();
    });

    it("未启用 refresh 时 401 触发 onAuthFailure，onError type=request", async () => {
      const onError = vi.fn();
      const onAuthFailure = vi.fn(async (_error?: unknown) => {});
      const order: string[] = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        onError: async (error, context) => {
          order.push(`onError:${context.type}`);
          onError(error, context);
        },
        onAuthFailure: async (error) => {
          order.push("onAuthFailure");
          await onAuthFailure(error);
        },
      });

      queueAxiosError({ status: 401, data: { message: "unauthorized" } });
      await expect(http.get("/profile")).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 401 },
      });

      expect(onAuthFailure).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      // 未启用 refresh 时，这是普通请求鉴权失败，不应伪装成 refresh 错误上下文
      expect(order).toContain("onAuthFailure");
      expect(onError).toHaveBeenCalledWith(expect.anything(), {
        type: "request",
      });
    });
  });

  describe("鉴权优先于 retry 的交叉", () => {
    it("自定义 unauthorizedStatusCode=498 时 498 优先 refresh，不进通用 retry", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const shouldRetry = vi.fn(() => true);

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        unauthorizedStatusCode: 498,
        retryPolicy: {
          maxRetries: 3,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 498, data: { message: "token expired" } });
      queueResponse({
        status: 200,
        data: { accessToken: "new-access", refreshToken: "new-refresh" },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { auth: getHeader(config.headers, "Authorization") },
        config,
      }));

      const response = await http.get("/profile");
      expect(response.data).toEqual({ auth: "Bearer new-access" });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(shouldRetry).not.toHaveBeenCalled();
    });

    it("业务 shouldRefreshByResponse 触发 refresh 成功后，onBusinessResponse 只在最终响应执行一次", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const businessCalls: unknown[] = [];
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken: createRefreshAccessToken(tokenStore),
        shouldRefreshByResponse: (response) => {
          const data = response.data as { code?: number };
          return data.code === 40101;
        },
        onBusinessResponse: (response) => {
          businessCalls.push(response.data);
        },
      });

      queueResponse({
        status: 200,
        data: { code: 40101, message: "token expired" },
      });
      queueResponse({
        status: 200,
        data: { accessToken: "new-access", refreshToken: "new-refresh" },
      });
      queueResponse({ status: 200, data: { code: 0, ok: true } });

      const response = await http.get("/profile");
      expect(response.data).toEqual({ code: 0, ok: true });
      // 触发 refresh 的中间响应不应被业务钩子当最终结果处理两次；
      // 至少最终成功响应必须出现且只处理一次最终 payload。
      expect(businessCalls).toContainEqual({ code: 0, ok: true });
      expect(
        businessCalls.filter(
          (item) =>
            !!item &&
            typeof item === "object" &&
            (item as { code?: number }).code === 0,
        ),
      ).toHaveLength(1);
    });
  });

  describe("headersProvider 慢异步 / 失败交叉", () => {
    it("headersProvider 异步慢于请求失败时仍应透出 provider 错误而不是静默成功", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "token",
        headersProvider: async () => {
          await wait(20);
          throw new Error("slow headers failure");
        },
      });

      // 即便有 handler，provider 失败也应在发请求前失败
      queueResponse({ status: 200, data: { ok: true } });

      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "slow headers failure",
      });
    });
  });

  describe("dedupe 开启时的 auth/retry 断言（不验证合并次数）", () => {
    it("dedupe 开启时 401 仍会 refresh 并用新 token 重放", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        dedupePolicy: { enabled: true },
      });

      queueAxiosError({ status: 401 });
      queueResponse({
        status: 200,
        data: { accessToken: "new-access", refreshToken: "new-refresh" },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { auth: getHeader(config.headers, "Authorization") },
        config,
      }));

      const response = await http.get("/profile");
      expect(response.data).toEqual({ auth: "Bearer new-access" });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    it("dedupe 开启时 5xx 仍按 retryPolicy 重试", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 500 });
      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
    });
  });


  describe("更多 hooks 不对称性探针", () => {
    it("onBusinessResponse 异步 return Error 会进入 onError(request)", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: async () => new Error("async business error"),
        onError,
      });
      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "async business error",
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "async business error" }),
        { type: "request" },
      );
    });

    it("onBusinessResponse 异步 throw Error 也应进入 onError(request)", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: async () => {
          throw new Error("async throw business error");
        },
        onError,
      });
      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "async throw business error",
      });
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("onError 在通用 5xx 最终失败时只触发一次", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });
      queueAxiosError({ status: 500 });
      queueAxiosError({ status: 500 });
      queueAxiosError({ status: 500 });
      await expect(http.get("/profile")).rejects.toMatchObject({
        response: { status: 500 },
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.anything(), { type: "request" });
    });
  });


  describe("更多 retry/hooks 交叉", () => {
    it("onError 在 refresh 路径替换错误后，调用方收到替换后错误", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken: async () => {
          throw new axios.AxiosError("refresh network");
        },
        onError: () => new Error("mapped refresh failure"),
      });
      queueAxiosError({ status: 401 });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "mapped refresh failure",
      });
    });

    it("5xx 重试时 headersProvider 每次都会执行", async () => {
      let providerCalls = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "tok",
        headersProvider: () => {
          providerCalls += 1;
          return { "x-attempt": String(providerCalls) };
        },
        retryPolicy: { maxRetries: 2, retryDelay: () => 0 },
      });
      const attempts: string[] = [];
      queueCustomHandler(async (config) => {
        attempts.push(String(config.headers?.["x-attempt"] ?? ""));
        throw { status: 500 };
      });
      queueCustomHandler(async (config) => {
        attempts.push(String(config.headers?.["x-attempt"] ?? ""));
        throw { status: 500 };
      });
      queueCustomHandler(async (config) => {
        attempts.push(String(config.headers?.["x-attempt"] ?? ""));
        return { status: 200, data: { ok: true }, config };
      });
      await expect(http.get("/profile")).resolves.toMatchObject({ data: { ok: true } });
      expect(providerCalls).toBe(3);
      expect(attempts).toEqual(["1", "2", "3"]);
    });

    it("非 unauthorizedStatusCode 的 401 在自定义 498 下走通用 retry 而不是 refresh", async () => {
      const refreshAccessToken = vi.fn(async () => "new");
      const shouldRetry = vi.fn(() => true);
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken,
        unauthorizedStatusCode: 498,
        retryPolicy: {
          maxRetries: 1,
          shouldRetry,
          retryDelay: () => 0,
        },
      });
      // 默认 shouldRetry 不会重试 401；这里自定义 shouldRetry=true
      queueAxiosError({ status: 401 });
      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).resolves.toMatchObject({ data: { ok: true } });
      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(shouldRetry).toHaveBeenCalled();
    });
  });

  describe("编程错误边界", () => {
    it("refreshAccessToken 抛 TypeError 时默认不 onAuthFailure，onError type=refresh", async () => {
      const onAuthFailure = vi.fn(async (_error?: unknown) => {});
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken: async () => {
          throw new TypeError("cannot read property of undefined");
        },
        onAuthFailure,
        onError,
      });

      queueAxiosError({ status: 401 });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "cannot read property of undefined",
      });
      expect(onAuthFailure).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "cannot read property of undefined",
        }),
        { type: "refresh" },
      );
    });

    it("onBusinessResponse throw Error 时会进入 onError(request)", async () => {
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: () => {
          throw new Error("business throw error");
        },
        onError,
      });

      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "business throw error",
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "business throw error" }),
        { type: "request" },
      );
    });

    it("onBusinessResponse 抛非 Error 值时仍应进入 onError(request)", async () => {
      // 契约预期：与 return new Error / throw Error 一致，最终失败都应可被 onError 观察。
      // 若请求失败但 onError 为 0，则属于钩子语义缺口/bug。
      const onError = vi.fn();
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: () => {
          // 故意抛字符串，验证 normalize 路径
          // eslint-disable-next-line no-throw-literal
          throw "business boom";
        },
        onError,
      });

      queueResponse({ status: 200, data: { ok: true } });
      await expect(http.get("/profile")).rejects.toBeTruthy();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.anything(), {
        type: "request",
      });
    });
  });
});
