import axios from "axios";
import { describe, expect, it, vi } from "vitest";
import { createHttpClient } from "../../src";
import type { AccessTokenResult } from "../../src/http-client/types/token";
import {
  getHeader,
  queueCustomHandler,
  queueResponse,
} from "../test-utils/http-test-server";

describe("Token 主动刷新", () => {
  it("无效 expiresAt 不触发主动刷新", async () => {
    // 边界矩阵（0/空串/null/undefined/非法字符串）由 token 单元测试覆盖；
    // 这里只验证集成层不会因无效 expiresAt 触发 proactive refresh。
    const getAccessToken = vi.fn(async () => ({
      token: "valid-token",
      expiresAt: 0,
    }));
    const refreshAccessToken = vi.fn(async () => "new-token" as AccessTokenResult);

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60000,
    });

    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe("Bearer valid-token");
      return { status: 200, data: { ok: true } };
    });

    await http.get("/test");
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it("expiresAt 即将过期时异步触发主动刷新，不阻塞当前请求", async () => {
    const futureTime = Date.now() + 30_000;
    const getAccessToken = vi.fn(async () => ({
      token: "valid-token",
      expiresAt: futureTime,
    }));
    const refreshAccessToken = vi.fn(async () => ({
      token: "new-token",
      expiresAt: Date.now() + 3_600_000,
    }));

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60_000,
    });

    queueCustomHandler(async (config) => {
      expect(getHeader(config.headers, 'Authorization')).toBe("Bearer valid-token");
      return { status: 200, data: { ok: true } };
    });

    const response = await http.get("/test");
    expect(response.data).toEqual({ ok: true });

    // 主动刷新是异步旁路，给事件循环一点时间
    await vi.waitFor(() => {
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });
  });

  it("未过期时不触发主动刷新", async () => {
    const futureTime = Date.now() + 3_600_000;
    const getAccessToken = vi.fn(async () => ({
      token: "valid-token",
      expiresAt: futureTime,
    }));
    const refreshAccessToken = vi.fn(async () => "new-token" as AccessTokenResult);

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60_000,
    });

    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));
    await http.get("/test");
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it("主动刷新网络失败时仍触发 onError，且不阻塞当前请求", async () => {
    const futureTime = Date.now() + 30_000;
    const getAccessToken = vi.fn(async () => ({
      token: "valid-token",
      expiresAt: futureTime,
    }));
    const refreshAccessToken = vi.fn(async () => {
      throw new axios.AxiosError("network down");
    });
    const onError = vi.fn();

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60_000,
      onError,
    });

    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));
    const response = await http.get("/test");
    expect(response.data).toEqual({ ok: true });

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
    });
  });

  it("主动刷新鉴权失败时触发 onError 与 onAuthFailure，且不阻塞当前请求", async () => {
    const futureTime = Date.now() + 30_000;
    const getAccessToken = vi.fn(async () => ({
      token: "valid-token",
      expiresAt: futureTime,
    }));
    const refreshAccessToken = vi.fn(async () => {
      const error = new axios.AxiosError("unauthorized");
      error.response = {
        status: 401,
        data: { code: 401 },
        statusText: "Unauthorized",
        headers: {},
        config: {} as any,
      };
      throw error;
    });
    const onError = vi.fn();
    const onAuthFailure = vi.fn();

    const http = createHttpClient({
      axiosConfig: { baseURL: "/api" },
      getAccessToken,
      refreshAccessToken,
      refreshBufferMs: 60_000,
      onError,
      onAuthFailure,
    });

    queueCustomHandler(async () => ({ status: 200, data: { ok: true } }));
    const response = await http.get("/test");
    expect(response.data).toEqual({ ok: true });

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
      expect(onAuthFailure).toHaveBeenCalled();
    });
  });
});
