import { describe, expect, it, vi } from "vitest";
import axios, { AxiosError, CanceledError } from "axios";
import {
  defaultShouldRetry,
  defaultRetryDelay,
  resolveRetryPolicy,
} from "../../src/http-client/utils/refresh";

const makeAxiosError = (
  options: { status?: number; response?: boolean } = {},
): AxiosError => {
  const error = new AxiosError("test error");
  if (options.response !== false) {
    error.response = {
      status: options.status ?? 500,
      data: {},
      headers: {},
      statusText: "Error",
      config: {} as any,
    };
  }
  return error;
};

describe("defaultShouldRetry", () => {
  it("非 AxiosError（普通 Error）不重试", () => {
    expect(defaultShouldRetry(new Error("something"))).toBe(false);
  });

  it("AxiosError 无 response（网络错误）重试", () => {
    const error = makeAxiosError({ response: false });
    expect(defaultShouldRetry(error)).toBe(true);
  });

  it("用户取消（CanceledError）不重试", () => {
    const canceled = new CanceledError("canceled");
    expect(axios.isCancel(canceled)).toBe(true);
    expect(axios.isAxiosError(canceled)).toBe(true);
    expect(canceled.response).toBeUndefined();
    expect(defaultShouldRetry(canceled)).toBe(false);
  });

  it("ERR_CANCELED 也不重试", () => {
    const canceled = new AxiosError("aborted", AxiosError.ERR_CANCELED);
    expect(defaultShouldRetry(canceled)).toBe(false);
  });

  it("AxiosError 5xx 状态码重试", () => {
    expect(defaultShouldRetry(makeAxiosError({ status: 500 }))).toBe(true);
    expect(defaultShouldRetry(makeAxiosError({ status: 502 }))).toBe(true);
    expect(defaultShouldRetry(makeAxiosError({ status: 503 }))).toBe(true);
  });

  it("AxiosError 4xx 状态码不重试", () => {
    expect(defaultShouldRetry(makeAxiosError({ status: 400 }))).toBe(false);
    expect(defaultShouldRetry(makeAxiosError({ status: 401 }))).toBe(false);
    expect(defaultShouldRetry(makeAxiosError({ status: 404 }))).toBe(false);
  });

  it("AxiosError 3xx 状态码不重试", () => {
    expect(defaultShouldRetry(makeAxiosError({ status: 301 }))).toBe(false);
  });
});

describe("defaultRetryDelay", () => {
  it("retryCount 0 → 1000ms", () => {
    expect(defaultRetryDelay(0)).toBe(1000);
  });

  it("retryCount 1 → 2000ms", () => {
    expect(defaultRetryDelay(1)).toBe(2000);
  });

  it("retryCount 2 → 4000ms（指数退避）", () => {
    expect(defaultRetryDelay(2)).toBe(4000);
  });

  it("retryCount 足够大时上限为 30000ms", () => {
    expect(defaultRetryDelay(10)).toBe(30000);
    expect(defaultRetryDelay(100)).toBe(30000);
  });
});

describe("resolveRetryPolicy", () => {
  it("未传入 retryPolicy → 返回 null", () => {
    expect(resolveRetryPolicy(undefined)).toBeNull();
  });

  it("maxRetries 未设置（默认 0）→ 返回 null", () => {
    expect(resolveRetryPolicy({})).toBeNull();
  });

  it("maxRetries 为 0 → 返回 null", () => {
    expect(resolveRetryPolicy({ maxRetries: 0 })).toBeNull();
  });

  it("maxRetries 为负数 → 返回 null", () => {
    expect(resolveRetryPolicy({ maxRetries: -1 })).toBeNull();
  });

  it("maxRetries > 0 → 返回完整策略对象", () => {
    const result = resolveRetryPolicy({ maxRetries: 2 });
    expect(result).toEqual({
      maxRetries: 2,
      shouldRetry: expect.any(Function),
      retryDelay: expect.any(Function),
    });
  });

  it("maxRetries 超过硬上限时 clamp 到上限", () => {
    const result = resolveRetryPolicy({ maxRetries: 10_000 });
    expect(result?.maxRetries).toBe(10);
  });

  it("maxRetries 为 NaN/Infinity 时按 0 处理（禁用重试）", () => {
    expect(resolveRetryPolicy({ maxRetries: Number.NaN })).toBeNull();
    expect(resolveRetryPolicy({ maxRetries: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it("maxRetries 为小于 1 的正小数时按 0 处理（禁用重试）", () => {
    expect(resolveRetryPolicy({ maxRetries: 0.5 })).toBeNull();
  });

  it("自定义 shouldRetry 和 retryDelay 会保留", () => {
    const customShouldRetry = () => true;
    const customRetryDelay = () => 500;

    const result = resolveRetryPolicy({
      maxRetries: 1,
      shouldRetry: customShouldRetry,
      retryDelay: customRetryDelay,
    });

    expect(result?.shouldRetry).toBe(customShouldRetry);
    expect(result?.retryDelay).toBe(customRetryDelay);
  });
});
