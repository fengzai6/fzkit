import { describe, expect, it } from "vitest";
import {
  assertReplayableBody,
  createSseHeaders,
  getReconnectDelay,
  resolveSseUrl,
} from "../../src/http-client/sse/utils";

describe("SSE utils", () => {
  it("相对 URL 使用 baseURL 解析，绝对 URL 保持原样", () => {
    expect(resolveSseUrl("/events", "https://api.test/v1/")).toBe("https://api.test/events");
    expect(resolveSseUrl("https://stream.test/events", "https://api.test/v1/")).toBe(
      "https://stream.test/events"
    );
  });

  it("调用方 Last-Event-ID 不得覆盖内部事件游标", () => {
    const headers = createSseHeaders({
      defaultHeaders: { "x-default": "1" },
      optionHeaders: { "Last-Event-ID": "caller" },
      lastEventId: "received",
    });

    expect(headers.get("x-default")).toBe("1");
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(headers.get("last-event-id")).toBe("received");
  });

  it("开启重连时拒绝 ReadableStream body", () => {
    expect(() => assertReplayableBody(new ReadableStream(), true)).toThrow("replayable");
    expect(() => assertReplayableBody(new ReadableStream(), false)).not.toThrow();
  });

  it("重连使用上限为 30 秒的指数退避", () => {
    expect(getReconnectDelay(0)).toBe(1000);
    expect(getReconnectDelay(2)).toBe(4000);
    expect(getReconnectDelay(10)).toBe(30000);
  });
});
