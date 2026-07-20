import axios from "axios";
import { describe, expect, it } from "vitest";
import { createHttpClient } from "../../src";
import {
  queueCustomHandler,
  wait,
} from "../test-utils/http-test-server";

/**
 * 外部 QA / 对抗视角：只依据 README 公开语义验证 in-flight GET dedupe 的 timeout 边界。
 * 文档锚点：
 * - 每个消费者按自己的 timeout 做本地超时
 * - shared 物理超时取当前参与者中的 max(timeout)
 * - 任一参与者 timeout === 0（显式关闭）时，shared 不强制超时
 * - 客户端默认 timeout: 15_000，未单独配置时会按该值参与 max 计算
 * - 网络侧 config 以 leader 为准（除 cancel/timeout 外）
 */
describe("createHttpClient / dedupe adversarial timeout", () => {
  const createDedupeHttp = (axiosConfig: Record<string, unknown> = {}) =>
    createHttpClient({
      axiosConfig: { baseURL: "/api", ...axiosConfig },
      getAccessToken: async () => "",
      dedupePolicy: { enabled: true },
    });

  const queueAbortAwareHandler = (options?: {
    onStart?: (config: any) => void;
    onAbort?: () => void;
    gate?: Promise<void>;
    data?: unknown;
    hangForever?: boolean;
  }) => {
    let requestCount = 0;
    let underlyingAborted = false;
    let lastConfig: any;
    let startedAt = 0;

    queueCustomHandler(async (config) => {
      requestCount += 1;
      lastConfig = config;
      startedAt = Date.now();
      options?.onStart?.(config);

      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          underlyingAborted = true;
          options?.onAbort?.();
          reject(new axios.CanceledError("canceled"));
          return;
        }

        const onAbort = () => {
          underlyingAborted = true;
          options?.onAbort?.();
          reject(new axios.CanceledError("canceled"));
        };

        signal?.addEventListener?.("abort", onAbort, { once: true });

        if (options?.gate) {
          void options.gate.then(() => {
            signal?.removeEventListener?.("abort", onAbort);
            resolve();
          });
          return;
        }

        if (!options?.hangForever) {
          // 默认挂起直到 abort；测试需保证会 abort / 提供 gate。
        }
      });

      return {
        status: 200,
        data: options?.data ?? { ok: true, attempt: requestCount },
        config,
      };
    });

    return {
      get requestCount() {
        return requestCount;
      },
      get underlyingAborted() {
        return underlyingAborted;
      },
      get lastConfig() {
        return lastConfig;
      },
      get startedAt() {
        return startedAt;
      },
    };
  };

  it("不同 timeout 仍应合并为一次底层请求", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const short = http.get("/profile", { timeout: 40 });
    const long = http.get("/profile", { timeout: 200 });

    await wait(15);
    expect(probe.requestCount).toBe(1);

    // short 本地超时后不应把 shared 掐死
    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(probe.requestCount).toBe(1);
  });

  it("本地 timeout 错误消息应反映消费者自己的 timeout，而不是 shared max", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    queueAbortAwareHandler({ gate });

    const short = http.get("/profile", { timeout: 25 });
    const long = http.get("/profile", { timeout: 300 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 25ms exceeded",
    });

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true } });
  });

  it("三档 timeout：短/中本地超时，长仍可成功，且 shared 只发一次", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const short = http.get("/profile", { timeout: 30 });
    const mid = http.get("/profile", { timeout: 70 });
    const long = http.get("/profile", { timeout: 250 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 30ms exceeded",
    });
    await expect(mid).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 70ms exceeded",
    });
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(probe.requestCount).toBe(1);
  });

  it("短超时离开后，长请求应继续存活到自己的本地 timeout", async () => {
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ hangForever: true });

    const short = http.get("/profile", { timeout: 30 });
    const long = http.get("/profile", { timeout: 120 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });

    // short 离开后的一段时间，shared 不应立刻被掐死
    await wait(40);
    expect(probe.underlyingAborted).toBe(false);

    await expect(long).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 120ms exceeded",
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(true);
  });

  it("late joiner 更短 timeout：本地先超时，不应把仍在场的更长 timeout shared 提前掐死", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const long = http.get("/profile", { timeout: 200 });
    await wait(20);
    const short = http.get("/profile", { timeout: 30 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 30ms exceeded",
    });
    await wait(30);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true } });
    expect(probe.requestCount).toBe(1);
  });

  it("late joiner 更长 timeout 应延长 shared 物理超时，而不是沿用 leader 的短 timeout", async () => {
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ hangForever: true });

    const short = http.get("/profile", { timeout: 40 });
    await wait(15);
    const long = http.get("/profile", { timeout: 130 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });

    // 若 shared 仍按 40ms，这里 long 会几乎同时被 abort
    await wait(50);
    expect(probe.underlyingAborted).toBe(false);

    await expect(long).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 130ms exceeded",
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(true);
  });

  it("timeout=0 参与者在场时，有限 timeout 的本地超时后 shared 仍不强制超时", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const finite = http.get("/profile", { timeout: 35 });
    const immortal = http.get("/profile", { timeout: 0 });

    await expect(finite).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });

    // 超过任何有限 timeout 之后，shared 仍应存活
    await wait(80);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(immortal).resolves.toMatchObject({ data: { ok: true } });
  });

  it("late joiner timeout=0 应把 shared 从强制超时切换为不强制超时", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    // leader 只有 45ms；若 late joiner 的 0 没让 shared 变成 immortal，
    // 底层会在 ~45ms 被 abort。
    const finite = http.get("/profile", { timeout: 45 });
    await wait(15);
    const immortal = http.get("/profile", { timeout: 0 });

    await expect(finite).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });
    await wait(80);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(immortal).resolves.toMatchObject({ data: { ok: true } });
  });

  it("timeout=0 离开后，剩余有限 timeout 应按 max 重新约束 shared", async () => {
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ hangForever: true });
    const immortalController = new AbortController();

    const immortal = http.get("/profile", {
      timeout: 0,
      signal: immortalController.signal,
    });
    const long = http.get("/profile", { timeout: 90 });

    await wait(25);
    expect(probe.underlyingAborted).toBe(false);

    immortalController.abort();
    await expect(immortal).rejects.toMatchObject({ code: "ERR_CANCELED" });

    await expect(long).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 90ms exceeded",
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(true);
  });

  it("多个 timeout=0 中只离开一个时，shared 仍应保持不强制超时", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });
    const c1 = new AbortController();

    const immortal1 = http.get("/profile", {
      timeout: 0,
      signal: c1.signal,
    });
    const immortal2 = http.get("/profile", { timeout: 0 });
    const finite = http.get("/profile", { timeout: 40 });

    await expect(finite).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });

    c1.abort();
    await expect(immortal1).rejects.toMatchObject({ code: "ERR_CANCELED" });

    await wait(70);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(immortal2).resolves.toMatchObject({ data: { ok: true } });
  });

  it("客户端默认 timeout 应参与 max 计算：未配置请求 timeout 时用 defaults", async () => {
    // 用较小的 axiosConfig.timeout 代替真实 15s，验证“未单独配置时按客户端默认参与 max”
    const http = createDedupeHttp({ timeout: 80 });
    const probe = queueAbortAwareHandler({ hangForever: true });

    const withDefault = http.get("/profile"); // 期望继承 80
    const explicitShort = http.get("/profile", { timeout: 30 });

    await expect(explicitShort).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 30ms exceeded",
    });

    // short 离开后，shared 应按默认 80 继续，而不是跟着 30 一起死
    await wait(25);
    expect(probe.underlyingAborted).toBe(false);

    await expect(withDefault).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 80ms exceeded",
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(true);
  });

  it("请求显式 timeout 应覆盖客户端默认，并让 shared max 取显式值", async () => {
    const http = createDedupeHttp({ timeout: 40 });
    const probe = queueAbortAwareHandler({ hangForever: true });

    // leader 用默认 40；late joiner 显式 120，应抬高 shared
    const leader = http.get("/profile");
    await wait(10);
    const joiner = http.get("/profile", { timeout: 120 });

    await expect(leader).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 40ms exceeded",
    });

    await wait(40);
    expect(probe.underlyingAborted).toBe(false);

    await expect(joiner).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 120ms exceeded",
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(true);
  });

  it("中间档 timeout 离开后，shared max 仍应由仍在场的更大 timeout 决定", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const short = http.get("/profile", { timeout: 30 });
    const mid = http.get("/profile", { timeout: 80 });
    const long = http.get("/profile", { timeout: 220 });

    await expect(short).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });
    await expect(mid).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 80ms exceeded",
    });

    // mid 离开后，不应因为 max 重算错误而 abort long
    await wait(40);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true } });
  });

  it("全员都因本地 timeout 离开后，shared 应被 abort，且同 key 新请求可重新发起", async () => {
    const http = createDedupeHttp();
    const firstProbe = queueAbortAwareHandler({ hangForever: true });

    const a = http.get("/profile", { timeout: 35 });
    const b = http.get("/profile", { timeout: 55 });

    await expect(Promise.allSettled([a, b])).resolves.toEqual([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
    ]);
    await wait(30);
    expect(firstProbe.underlyingAborted).toBe(true);
    expect(firstProbe.requestCount).toBe(1);

    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true, phase: "second" },
      config,
    }));

    await expect(http.get("/profile", { timeout: 100 })).resolves.toMatchObject({
      data: { ok: true, phase: "second" },
    });
  });

  it("timeout=0 的消费者自身不应触发本地 ECONNABORTED", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    queueAbortAwareHandler({ gate });

    const immortal = http.get("/profile", { timeout: 0 });
    await wait(60);

    // 还没 release，不应已因 timeout 拒绝
    let settled = false;
    void immortal.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await wait(10);
    expect(settled).toBe(false);

    release?.();
    await expect(immortal).resolves.toMatchObject({ data: { ok: true } });
  });

  it("本地 timeout 与用户 cancel 交错：cancel 短请求后，长 timeout 仍存活", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });
    const controller = new AbortController();

    const canceled = http.get("/profile", {
      timeout: 200,
      signal: controller.signal,
    });
    const long = http.get("/profile", { timeout: 200 });

    await wait(15);
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: "ERR_CANCELED" });
    await wait(20);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true } });
  });

  it("极短 timeout(1ms) 与正常 timeout 合并时，不应污染长请求结果", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const tiny = http.get("/profile", { timeout: 1 });
    const long = http.get("/profile", { timeout: 150 });

    await expect(tiny).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
    });
    await wait(20);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(long).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(probe.requestCount).toBe(1);
  });

  it("shared 物理超时触发时，所有仍在场消费者都应失败（不只 leader）", async () => {
    const http = createDedupeHttp();
    queueAbortAwareHandler({ hangForever: true });

    // 两边 timeout 相同，确保 shared max = 本地 timeout，观察是否双方都收到超时
    const a = http.get("/profile", { timeout: 60 });
    const b = http.get("/profile", { timeout: 60 });

    const results = await Promise.allSettled([a, b]);
    expect(results).toEqual([
      expect.objectContaining({
        status: "rejected",
        reason: expect.objectContaining({
          code: axios.AxiosError.ECONNABORTED,
          message: "timeout of 60ms exceeded",
        }),
      }),
      expect.objectContaining({
        status: "rejected",
        reason: expect.objectContaining({
          code: axios.AxiosError.ECONNABORTED,
          message: "timeout of 60ms exceeded",
        }),
      }),
    ]);
  });

  it("有限 timeout 全部离开后，不应留下可被新请求错误复用的 immortal shared", async () => {
    const http = createDedupeHttp();
    const first = queueAbortAwareHandler({ hangForever: true });

    const p1 = http.get("/profile", { timeout: 30 });
    const p2 = http.get("/profile", { timeout: 50 });
    await expect(Promise.allSettled([p1, p2])).resolves.toEqual([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
    ]);
    await wait(30);
    expect(first.underlyingAborted).toBe(true);

    // 新请求应创建新的底层请求；若错误复用已关闭 shared，可能立刻失败或永不返回
    queueCustomHandler(async (config) => {
      await wait(20);
      return { status: 200, data: { ok: true, phase: "fresh" }, config };
    });

    await expect(
      Promise.race([
        http.get("/profile", { timeout: 200 }),
        wait(300).then(() => {
          throw new Error("new request hung on closed shared");
        }),
      ])
    ).resolves.toMatchObject({ data: { ok: true, phase: "fresh" } });
  });

  it("timeout=0 leader + 有限 timeout joiner：joiner 本地超时后，leader 仍可等待结果", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = createDedupeHttp();
    const probe = queueAbortAwareHandler({ gate });

    const leader = http.get("/profile", { timeout: 0 });
    const joiner = http.get("/profile", { timeout: 40 });

    await expect(joiner).rejects.toMatchObject({
      code: axios.AxiosError.ECONNABORTED,
      message: "timeout of 40ms exceeded",
    });
    await wait(50);
    expect(probe.underlyingAborted).toBe(false);

    release?.();
    await expect(leader).resolves.toMatchObject({ data: { ok: true } });
  });

  it("默认 15s 客户端 timeout 在未覆盖时确实存在（defaults 观察）", () => {
    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken: async () => "",
      dedupePolicy: { enabled: true },
    });

    // README：客户端默认 timeout 15_000，未单独配置时参与 max 计算
    expect(http.defaults.timeout).toBe(15_000);
  });
});
