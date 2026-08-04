import { describe, expect, it } from "vitest";
import { createHttpClient } from "../../src";
import {
  getHeader,
  queueCustomHandler,
  wait,
} from "../test-utils/http-test-server";

/**
 * 外部 QA / 对抗视角：只依据 README 公开语义验证 in-flight GET dedupe 的 key / params 边界。
 *
 * 文档锚点：
 * - 默认 key：method + baseURL + url + stableParams + headersProvider 快照 + 鉴权指纹
 * - headersProvider 快照不纳入调用方 config.headers；鉴权指纹隔离不同身份
 * - params 稳定支持 plain object / array / URLSearchParams / Date / Map / Set
 * - 循环引用会抛出可控错误
 * - 网络侧 config 以 leader 为准（first-wins）
 * - 请求级只能覆盖 enabled，不能改 generateKey
 */
describe("createHttpClient / dedupe adversarial key", () => {
  const createDedupeHttp = (
    options?: Partial<
      Omit<
        Parameters<typeof createHttpClient>[0],
        "refreshCooldownMs" | "refreshManager" | "refreshScopeKey"
      >
    >,
  ) =>
    createHttpClient({
      getAccessToken: async () => "",
      ...options,
      axiosConfig: {
        baseURL: "/api",
        ...options?.axiosConfig,
      },
      dedupePolicy: {
        enabled: true,
        ...options?.dedupePolicy,
      },
    });

  describe("headersProvider 快照进 key", () => {
    it("headersProvider 返回值不同时不会合并", async () => {
      const tenants = ["tenant-a", "tenant-b"];
      let call = 0;
      let requestCount = 0;

      const http = createDedupeHttp({
        headersProvider: async () => {
          const tenant = tenants[call] ?? "tenant-fallback";
          call += 1;
          return { "x-tenant-id": tenant };
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            tenant: getHeader(config.headers, "x-tenant-id"),
          },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            tenant: getHeader(config.headers, "x-tenant-id"),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(requestCount).toBe(2);
      expect(first.data.tenant).toBe("tenant-a");
      expect(second.data.tenant).toBe("tenant-b");
      expect(first.data.count).not.toBe(second.data.count);
    });

    it("headersProvider 返回值相同时会合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp({
        headersProvider: async () => ({
          "x-tenant-id": "tenant-a",
          "x-region": "cn",
        }),
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            tenant: getHeader(config.headers, "x-tenant-id"),
            region: getHeader(config.headers, "x-region"),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data).toEqual({
        count: 1,
        tenant: "tenant-a",
        region: "cn",
      });
      expect(second.data).toEqual(first.data);
    });

    it("headersProvider 键序不同但内容相同会合并", async () => {
      let call = 0;
      let requestCount = 0;
      const http = createDedupeHttp({
        headersProvider: async () => {
          call += 1;
          return call === 1
            ? { "x-tenant-id": "t1", "x-region": "cn", "x-env": "prod" }
            : { "x-env": "prod", "x-region": "cn", "x-tenant-id": "t1" };
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile"),
        http.get("/profile"),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
      expect(call).toBe(2);
    });
  });

  describe("调用方 headers 不进默认 key + first-wins", () => {
    it("调用方 headers 不同但 headersProvider 相同仍会合并，网络侧 first-wins", async () => {
      let requestCount = 0;
      let networkCustom: string | undefined;
      const http = createDedupeHttp({
        headersProvider: async () => ({ "x-tenant-id": "t1" }),
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        networkCustom = getHeader(config.headers, "x-custom");
        return {
          status: 200,
          data: {
            count: requestCount,
            networkCustom,
            tenant: getHeader(config.headers, "x-tenant-id"),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { headers: { "x-custom": "leader" } }),
        http.get("/profile", { headers: { "x-custom": "joiner" } }),
      ]);

      expect(requestCount).toBe(1);
      expect(networkCustom).toBe("leader");
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);
      expect(first.data.networkCustom).toBe("leader");
      expect(second.data.networkCustom).toBe("leader");
      expect(getHeader(first.config.headers, "x-custom")).toBe("leader");
      expect(getHeader(second.config.headers, "x-custom")).toBe("joiner");
    });

    it("无 headersProvider 时，仅调用方 headers 不同也会合并（默认 key 不含 config.headers）", async () => {
      let requestCount = 0;
      let networkCustom: string | undefined;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        networkCustom = getHeader(config.headers, "x-custom");
        return {
          status: 200,
          data: { count: requestCount, networkCustom },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { headers: { "x-custom": "a" } }),
        http.get("/profile", { headers: { "x-custom": "b" } }),
      ]);

      expect(requestCount).toBe(1);
      expect(networkCustom).toBe("a");
      expect(first.data.networkCustom).toBe("a");
      expect(second.data.networkCustom).toBe("a");
    });
  });

  describe("params 稳定序列化", () => {
    it("plain object 键序不同但内容相同会合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount, params: config.params },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", {
          params: { b: 2, a: 1, nested: { y: 2, x: 1 } },
        }),
        http.get("/profile", {
          params: { a: 1, nested: { x: 1, y: 2 }, b: 2 },
        }),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);
    });

    it("URLSearchParams 参数顺序不同会合并，内容不同不合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { params: new URLSearchParams("b=2&a=1") }),
        http.get("/profile", { params: new URLSearchParams("a=1&b=2") }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      const third = await http.get("/profile", {
        params: new URLSearchParams("a=1&b=3"),
      });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });

    it("Date 相同时间会合并，不同时间不合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const sameA = new Date("2020-01-01T00:00:00.000Z");
      const sameB = new Date("2020-01-01T00:00:00.000Z");
      const different = new Date("2021-01-01T00:00:00.000Z");

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { at: sameA } }),
        http.get("/profile", { params: { at: sameB } }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      const third = await http.get("/profile", { params: { at: different } });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });

    it("Set 内容相同（顺序不同）会合并，内容不同不合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { tags: new Set(["a", "b"]) } }),
        http.get("/profile", { params: { tags: new Set(["b", "a"]) } }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      const third = await http.get("/profile", {
        params: { tags: new Set(["x"]) },
      });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });

    it("Map 内容相同（键序不同）会合并，内容不同不合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const mapA = new Map<string, number>([
        ["b", 2],
        ["a", 1],
      ]);
      const mapB = new Map<string, number>([
        ["a", 1],
        ["b", 2],
      ]);
      const mapC = new Map<string, number>([
        ["a", 1],
        ["b", 3],
      ]);

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { filter: mapA } }),
        http.get("/profile", { params: { filter: mapB } }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      const third = await http.get("/profile", { params: { filter: mapC } });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });

    it("params 含 undefined 字段时序列化行为稳定（与缺省字段一致才合并）", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { a: 1, b: undefined } }),
        http.get("/profile", { params: { a: 1 } }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      // null 与 undefined 不应被误判成同一个“缺省”
      const third = await http.get("/profile", { params: { a: 1, b: null } });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });

    it("array params 内容相同会合并，内容不同不合并", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { params: { ids: [1, 2, 3] } }),
        http.get("/profile", { params: { ids: [1, 2, 3] } }),
      ]);
      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);

      const third = await http.get("/profile", { params: { ids: [3, 2, 1] } });
      expect(requestCount).toBe(2);
      expect(third.data.count).toBe(2);
    });
  });

  describe("自定义 generateKey 强制合并", () => {
    it("generateKey 固定 key 时不同 url/params/headers 也会合并，且 first-wins", async () => {
      let requestCount = 0;
      const http = createDedupeHttp({
        dedupePolicy: {
          enabled: true,
          generateKey: () => "force-same-key",
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: {
            count: requestCount,
            url: config.url,
            params: config.params,
            header: getHeader(config.headers, "x-view"),
          },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/admin", {
          params: { view: "admin" },
          headers: { "x-view": "admin" },
        }),
        http.get("/public", {
          params: { view: "public" },
          headers: { "x-view": "public" },
        }),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data).toEqual(second.data);
      expect(first.data.url).toBe("/admin");
      expect(first.data.params).toEqual({ view: "admin" });
      expect(first.data.header).toBe("admin");
      expect(first.config.url).toBe("/admin");
      expect(second.config.url).toBe("/public");
      expect(first.config.params).toEqual({ view: "admin" });
      expect(second.config.params).toEqual({ view: "public" });
    });

    it("请求级不能覆盖 generateKey，只能覆盖 enabled", async () => {
      let requestCount = 0;
      const http = createDedupeHttp({
        dedupePolicy: {
          enabled: true,
          generateKey: () => "client-fixed",
        },
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount, url: config.url },
          config,
        };
      });

      const [first, second] = await Promise.all([
        http.get("/a", {
          // @ts-expect-error 请求级只允许 enabled；这里故意传入观察行为
          dedupePolicy: { enabled: true, generateKey: () => "request-a" },
        }),
        http.get("/b", {
          // @ts-expect-error 同上
          dedupePolicy: { enabled: true, generateKey: () => "request-b" },
        }),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(1);
      expect(first.data.url).toBe("/a");
      expect(second.data.url).toBe("/a");
    });
  });

  describe("请求级 enabled 竞态", () => {
    it("客户端 enabled=true 时，并发 enabled=false 与默认请求不会互相合并", async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return {
          status: 200,
          data: { count: requestCount, path: "default" },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return {
          status: 200,
          data: { count: requestCount, path: "disabled" },
          config,
        };
      });

      const defaulted = http.get("/profile");
      const disabled = http.get("/profile", {
        dedupePolicy: { enabled: false },
      });

      await wait(20);
      expect(requestCount).toBe(2);
      release?.();

      const [first, second] = await Promise.all([defaulted, disabled]);
      expect(first.data.path).toBe("default");
      expect(second.data.path).toBe("disabled");
      expect(requestCount).toBe(2);
    });

    it("客户端未启用时，请求级 enabled=true 可临时启用合并", async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { dedupePolicy: { enabled: true } }),
        http.get("/profile", { dedupePolicy: { enabled: true } }),
      ]);

      expect(requestCount).toBe(1);
      expect(first.data).toEqual({ count: 1 });
      expect(second.data).toEqual({ count: 1 });
    });

    it("客户端未启用时，true 与 false 混合请求不会合并", async () => {
      let requestCount = 0;
      const http = createHttpClient({
        axiosConfig: { baseURL: "/api" },
        getAccessToken: async () => "",
      });

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { count: requestCount }, config };
      });

      const [first, second] = await Promise.all([
        http.get("/profile", { dedupePolicy: { enabled: true } }),
        http.get("/profile", { dedupePolicy: { enabled: false } }),
      ]);

      expect(requestCount).toBe(2);
      expect(first.data.count).toBe(1);
      expect(second.data.count).toBe(2);
    });

    it("in-flight 期间 enabled=false 新请求不应 join 已有 shared", async () => {
      let requestCount = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        await gate;
        return {
          status: 200,
          data: { count: requestCount, via: "shared" },
          config,
        };
      });
      queueCustomHandler(async (config) => {
        requestCount += 1;
        return {
          status: 200,
          data: { count: requestCount, via: "standalone" },
          config,
        };
      });

      const shared = http.get("/profile");
      await wait(10);
      const standalone = http.get("/profile", {
        dedupePolicy: { enabled: false },
      });

      await expect(standalone).resolves.toMatchObject({
        data: { via: "standalone" },
      });
      expect(requestCount).toBe(2);

      release?.();
      await expect(shared).resolves.toMatchObject({ data: { via: "shared" } });
      expect(requestCount).toBe(2);
    });
  });

  describe("循环引用 params", () => {
    it("params 循环引用会在请求发起阶段抛出错误，且不创建 shared 请求", async () => {
      let requestCount = 0;
      const http = createDedupeHttp();

      queueCustomHandler(async (config) => {
        requestCount += 1;
        return { status: 200, data: { ok: true }, config };
      });

      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;

      // README：循环引用会抛出可控错误。
      // 现有 axios merge 路径可能同步 RangeError；也可能异步 reject。
      let syncThrown: unknown;
      let promise: Promise<unknown> | undefined;
      try {
        promise = http.get("/profile", { params: cyclic });
      } catch (error) {
        syncThrown = error;
      }

      if (syncThrown !== undefined) {
        expect(syncThrown).toBeInstanceOf(Error);
      } else {
        await expect(promise).rejects.toBeInstanceOf(Error);
      }

      await wait(20);
      expect(requestCount).toBe(0);

      await expect(http.get("/profile")).resolves.toMatchObject({
        data: { ok: true },
      });
      expect(requestCount).toBe(1);
    });
  });
});
