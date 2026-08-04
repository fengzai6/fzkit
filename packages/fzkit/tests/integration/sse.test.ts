import { describe, expect, it, vi } from "vitest";
import { createSseClient } from "../../src/http-client/sse/create-sse-client";
import { createFetchSequence, createSseResponse } from "../test-utils/sse-test-utils";

describe("SSE subscription", () => {
  it("解析默认 message event，并在 close 后只调用一次 onClose", async () => {
    const fetch = createFetchSequence([createSseResponse(["data: hello\n\n"])]);
    const onMessage = vi.fn();
    const onClose = vi.fn();
    const sse = createSseClient({ fetch, baseURL: "https://api.test" });

    const subscription = sse("/events", { onMessage, onClose, reconnect: false });

    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({ event: "message", data: "hello" });
    });
    subscription.close();
    subscription.close();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("EOF 会按受控调度器重连并携带 Last-Event-ID", async () => {
    const fetch = createFetchSequence([
      createSseResponse(["id: cursor-1\ndata: first\n\n"]),
      createSseResponse(["data: second\n\n"]),
    ]);
    const scheduled: Array<() => void> = [];
    const onMessage = vi.fn();
    const sse = createSseClient({
      fetch,
      baseURL: "https://api.test",
      setTimeout: (callback) => { scheduled.push(callback); return 1 as unknown as ReturnType<typeof setTimeout>; },
      clearTimeout: vi.fn(),
    });

    const subscription = sse("/events", { onMessage });
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    scheduled.shift()!();
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ headers: expect.any(Headers) });
    expect((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).toHaveProperty("get");
    expect(((fetch.mock.calls[1]?.[1] as RequestInit).headers as Headers).get("last-event-id")).toBe("cursor-1");
    subscription.close();
  });

  it("非 SSE 响应和 reconnect: false 都终态关闭", async () => {
    const onClose = vi.fn();
    const onError = vi.fn();
    const invalidSse = createSseClient({
      fetch: createFetchSequence([new Response("not a stream", { status: 200 })]),
    });
    invalidSse("/events", { onClose, onError });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith("error"));
    expect(onError).toHaveBeenCalledTimes(1);

    const eof = createSseClient({ fetch: createFetchSequence([createSseResponse([])]) });
    eof("/events", { reconnect: false, onClose });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith("reconnect-disabled"));
  });

  it("POST 只透传受控 Fetch 字段，并在首次请求前拒绝不可重放 body", async () => {
    const fetch = createFetchSequence([createSseResponse([])]);
    const sse = createSseClient({ fetch });
    sse("/events", {
      method: "POST",
      body: "payload",
      credentials: "include",
      cache: "no-store",
      reconnect: false,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST", body: "payload", credentials: "include", cache: "no-store",
    });
    expect(() => sse("/events", { body: new ReadableStream() })).toThrow("replayable");
  });

  it("订阅级 signal 取消时不报告错误并只关闭一次", async () => {
    const controller = new AbortController();
    const onClose = vi.fn();
    const onError = vi.fn();
    const sse = createSseClient({
      fetch: () => new Promise<Response>(() => {}),
    });

    sse("/events", { signal: controller.signal, onClose, onError });
    controller.abort();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith("signal"));
    expect(onError).not.toHaveBeenCalled();
  });
});
