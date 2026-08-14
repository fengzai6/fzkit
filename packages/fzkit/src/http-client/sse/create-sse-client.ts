import { createParser } from 'eventsource-parser';
import type { SseOptions, SseSubscription } from './types';
import { assertReplayableBody, createSseError, getReconnectDelay, resolveSseUrl } from './utils';

export type SseUnauthorizedDecision =
  | {
      type: 'retry';
      token: string;
      retriedWithStoreToken: boolean;
      retriedAfterRefresh: boolean;
    }
  | { type: 'close' }
  | { type: 'transient' };

export interface CreateSseClientDependencies {
  fetch?: typeof fetch;
  baseURL?: string | (() => string | undefined);
  defaultCredentials?: RequestCredentials;
  defaultHeaders?: (method: 'GET' | 'POST') => HeadersInit;
  /** 与 HTTP 客户端 unauthorizedStatusCode 对齐；默认 401 */
  isUnauthorized?: (status: number) => boolean;
  prepareHeaders?: (
    options: SseOptions,
    url: string,
    lastEventId?: string,
    /** 鉴权恢复返回的 token，优先于 store 回读，对齐 HTTP 路径 */
    forceToken?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  createUnauthorizedHandler?: () => (input: {
    url: string;
    headers: Headers;
    explicitAuthorization: boolean;
    skipRefresh: boolean;
    usedToken: string;
    retriedWithStoreToken: boolean;
    retriedAfterRefresh: boolean;
  }) => Promise<SseUnauthorizedDecision>;
  getUsedToken?: (headers: Headers) => string;
  setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface SsePreparedRequest {
  headers: Headers;
  explicitAuthorization: boolean;
  skipRefresh: boolean;
  /** 建连前终态失败（如主动 refresh 鉴权失败）；不发请求、不重连 */
  terminalError?: unknown;
}

const discardBody = (response: Response) => {
  try {
    void response.body?.cancel();
  } catch {}
};

export const createSseClient = (dependencies: CreateSseClientDependencies) => {
  return (url: string, options: SseOptions = {}): SseSubscription => {
    const fetchImplementation = options.fetch ?? dependencies.fetch ?? globalThis.fetch;
    const reconnect = options.reconnect !== false;
    const method = options.method ?? 'GET';

    assertReplayableBody(options.body, reconnect);

    let closed = false;
    let closeCalled = false;
    let activeController: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    let lastEventId: string | undefined;
    let retries = 0;
    let usedToken = '';
    let retriedWithStoreToken = false;
    let retriedAfterRefresh = false;
    let explicitAuthorization = false;
    let skipRefresh = false;
    let forceToken: string | undefined;

    const onUnauthorized = dependencies.createUnauthorizedHandler?.();

    const close = (
      reason: 'manual' | 'signal' | 'error' | 'reconnect-disabled' | 'max-retries'
    ) => {
      if (closeCalled) return;
      closeCalled = true;
      closed = true;
      activeController?.abort();
      if (timer) (dependencies.clearTimeout ?? clearTimeout)(timer);
      try {
        void options.onClose?.(reason);
      } catch {}
    };

    const abortSubscription = () => close('signal');

    const reportError = (error: unknown, status?: number) => {
      const sseError = createSseError(error instanceof Error ? error.message : String(error), {
        cause: error,
        status,
      });
      try {
        const result = options.onError?.(sseError);
        if (result && typeof result.then === 'function') void result.catch(() => {});
      } catch {}
    };

    const schedule = () => {
      if (closed) return;
      if (!reconnect) return close('reconnect-disabled');
      if (options.maxRetries !== undefined && retries >= options.maxRetries)
        return close('max-retries');
      const delay = getReconnectDelay(retries++);
      timer = (dependencies.setTimeout ?? setTimeout)(() => void connect(), delay);
    };

    const isUnauthorized = (status: number) =>
      dependencies.isUnauthorized?.(status) ?? status === 401;

    const connect = async (): Promise<void> => {
      if (closed) return;
      activeController = new AbortController();
      let preparing = true;
      const retryToken = forceToken;
      forceToken = undefined;

      try {
        const prepared = dependencies.prepareHeaders
          ? await dependencies.prepareHeaders(options, url, lastEventId, retryToken)
          : {
              headers: new Headers(dependencies.defaultHeaders?.(method)),
              explicitAuthorization: false,
              skipRefresh: false,
            };
        preparing = false;
        if (prepared.terminalError !== undefined) {
          reportError(prepared.terminalError);
          return close('error');
        }
        const headers = prepared.headers;
        explicitAuthorization = prepared.explicitAuthorization;
        skipRefresh = prepared.skipRefresh;

        if (!dependencies.prepareHeaders) {
          new Headers(options.headers).forEach((value, name) => headers.set(name, value));
          headers.set('Accept', 'text/event-stream');
          if (lastEventId !== undefined) headers.set('Last-Event-ID', lastEventId);
        }

        const baseURL =
          typeof dependencies.baseURL === 'function'
            ? dependencies.baseURL()
            : dependencies.baseURL;
        const response = await fetchImplementation(resolveSseUrl(url, baseURL), {
          method,
          body: options.body,
          headers,
          signal: activeController.signal,
          credentials: options.credentials ?? dependencies.defaultCredentials,
          cache: options.cache,
          redirect: options.redirect,
          mode: options.mode,
          referrer: options.referrer,
          referrerPolicy: options.referrerPolicy,
          integrity: options.integrity,
          keepalive: options.keepalive,
        });

        usedToken = dependencies.getUsedToken?.(headers) ?? usedToken;

        if (isUnauthorized(response.status) && onUnauthorized) {
          const decision = await onUnauthorized({
            url,
            headers,
            explicitAuthorization,
            skipRefresh,
            usedToken,
            retriedWithStoreToken,
            retriedAfterRefresh,
          });
          discardBody(response);
          if (decision.type === 'retry') {
            retriedWithStoreToken = decision.retriedWithStoreToken;
            retriedAfterRefresh = decision.retriedAfterRefresh;
            forceToken = decision.token;
            return void connect();
          }
          if (decision.type === 'transient') return schedule();
          if (!closed) {
            reportError(
              new Error(`SSE request failed with status ${response.status}`),
              response.status
            );
          }
          return close('error');
        }

        if (!response.ok) {
          reportError(
            new Error(`SSE request failed with status ${response.status}`),
            response.status
          );
          discardBody(response);
          return response.status === 429 || response.status >= 500 ? schedule() : close('error');
        }

        if (
          !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ||
          !response.body
        ) {
          reportError(new Error('Expected text/event-stream response'));
          discardBody(response);
          return close('error');
        }

        // 成功建流后复位鉴权 flag，允许长连接后续 401 再次恢复
        retriedWithStoreToken = false;
        retriedAfterRefresh = false;

        try {
          const result = options.onOpen?.(response);
          if (result && typeof result.then === 'function') void result.catch(() => {});
        } catch (error) {
          reportError(error);
          discardBody(response);
          return close('error');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fatal: unknown;
        const parser = createParser({
          onEvent(event) {
            if (event.id !== undefined) lastEventId = event.id;
            try {
              const result = options.onMessage?.({
                id: event.id,
                event: event.event ?? 'message',
                data: event.data,
              });
              if (result && typeof result.then === 'function') void result.catch(() => {});
              retries = 0;
            } catch (error) {
              fatal = error;
            }
          },
          onError(error) {
            fatal = error;
          },
        });

        try {
          while (!closed && !fatal) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
          }
          // flush 尾部多字节字符，避免跨 chunk 截断丢失
          const tail = decoder.decode();
          if (tail) parser.feed(tail);
        } finally {
          try {
            await reader.cancel();
          } catch {}
        }

        if (fatal) {
          reportError(fatal);
          return close('error');
        }

        if (!closed) schedule();
      } catch (error) {
        const isAbort =
          (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
        if (!closed && !isAbort) {
          reportError(error);
          // 准备阶段失败（token/headers）不按传输错误重连
          if (preparing) close('error');
          else schedule();
        }
      }
    };

    if (options.signal?.aborted) close('signal');
    else {
      options.signal?.addEventListener('abort', abortSubscription, { once: true });
      void connect();
    }

    return { close: () => close('manual') };
  };
};
