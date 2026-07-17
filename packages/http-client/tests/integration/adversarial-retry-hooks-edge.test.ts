import axios, { AxiosError } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
  wait,
} from "../test-utils/http-test-server";

/**
 * 对抗测试（edge）：retry / hooks 边界补刀
 *
 * 约束：
 * - 只按 README + public 类型契约断言
 * - 不重复以“onBusinessResponse throw 非 Error 时 onError=0”
 *   和“并发 refresh 失败 onError 合并”作为主断言
 * - 允许失败断言保留，用于暴露真实 bug / 文档缺口
 */
describe("adversarial / retry-hooks-edge", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("onError 替换语义", () => {
    it("onError 在 refresh 路径替换错误后，调用方收到替换后的错误内容与自定义属性", async () => {
      // 共享 refresh 失败会对 waiter 分叉错误实例，不保证与 onError 返回值引用同一对象；
      // 但 message / name / 自定义属性必须保留。
      const originalRefreshError = new axios.AxiosError("refresh network");
      const mapped = new Error("mapped refresh failure") as Error & {
        code?: string;
        meta?: { source: string };
      };
      mapped.name = "MappedRefreshError";
      mapped.code = "MAPPED_REFRESH";
      mapped.meta = { source: "onError" };
      const onError = vi.fn(() => mapped);

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken: async () => {
          throw originalRefreshError;
        },
        onError,
      });

      queueAxiosError({ status: 401, data: { message: "unauthorized" } });

      const err = await http.get("/profile").then(
        () => {
          throw new Error("expected reject");
        },
        (error) => error as Error & { code?: string; meta?: { source: string } },
      );

      expect(err.message).toBe("mapped refresh failure");
      expect(err.name).toBe("MappedRefreshError");
      expect(err.code).toBe("MAPPED_REFRESH");
      expect(err.meta).toEqual({ source: "onError" });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "refresh network" }),
        { type: "refresh" },
      );
      expect(err).not.toBe(originalRefreshError);
    });

    it("onError 在 request 路径返回 AxiosError 形态时，调用方收到该 AxiosError", async () => {
      const mapped = new AxiosError(
        "mapped axios error",
        AxiosError.ERR_BAD_RESPONSE,
      );
      mapped.response = {
        status: 418,
        data: { mapped: true },
        headers: {},
        statusText: "I am a teapot",
        config: {} as never,
      };
      const onError = vi.fn(() => mapped);

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
      });

      queueAxiosError({
        message: "original 500",
        status: 500,
        data: { original: true },
      });

      const err = await http.get("/profile").then(
        () => {
          throw new Error("expected reject");
        },
        (error) => error as AxiosError,
      );

      expect(err).toBe(mapped);
      expect(axios.isAxiosError(err)).toBe(true);
      expect(err.message).toBe("mapped axios error");
      expect(err.response?.status).toBe(418);
      expect(err.response?.data).toEqual({ mapped: true });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          isAxiosError: true,
          message: "original 500",
          response: expect.objectContaining({ status: 500 }),
        }),
        { type: "request" },
      );
    });
  });

  describe("headersProvider × retry × onError", () => {
    it("5xx 重试过程中 headersProvider 每次重跑；最终失败 onError 只一次", async () => {
      let providerCalls = 0;
      const onError = vi.fn();
      const attemptHeaders: string[] = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "tok",
        headersProvider: () => {
          providerCalls += 1;
          return { "x-attempt": String(providerCalls) };
        },
        onError,
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });

      for (let i = 0; i < 3; i += 1) {
        queueCustomHandler(async (config) => {
          attemptHeaders.push(getHeader(config.headers, "x-attempt") ?? "");
          throw { status: 503, data: { message: "unavailable" } };
        });
      }

      await expect(http.get("/profile")).rejects.toMatchObject({
        response: { status: 503 },
      });

      // 初始 + 2 次重试，每次都应重新跑 headersProvider
      expect(providerCalls).toBe(3);
      expect(attemptHeaders).toEqual(["1", "2", "3"]);
      // 中间重试失败不应泄漏 onError；只在最终失败触发一次
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.anything(), {
        type: "request",
      });
    });
  });

  describe("shouldRetry / retryDelay 异常与脏值", () => {
    it("shouldRetry 抛异常时：请求应失败，且不应死循环重试", async () => {
      let attempt = 0;
      const shouldRetry = vi.fn(() => {
        throw new Error("shouldRetry boom");
      });
      const onError = vi.fn();

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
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

      const err = await http.get("/profile").then(
        () => {
          throw new Error("expected reject");
        },
        (error) => error as Error,
      );

      // 契约预期：shouldRetry 抛错应中断重试（至少不空耗 maxRetries）
      expect(attempt).toBe(1);
      expect(shouldRetry).toHaveBeenCalledTimes(1);
      // 失败结果可观察；优先透传 shouldRetry 异常本身
      expect(err).toMatchObject({ message: "shouldRetry boom" });
      // 最终失败应可被 onError 观察（request）。
      // 若 onError=0：shouldRetry 异常路径绕过了 hooks，属于真实 bug / 文档缺口。
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.anything(), {
        type: "request",
      });
    });

    it("retryDelay 抛异常时：请求应失败，且应进入 onError(request)", async () => {
      let attempt = 0;
      const retryDelay = vi.fn(() => {
        throw new Error("retryDelay boom");
      });
      const onError = vi.fn();

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
        retryPolicy: {
          maxRetries: 2,
          shouldRetry: () => true,
          retryDelay,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 500, data: { message: "server error" } };
      });

      await expect(http.get("/profile")).rejects.toMatchObject({
        message: "retryDelay boom",
      });
      expect(attempt).toBe(1);
      expect(retryDelay).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "retryDelay boom" }),
        { type: "request" },
      );
    });

    it("retryDelay 返回负数时：不应无限挂起，最终仍能完成失败/成功路径", async () => {
      vi.useFakeTimers();
      const retryDelay = vi.fn(() => -50);
      let attempt = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 1,
          retryDelay,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 500, data: { message: "server error" } };
      });
      queueCustomHandler(async (config) => {
        attempt += 1;
        return { status: 200, data: { ok: true }, config };
      });

      const promise = http.get("/profile");
      // 即使 delay 为负，也推进一些时间，避免实现把负值当超长 delay
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(promise).resolves.toMatchObject({ data: { ok: true } });
      expect(attempt).toBe(2);
      expect(retryDelay).toHaveBeenCalledTimes(1);
      expect(retryDelay).toHaveBeenCalledWith(0);
    });

    it("retryDelay 返回 NaN 时：不应永久挂起，最终仍能完成失败路径", async () => {
      // NaN 传给 setTimeout 在 Node 会告警/异常路径；契约期望：不永久挂起。
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => Number.NaN,
        },
      });
      queueAxiosError({ status: 500 });
      queueAxiosError({ status: 500 });

      const resultPromise = Promise.allSettled([http.get("/profile")]);
      // 给事件循环一点时间；若永久挂起则超时失败
      await wait(50);
      const raced = await Promise.race([
        resultPromise.then((r) => r[0]),
        wait(200).then(() => ({ status: "timeout" as const })),
      ]);
      expect(raced).not.toEqual({ status: "timeout" });
      if (raced && typeof raced === "object" && "status" in raced && raced.status !== "timeout") {
        expect(["fulfilled", "rejected"]).toContain((raced as PromiseSettledResult<unknown>).status);
      }
    });

    it("maxRetries 很大但 shouldRetry 很快 false：只尝试一次且不空耗", async () => {
      let attempt = 0;
      const shouldRetry = vi.fn(() => false);
      const retryDelay = vi.fn(() => 0);

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 10_000,
          shouldRetry,
          retryDelay,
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
      expect(retryDelay).not.toHaveBeenCalled();
    });
  });

  describe("401 无 refresh 时 hooks 顺序", () => {
    it("未启用 refresh 的 401：onAuthFailure 与 onError 都触发，且 onError type=request", async () => {
      const order: string[] = [];
      const onError = vi.fn();
      const onAuthFailure = vi.fn(async (_error?: unknown) => {});

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        // 故意不传 refreshAccessToken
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
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          isAxiosError: true,
          response: expect.objectContaining({ status: 401 }),
        }),
        { type: "request" },
      );
      // README 未写死顺序；这里记录实际顺序，作为文档补齐依据。
      expect(order).toHaveLength(2);
      expect(new Set(order)).toEqual(
        new Set(["onAuthFailure", "onError:request"]),
      );
      // 若顺序稳定，优先期望：先收尾登出，再对外暴露错误
      // （若失败，说明文档需明确或实现顺序需固定）
      expect(order).toEqual(["onAuthFailure", "onError:request"]);
    });
  });

  describe("onBusinessResponse 形态边界", () => {
    it("返回缺字段但看起来像 response 的对象时，不应替换原响应", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse: () =>
          ({
            // 看起来像 response，但缺 statusText / headers / config
            status: 200,
            data: { spoofed: true },
            headers: { "x-spoof": "1" },
          }) as unknown as import("axios").AxiosResponse,
      });

      queueResponse({ status: 200, data: { original: true } });
      const response = await http.get("/profile");
      expect(response.data).toEqual({ original: true });
    });

    it("异步 resolve void 后走成功路径，且不触发 onError", async () => {
      const onError = vi.fn();
      const onBusinessResponse = vi.fn(async () => {
        await wait(5);
        // 显式 resolve void
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onBusinessResponse,
        onError,
      });

      queueResponse({ status: 200, data: { ok: true, n: 1 } });
      const response = await http.get("/profile");

      expect(response.data).toEqual({ ok: true, n: 1 });
      expect(onBusinessResponse).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe("重试耗尽与 4xx 不重试", () => {
    it("重试耗尽后 error 仍是原始最后一次 AxiosError（status/data 保留）", async () => {
      const onError = vi.fn((error) => error);
      let attempt = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        onError,
        retryPolicy: {
          maxRetries: 2,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 500, data: { attempt: 1, msg: "a" } };
      });
      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 502, data: { attempt: 2, msg: "b" } };
      });
      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 503, data: { attempt: 3, msg: "final" } };
      });

      const err = await http.get("/profile").then(
        () => {
          throw new Error("expected reject");
        },
        (error) => error as AxiosError,
      );

      expect(attempt).toBe(3);
      expect(axios.isAxiosError(err)).toBe(true);
      expect(err.response?.status).toBe(503);
      expect(err.response?.data).toEqual({ attempt: 3, msg: "final" });
      expect(onError).toHaveBeenCalledTimes(1);
      // onError 入参也应是最后一次错误
      expect(onError.mock.calls[0]?.[0]).toMatchObject({
        response: { status: 503, data: { attempt: 3, msg: "final" } },
      });
    });

    it("业务 403/404 在默认 retry 策略下绝不重试", async () => {
      let defaultAttempts = 0;
      const httpDefault = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 3,
          retryDelay: () => 0,
        },
      });
      queueCustomHandler(async () => {
        defaultAttempts += 1;
        throw { status: 403, data: { message: "forbidden" } };
      });
      await expect(httpDefault.get("/secret")).rejects.toMatchObject({
        response: { status: 403 },
      });
      expect(defaultAttempts).toBe(1);

      let notFoundAttempts = 0;
      const http404 = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 3,
          retryDelay: () => 0,
        },
      });
      queueCustomHandler(async () => {
        notFoundAttempts += 1;
        throw { status: 404, data: { message: "missing" } };
      });
      await expect(http404.get("/missing")).rejects.toMatchObject({
        response: { status: 404 },
      });
      expect(notFoundAttempts).toBe(1);
    });

    it("业务 403 在自定义 shouldRetry=true 时允许用户强制重试（覆盖契约）", async () => {
      const shouldRetry = vi.fn(() => true);
      let attempt = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        retryPolicy: {
          maxRetries: 1,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 403, data: { message: "forbidden" } };
      });
      queueCustomHandler(async (config) => {
        attempt += 1;
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get("/secret")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(attempt).toBe(2);
      expect(shouldRetry).toHaveBeenCalled();
    });
  });

  describe("unauthorizedStatusCode × 通用 retry 交叉", () => {
    it("自定义 unauthorizedStatusCode=498 时，普通 401 不走 refresh；默认 shouldRetry 下也不重试", async () => {
      const refreshAccessToken = vi.fn(async () => "new-access");
      const shouldRetry = vi.fn(
        (error: unknown) =>
          // 显式复现默认策略：仅网络错误 / 5xx
          axios.isAxiosError(error) &&
          (!error.response ||
            (error.response.status >= 500 && error.response.status <= 599)),
      );
      let attempt = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken,
        unauthorizedStatusCode: 498,
        retryPolicy: {
          maxRetries: 2,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempt += 1;
        throw { status: 401, data: { message: "not the unauthorized code" } };
      });

      await expect(http.get("/profile")).rejects.toMatchObject({
        response: { status: 401 },
      });
      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(attempt).toBe(1);
      expect(shouldRetry).toHaveBeenCalledTimes(1);
      expect(shouldRetry).toHaveReturnedWith(false);
    });

    it("自定义 unauthorizedStatusCode=498 时，普通 401 + shouldRetry=true 会走通用 retry 而非 refresh", async () => {
      const refreshAccessToken = vi.fn(async () => "new-access");
      const shouldRetry = vi.fn(() => true);
      const attempts: number[] = [];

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

      queueCustomHandler(async () => {
        attempts.push(401);
        throw { status: 401, data: { message: "plain 401" } };
      });
      queueCustomHandler(async (config) => {
        attempts.push(200);
        return { status: 200, data: { ok: true }, config };
      });

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(shouldRetry).toHaveBeenCalledTimes(1);
      expect(attempts).toEqual([401, 200]);
    });

    it("自定义 unauthorizedStatusCode=498 时，498 仍优先 refresh 且不进通用 retry", async () => {
      const refreshAccessToken = vi.fn(async () => "new-access");
      const shouldRetry = vi.fn(() => true);
      const onError = vi.fn();

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "old",
        refreshAccessToken,
        unauthorizedStatusCode: 498,
        onError,
        retryPolicy: {
          maxRetries: 3,
          shouldRetry,
          retryDelay: () => 0,
        },
      });

      queueAxiosError({ status: 498, data: { message: "token expired" } });
      // refresh 后重放
      queueCustomHandler(async (config) => ({
        status: 200,
        data: { auth: getHeader(config.headers, "Authorization") },
        config,
      }));

      const response = await http.get("/profile");
      expect(response.data).toEqual({ auth: "Bearer new-access" });
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(shouldRetry).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });
  });
});
