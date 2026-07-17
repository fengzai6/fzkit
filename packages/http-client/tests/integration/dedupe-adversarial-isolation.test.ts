import axios, { AxiosError, type AxiosResponse } from "axios";
import { describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import {
  createRefreshAccessToken,
  createTokenStore,
  getHeader,
  queueAxiosError,
  queueCustomHandler,
  queueResponse,
} from "../test-utils/http-test-server";

/**
 * 对抗性场景：只基于 README 公开语义与现有 test-utils，
 * 聚焦 in-flight GET dedupe 的响应/错误隔离与并发竞态。
 *
 * 文档承诺（README dedupe 语义边界）：
 * - 成功响应深拷贝 data
 * - 失败时 error.response.data 也会深拷贝隔离
 * - headers/status/request 仍共享引用
 * - 底层网络 config 以 leader 为准（除 cancel/timeout）
 * - 内部 refresh / retry 在失败后 pending 已清理，可正常重放
 */
describe("createHttpClient / dedupe adversarial isolation", () => {
  describe("成功 data 隔离", () => {
    it("并发消费者各自 mutate 深层数组/对象时互不影响", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: {
          items: [{ id: 1, tags: ["a", "b"] }],
          meta: { page: 1, filters: { q: "x" } },
        },
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.data).not.toBe(second.data);
      expect(first.data.items).not.toBe(second.data.items);
      expect(first.data.items[0]).not.toBe(second.data.items[0]);
      expect(first.data.items[0].tags).not.toBe(second.data.items[0].tags);
      expect(first.data.meta.filters).not.toBe(second.data.meta.filters);

      first.data.items[0].tags.push("mutated-by-first");
      first.data.meta.filters.q = "first";
      second.data.items.push({ id: 2, tags: ["second"] });
      second.data.meta.page = 99;

      expect(second.data.items[0].tags).toEqual(["a", "b"]);
      expect(second.data.meta.filters.q).toBe("x");
      expect(first.data.items).toHaveLength(1);
      expect(first.data.meta.page).toBe(1);
    });

    it("大并发 join 时每个消费者拿到独立 data，单点 mutate 不串", async () => {
      const CONCURRENCY = 64;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return {
          status: 200,
          data: { nested: { value: 1 }, list: [0] },
          config,
        };
      });

      const promises = Array.from({ length: CONCURRENCY }, () =>
        http.get("/profile"),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      release?.();
      const responses = await Promise.all(promises);

      expect(requestCount).toBe(1);
      expect(responses).toHaveLength(CONCURRENCY);

      for (let i = 1; i < responses.length; i += 1) {
        expect(responses[i]?.data).not.toBe(responses[0]?.data);
        expect(responses[i]?.data.nested).not.toBe(responses[0]?.data.nested);
        expect(responses[i]?.data.list).not.toBe(responses[0]?.data.list);
      }

      responses[0]!.data.nested.value = 42;
      responses[0]!.data.list.push(7);
      responses[1]!.data.nested.value = 100;

      for (let i = 2; i < responses.length; i += 1) {
        expect(responses[i]?.data.nested.value).toBe(1);
        expect(responses[i]?.data.list).toEqual([0]);
      }
      expect(responses[0]!.data.nested.value).toBe(42);
      expect(responses[1]!.data.nested.value).toBe(100);
    });

    it("成功响应 headers/status/request 按文档可共享，但 data 必须独立", async () => {
      const sharedHeaders = { "x-shared": "1" };
      const sharedRequest = { mock: true, id: "req-1" };

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        statusText: "OK",
        headers: sharedHeaders,
        data: { value: 1 },
        request: sharedRequest,
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.status).toBe(second.status);
      // headers/request 不保证引用共享；只锁定 data 隔离
      expect(first.headers).toEqual(second.headers);

      expect(first.data).not.toBe(second.data);
      first.data.value = 9;
      expect(second.data.value).toBe(1);
    });
  });

  describe("错误 response.data 隔离", () => {
    it("合并 AxiosError 时，各自 mutate response.data 深层字段互不影响", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        throw new AxiosError(
          "boom",
          AxiosError.ERR_BAD_RESPONSE,
          config,
          { mock: true },
          {
            data: {
              code: 50001,
              details: { reasons: ["a"], payload: { n: 1 } },
            },
            status: 500,
            statusText: "Error",
            headers: { "x-err": "1" },
            config,
            request: { mock: true },
          },
        );
      });

      const [first, second] = await Promise.allSettled([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.status).toBe("rejected");
      expect(second.status).toBe("rejected");
      if (first.status !== "rejected" || second.status !== "rejected") {
        throw new Error("expected both rejected");
      }

      const err1 = first.reason as AxiosError;
      const err2 = second.reason as AxiosError;

      expect(err1).not.toBe(err2);
      expect(err1.response).not.toBe(err2.response);
      expect(err1.response?.data).not.toBe(err2.response?.data);

      const data1 = err1.response?.data as {
        details: { reasons: string[]; payload: { n: number } };
      };
      const data2 = err2.response?.data as {
        details: { reasons: string[]; payload: { n: number } };
      };

      data1.details.reasons.push("first");
      data1.details.payload.n = 9;
      expect(data2.details.reasons).toEqual(["a"]);
      expect(data2.details.payload.n).toBe(1);
    });

    it("大并发失败 join 时，每个错误的 response.data 独立", async () => {
      const CONCURRENCY = 48;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        throw new AxiosError(
          "server down",
          AxiosError.ERR_BAD_RESPONSE,
          config,
          { mock: true },
          {
            data: { nested: { value: 1 } },
            status: 503,
            statusText: "Error",
            headers: {},
            config,
          },
        );
      });

      const promises = Array.from({ length: CONCURRENCY }, () =>
        http.get("/profile"),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      release?.();
      const results = await Promise.allSettled(promises);

      expect(requestCount).toBe(1);
      expect(results.every((item) => item.status === "rejected")).toBe(true);

      const errors = results.map((item) => {
        if (item.status !== "rejected") {
          throw new Error("expected rejected");
        }
        return item.reason as AxiosError<{ nested: { value: number } }>;
      });

      for (let i = 1; i < errors.length; i += 1) {
        expect(errors[i]).not.toBe(errors[0]);
        expect(errors[i]?.response?.data).not.toBe(errors[0]?.response?.data);
        expect(errors[i]?.response?.data?.nested).not.toBe(
          errors[0]?.response?.data?.nested,
        );
      }

      errors[0]!.response!.data!.nested.value = 77;
      for (let i = 1; i < errors.length; i += 1) {
        expect(errors[i]?.response?.data?.nested.value).toBe(1);
      }
    });

    it("失败时 response.headers/request 可共享，但 response.data 必须独立", async () => {
      const sharedHeaders = { "x-err": "shared" };
      const sharedRequest = { mock: true };

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        throw new AxiosError(
          "boom",
          AxiosError.ERR_BAD_RESPONSE,
          config,
          sharedRequest,
          {
            data: { message: "nope" },
            status: 500,
            statusText: "Error",
            headers: sharedHeaders,
            config,
            request: sharedRequest,
          },
        );
      });

      const [first, second] = await Promise.allSettled([
        http.get("/profile"),
        http.get("/profile"),
      ]);
      if (first.status !== "rejected" || second.status !== "rejected") {
        throw new Error("expected both rejected");
      }

      const err1 = first.reason as AxiosError;
      const err2 = second.reason as AxiosError;

      // headers/request 不保证引用共享；只锁定 data 隔离
      expect(err1.response?.headers).toEqual(err2.response?.headers);

      expect(err1.response?.data).not.toBe(err2.response?.data);
      (err1.response!.data as { message: string }).message = "mutated";
      expect((err2.response!.data as { message: string }).message).toBe("nope");
    });
  });

  describe("transformResponse 与业务钩子隔离", () => {
    it("各自请求级 transformResponse 只看到原始 data，且 mutate 不串", async () => {
      const seen: unknown[] = [];

      const http = createHttpClient({
        axiosConfig: {
          baseURL: "/api",
          transformResponse: [
            (data) => {
              return data;
            },
          ],
        },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: '{"ok":true,"n":1}',
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile", {
          transformResponse: [
            (data) => {
              seen.push({ who: "first", raw: data });
              if (typeof data !== "string") {
                throw new Error(`first expected string, got ${typeof data}`);
              }
              const parsed = JSON.parse(data) as { ok: boolean; n: number };
              parsed.n = 11;
              return parsed;
            },
          ],
        }),
        http.get("/profile", {
          transformResponse: [
            (data) => {
              seen.push({ who: "second", raw: data });
              if (typeof data !== "string") {
                throw new Error(`second expected string, got ${typeof data}`);
              }
              const parsed = JSON.parse(data) as { ok: boolean; n: number };
              parsed.n = 22;
              return parsed;
            },
          ],
        }),
      ]);

      expect(seen).toHaveLength(2);
      expect(
        seen.every(
          (item) => (item as { raw: unknown }).raw === '{"ok":true,"n":1}',
        ),
      ).toBe(true);
      expect(first.data).toEqual({ ok: true, n: 11 });
      expect(second.data).toEqual({ ok: true, n: 22 });
      expect(first.data).not.toBe(second.data);
    });

    it("onBusinessResponse 对 response.data 的 mutate 不应污染其他 joiner", async () => {
      let hookCalls = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        onBusinessResponse: (response) => {
          hookCalls += 1;
          const data = response.data as { nested: { value: number } };
          data.nested.value = hookCalls * 100;
        },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: { nested: { value: 1 } },
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(hookCalls).toBe(2);
      expect(first.data.nested.value).not.toBe(1);
      expect(second.data.nested.value).not.toBe(1);
      expect(first.data).not.toBe(second.data);
      expect(first.data.nested).not.toBe(second.data.nested);

      first.data.nested.value = 999;
      expect(second.data.nested.value).not.toBe(999);
    });

    it("onError 对 error.response.data 的 mutate 不应污染其他 joiner", async () => {
      let onErrorCalls = 0;

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        onError: (error) => {
          onErrorCalls += 1;
          if (axios.isAxiosError(error) && error.response?.data) {
            const data = error.response.data as {
              nested: { value: number };
              touchedBy?: number;
            };
            data.nested.value = onErrorCalls * 10;
            data.touchedBy = onErrorCalls;
          }
        },
      });

      queueCustomHandler(async (config) => {
        throw new AxiosError(
          "boom",
          AxiosError.ERR_BAD_RESPONSE,
          config,
          { mock: true },
          {
            data: { nested: { value: 1 } },
            status: 500,
            statusText: "Error",
            headers: {},
            config,
          },
        );
      });

      const [first, second] = await Promise.allSettled([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(onErrorCalls).toBe(2);
      expect(first.status).toBe("rejected");
      expect(second.status).toBe("rejected");
      if (first.status !== "rejected" || second.status !== "rejected") {
        throw new Error("expected both rejected");
      }

      const d1 = (first.reason as AxiosError).response?.data as {
        nested: { value: number };
        touchedBy?: number;
      };
      const d2 = (second.reason as AxiosError).response?.data as {
        nested: { value: number };
        touchedBy?: number;
      };

      expect(d1).not.toBe(d2);
      expect(d1.nested).not.toBe(d2.nested);
      d1.nested.value = 12345;
      expect(d2.nested.value).not.toBe(12345);
    });
  });

  describe("leader/joiner config 可见性", () => {
    it("网络侧以 leader headers/params 为准，但各消费者 config 保持独立", async () => {
      const seen: Array<{
        header?: string;
        params: unknown;
      }> = [];

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        seen.push({
          header: getHeader(config.headers, "x-custom") ?? undefined,
          params: config.params,
        });
        return {
          status: 200,
          data: {
            networkHeader: getHeader(config.headers, "x-custom"),
            networkParams: config.params,
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", {
          headers: { "x-custom": "leader" },
          params: { from: "leader" },
        }),
        http.get("/profile", {
          headers: { "x-custom": "joiner" },
          params: { from: "leader" },
        }),
      ]);

      expect(seen).toHaveLength(1);
      expect(seen[0]?.header).toBe("leader");
      expect(first.data.networkHeader).toBe("leader");
      expect(second.data.networkHeader).toBe("leader");

      expect(first.config).not.toBe(second.config);
      expect(getHeader(first.config.headers, "x-custom")).toBe("leader");
      expect(getHeader(second.config.headers, "x-custom")).toBe("joiner");
    });

    it("leader 与 joiner params 不同时默认不应合并（避免 silent wrong data）", async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount, params: config.params },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount, params: config.params },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { page: 1 } }),
        http.get("/profile", { params: { page: 2 } }),
      ]);

      expect(requestCount).toBe(2);
      expect(first.data.params).toEqual({ page: 1 });
      expect(second.data.params).toEqual({ page: 2 });
    });

    it("自定义 generateKey 强制合并时，joiner 仍看到 leader 网络结果（first-wins 风险）", async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: {
          enabled: true,
          generateKey: () => "force-same",
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            params: config.params,
            header: getHeader(config.headers, "x-view"),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", {
          params: { view: "admin" },
          headers: { "x-view": "admin" },
        }),
        http.get("/profile", {
          params: { view: "public" },
          headers: { "x-view": "public" },
        }),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data).toEqual(second.data);
      expect(first.data.params).toEqual({ view: "admin" });
      expect(first.data.header).toBe("admin");

      expect(first.config.params).toEqual({ view: "admin" });
      expect(second.config.params).toEqual({ view: "public" });
    });
  });

  describe("与 retry / refresh 并发竞态", () => {
    it("并发 5xx + retry 成功后，各消费者 data 仍隔离", async () => {
      let attempts = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempts += 1;
        throw { status: 500, data: { message: "temp" } };
      });
      queueCustomHandler(async (config) => {
        attempts += 1;
        return {
          status: 200,
          data: { nested: { value: attempts }, ok: true },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        attempts += 1;
        return {
          status: 200,
          data: { nested: { value: attempts }, ok: true },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.data.ok).toBe(true);
      expect(second.data.ok).toBe(true);
      expect(first.data).not.toBe(second.data);
      expect(first.data.nested).not.toBe(second.data.nested);

      first.data.nested.value = 999;
      expect(second.data.nested.value).not.toBe(999);
    });

    it("并发 401 refresh 重放成功后，各消费者 data 仍隔离", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const refreshAccessToken = vi.fn(createRefreshAccessToken(tokenStore));

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken,
        dedupePolicy: { enabled: true },
      });

      queueAxiosError({ status: 401, data: { message: "unauthorized" } });
      queueResponse({
        status: 200,
        data: {
          accessToken: "new-access",
          refreshToken: "new-refresh",
        },
      });
      queueCustomHandler(async (config) => ({
        status: 200,
        data: {
          ok: true,
          auth: getHeader(config.headers, "Authorization"),
          nested: { value: 1 },
        },
        config,
      }));
      queueCustomHandler(async (config) => ({
        status: 200,
        data: {
          ok: true,
          auth: getHeader(config.headers, "Authorization"),
          nested: { value: 1 },
        },
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(first.data.auth).toBe("Bearer new-access");
      expect(second.data.auth).toBe("Bearer new-access");
      expect(first.data).not.toBe(second.data);
      expect(first.data.nested).not.toBe(second.data.nested);

      first.data.nested.value = 8;
      expect(second.data.nested.value).toBe(1);
    });

    it("并发 join 期间 leader 先失败再 retry，joiner 不应拿到半成品共享对象", async () => {
      let attempts = 0;
      let releaseFail: (() => void) | undefined;
      const failGate = new Promise<void>((resolve) => {
        releaseFail = resolve;
      });

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        retryPolicy: {
          maxRetries: 1,
          retryDelay: () => 0,
        },
      });

      queueCustomHandler(async () => {
        attempts += 1;
        await failGate;
        throw { status: 500, data: { phase: "fail", nested: { n: 1 } } };
      });
      queueCustomHandler(async (config) => {
        attempts += 1;
        return {
          status: 200,
          data: { phase: "ok", nested: { n: 2 } },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        attempts += 1;
        return {
          status: 200,
          data: { phase: "ok", nested: { n: 2 } },
          config,
        };
      });

      const p1 = http.get("/profile");
      const p2 = http.get("/profile");
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseFail?.();

      const [first, second] = await Promise.all([p1, p2]);
      expect(first.data.phase).toBe("ok");
      expect(second.data.phase).toBe("ok");
      expect(first.data).not.toBe(second.data);
      first.data.nested.n = 99;
      expect(second.data.nested.n).toBe(2);
      expect(attempts).toBeGreaterThanOrEqual(2);
    });

    it("refresh 失败后，各 joiner 的错误实例独立", async () => {
      const tokenStore = createTokenStore("old-access", "old-refresh");
      const onAuthFailure = vi.fn(async () => {});

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: tokenStore.getAccessToken,
        refreshAccessToken: async () => {
          const response = await axios.post("/auth/refresh", {
            refreshToken: "old-refresh",
          });
          return (response.data as { accessToken?: string }).accessToken ?? "";
        },
        onAuthFailure,
        dedupePolicy: { enabled: true },
      });

      queueAxiosError({
        status: 401,
        data: { message: "unauthorized", nested: { v: 1 } },
      });
      queueAxiosError({
        status: 401,
        data: { message: "refresh expired", nested: { v: 1 } },
      });

      const [first, second] = await Promise.allSettled([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.status).toBe("rejected");
      expect(second.status).toBe("rejected");
      expect(onAuthFailure).toHaveBeenCalled();
      if (first.status !== "rejected" || second.status !== "rejected") {
        throw new Error("expected both rejected");
      }

      expect(first.reason).not.toBe(second.reason);
      const r1 = first.reason as AxiosError;
      const r2 = second.reason as AxiosError;
      if (r1.response?.data && r2.response?.data) {
        expect(r1.response.data).not.toBe(r2.response.data);
        (r1.response.data as { nested?: { v: number } }).nested = { v: 9 };
        expect(
          (r2.response.data as { nested?: { v: number } }).nested?.v,
        ).not.toBe(9);
      }
    });
  });

  describe("极端竞态与时序", () => {
    it("微任务交错：先 settle 的消费者 mutate 后，后 settle 的消费者仍应看到干净拷贝", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      queueCustomHandler(async (config) => {
        await gate;
        return {
          status: 200,
          data: { nested: { value: 1 }, arr: [1] },
          config,
        };
      });

      let firstData: { nested: { value: number }; arr: number[] } | undefined;
      const firstPromise = http.get("/profile").then((res) => {
        firstData = res.data;
        res.data.nested.value = 100;
        res.data.arr.push(2);
        return res;
      });

      const secondPromise = http.get("/profile");
      await new Promise((resolve) => setTimeout(resolve, 10));
      release?.();

      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(firstData).toBe(first.data);
      expect(first.data.nested.value).toBe(100);
      expect(first.data.arr).toEqual([1, 2]);
      expect(second.data.nested.value).toBe(1);
      expect(second.data.arr).toEqual([1]);
      expect(second.data).not.toBe(first.data);
    });

    it("同一 tick 内 100 路 join，只发 1 次网络，且 data 全部独立", async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { nested: { value: 1 } },
          config,
        };
      });

      const promises = Array.from({ length: 100 }, () => http.get("/profile"));
      const responses = await Promise.all(promises);

      expect(requestCount).toBe(1);
      const refs = new Set(responses.map((item) => item.data));
      expect(refs.size).toBe(100);

      responses[50]!.data.nested.value = 50;
      expect(responses[0]!.data.nested.value).toBe(1);
      expect(responses[99]!.data.nested.value).toBe(1);
    });

    it("成功响应 data 为数组时，push/shift 不串扰", async () => {
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: [
          { id: 1, nested: { v: 1 } },
          { id: 2, nested: { v: 2 } },
        ],
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/list"),
        http.get("/list"),
      ]);

      expect(Array.isArray(first.data)).toBe(true);
      expect(first.data).not.toBe(second.data);
      first.data.push({ id: 3, nested: { v: 3 } });
      first.data[0].nested.v = 9;
      expect(second.data).toHaveLength(2);
      expect(second.data[0].nested.v).toBe(1);
    });

    it("validateStatus 把 500 当成功时，data 仍应隔离", async () => {
      const http = createHttpClient({
        axiosConfig: {
          baseURL: "/api",
          validateStatus: () => true,
        },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
      });

      queueCustomHandler(async (config) => ({
        status: 500,
        data: { nested: { value: 1 }, ok: false },
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.status).toBe(500);
      expect(second.status).toBe(500);
      expect(first.data).not.toBe(second.data);
      first.data.nested.value = 8;
      expect(second.data.nested.value).toBe(1);
    });

    it("onBusinessResponse 返回替换响应时，不应让 joiner 共享同一替换对象", async () => {
      const replaced: AxiosResponse = {
        data: { nested: { value: 1 }, source: "replaced" },
        status: 200,
        statusText: "OK",
        headers: {},
        config: {} as never,
      };

      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
        dedupePolicy: { enabled: true },
        onBusinessResponse: () => replaced,
      });

      queueCustomHandler(async (config) => ({
        status: 200,
        data: { nested: { value: 0 }, source: "raw" },
        config,
      }));

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(first.data.source).toBe("replaced");
      expect(second.data.source).toBe("replaced");
      if (first.data === second.data) {
        throw new Error(
          "onBusinessResponse replacement is shared across deduped consumers",
        );
      }
      first.data.nested.value = 9;
      expect(second.data.nested.value).toBe(1);
    });
  });
});
