import { createParser } from "eventsource-parser";
import type { SseOptions, SseSubscription } from "./types";
import { assertReplayableBody, createSseError, getReconnectDelay, resolveSseUrl } from "./utils";

export interface CreateSseClientDependencies {
  fetch?: typeof fetch;
  baseURL?: string;
  defaultCredentials?: RequestCredentials;
  defaultHeaders?: () => HeadersInit;
  prepareHeaders?: (options: SseOptions, lastEventId?: string) => Promise<Headers> | Headers;
  onUnauthorized?: () => Promise<"retry" | "close" | "transient">;
  setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export const createSseClient = (dependencies: CreateSseClientDependencies) => {
  return (url: string, options: SseOptions = {}): SseSubscription => {
    const fetchImplementation = options.fetch ?? dependencies.fetch ?? globalThis.fetch;
    const reconnect = options.reconnect !== false;
    const method = options.method ?? "GET";
    assertReplayableBody(options.body, reconnect);
    let closed = false;
    let closeCalled = false;
    let activeController: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastEventId: string | undefined;
    let retries = 0;
    const close = (reason: "manual" | "signal" | "error" | "reconnect-disabled" | "max-retries") => {
      if (closeCalled) return;
      closeCalled = true;
      closed = true;
      activeController?.abort();
      if (timer) (dependencies.clearTimeout ?? clearTimeout)(timer);
      try { void options.onClose?.(reason); } catch {}
    };
    const abortSubscription = () => close("signal");
    const reportError = (error: unknown, status?: number) => {
      const sseError = createSseError(error instanceof Error ? error.message : String(error), { cause: error, status });
      try { const result = options.onError?.(sseError); if (result && typeof result.then === "function") void result.catch(() => {}); } catch {}
    };
    const schedule = () => {
      if (closed) return;
      if (!reconnect) return close("reconnect-disabled");
      if (options.maxRetries !== undefined && retries >= options.maxRetries) return close("max-retries");
      const delay = getReconnectDelay(retries++);
      timer = (dependencies.setTimeout ?? setTimeout)(() => void connect(), delay);
    };
    const connect = async (): Promise<void> => {
      if (closed) return;
      activeController = new AbortController();
      try {
        const headers = dependencies.prepareHeaders
          ? await dependencies.prepareHeaders(options, lastEventId)
          : new Headers(dependencies.defaultHeaders?.());
        if (!dependencies.prepareHeaders) {
          new Headers(options.headers).forEach((value, name) => headers.set(name, value));
          if (!headers.has("Accept")) headers.set("Accept", "text/event-stream");
          if (lastEventId !== undefined) headers.set("Last-Event-ID", lastEventId);
        }
        const response = await fetchImplementation(resolveSseUrl(url, dependencies.baseURL), {
          method, body: options.body, headers, signal: activeController.signal,
          credentials: options.credentials ?? dependencies.defaultCredentials,
          cache: options.cache, redirect: options.redirect, mode: options.mode, referrer: options.referrer,
          referrerPolicy: options.referrerPolicy, integrity: options.integrity, keepalive: options.keepalive,
        });
        if (response.status === 401 && dependencies.onUnauthorized) {
          const decision = await dependencies.onUnauthorized();
          if (decision === "retry") return void connect();
          if (decision === "transient") return schedule();
          return close("error");
        }
        if (!response.ok) { reportError(new Error(`SSE request failed with status ${response.status}`), response.status); return response.status === 429 || response.status >= 500 ? schedule() : close("error"); }
        if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) { reportError(new Error("Expected text/event-stream response")); return close("error"); }
        try { const result = options.onOpen?.(response); if (result && typeof result.then === "function") void result.catch(() => {}); } catch (error) { reportError(error); return close("error"); }
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let fatal: unknown;
        const parser = createParser({ onEvent(event) { if (event.id !== undefined) lastEventId = event.id; try { const result = options.onMessage?.({ id: event.id, event: event.event ?? "message", data: event.data }); if (result && typeof result.then === "function") void result.catch(() => {}); retries = 0; } catch (error) { fatal = error; } }, onError(error) { fatal = error; } });
        while (!closed && !fatal) { const { done, value } = await reader.read(); if (done) break; parser.feed(decoder.decode(value, { stream: true })); }
        if (fatal) { reportError(fatal); return close("error"); }
        if (!closed) schedule();
      } catch (error) { if (!closed && !(error instanceof DOMException && error.name === "AbortError")) { reportError(error); schedule(); } }
      finally {}
    };
    if (options.signal?.aborted) close("signal");
    else {
      options.signal?.addEventListener("abort", abortSubscription, { once: true });
      void connect();
    }
    return { close: () => close("manual") };
  };
};
