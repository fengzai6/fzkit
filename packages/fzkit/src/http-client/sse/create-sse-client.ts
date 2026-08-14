import { createParser } from 'eventsource-parser';
import type { SseOptions, SseRetryReason, SseSubscription } from './types';
import { assertReplayableBody, createSseError, getReconnectDelay, resolveSseUrl } from './utils';

export type SseUnauthorizedDecision =
  { type: 'retry'; token: string } | { type: 'close' } | { type: 'transient' };

export interface SseAuthSession {
  /** 401 时决策下一步：retry(token) / close / transient。鉴权恢复状态由会话层持有。 */
  onUnauthorized(input: {
    explicitAuthorization: boolean;
    skipRefresh: boolean;
    usedToken: string;
  }): Promise<SseUnauthorizedDecision>;
  /** 成功建流后回调，供会话层复位鉴权恢复状态（onOpen 之前调用）。 */
  onConnected(): void;
}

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
    /** 会话恢复已决定的 token，优先于 store 回读，对齐 HTTP 重试路径 */
    recoveryToken?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  /** 每次订阅创建独立鉴权会话，内部持有该订阅的鉴权恢复状态 */
  createAuthSession?: () => SseAuthSession;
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

/** 服务端 retry: 提示的上限，避免荒谬值导致永久失联 */
const MAX_SERVER_RETRY_MS = 300_000;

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
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTriggered = false;

    let lastEventId: string | undefined = options.lastEventId;
    let retries = 0;
    let lastError: unknown;
    let serverRetryMs: number | undefined;
    let usedToken = '';
    let explicitAuthorization = false;
    let skipRefresh = false;
    let recoveryToken: string | undefined;

    const authSession = dependencies.createAuthSession?.();

    const clearIdleTimer = () => {
      if (idleTimer) {
        (dependencies.clearTimeout ?? clearTimeout)(idleTimer);
        idleTimer = undefined;
      }
    };

    const armIdleTimer = () => {
      clearIdleTimer();
      if (options.idleTimeoutMs && options.idleTimeoutMs > 0) {
        idleTimer = (dependencies.setTimeout ?? setTimeout)(() => {
          idleTriggered = true;
          activeController?.abort();
        }, options.idleTimeoutMs);
      }
    };

    const close = (
      reason: 'manual' | 'signal' | 'error' | 'reconnect-disabled' | 'max-retries'
    ) => {
      if (closeCalled) return;
      closeCalled = true;
      closed = true;
      activeController?.abort();
      if (timer) (dependencies.clearTimeout ?? clearTimeout)(timer);
      clearIdleTimer();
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

    const notifyRetry = (info: { attempt: number; delayMs: number; reason: SseRetryReason }) => {
      try {
        const result = options.onRetry?.(info);
        if (result && typeof result.then === 'function') void result.catch(() => {});
      } catch {}
    };

    const schedule = (reason: SseRetryReason, error?: unknown) => {
      if (closed) return;
      if (error !== undefined) lastError = error;
      if (!reconnect) {
        if (error !== undefined) reportError(error);
        return close('reconnect-disabled');
      }
      if (options.maxRetries !== undefined && retries >= options.maxRetries) {
        if (lastError !== undefined) reportError(lastError);
        return close('max-retries');
      }
      const backoff = getReconnectDelay(retries);
      const delay = Math.min(Math.max(backoff, serverRetryMs ?? 0), MAX_SERVER_RETRY_MS);
      retries++;
      notifyRetry({ attempt: retries, delayMs: delay, reason });
      timer = (dependencies.setTimeout ?? setTimeout)(() => void connect(), delay);
    };

    const isUnauthorized = (status: number) =>
      dependencies.isUnauthorized?.(status) ?? status === 401;

    const connect = async (): Promise<void> => {
      if (closed) return;
      activeController = new AbortController();
      let preparing = true;
      idleTriggered = false;
      const pendingRecoveryToken = recoveryToken;
      recoveryToken = undefined;

      try {
        const prepared = dependencies.prepareHeaders
          ? await dependencies.prepareHeaders(options, url, lastEventId, pendingRecoveryToken)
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

        if (isUnauthorized(response.status) && authSession) {
          const decision = await authSession.onUnauthorized({
            explicitAuthorization,
            skipRefresh,
            usedToken,
          });
          discardBody(response);
          if (decision.type === 'retry') {
            recoveryToken = decision.token;
            return void connect();
          }
          if (decision.type === 'transient') return schedule('transient');
          if (!closed) {
            reportError(
              new Error(`SSE request failed with status ${response.status}`),
              response.status
            );
          }
          return close('error');
        }

        if (!response.ok) {
          discardBody(response);
          if (response.status === 429 || response.status >= 500) {
            return schedule(
              'error',
              new Error(`SSE request failed with status ${response.status}`)
            );
          }
          reportError(
            new Error(`SSE request failed with status ${response.status}`),
            response.status
          );
          return close('error');
        }

        if (
          !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ||
          !response.body
        ) {
          reportError(new Error('Expected text/event-stream response'));
          discardBody(response);
          return close('error');
        }

        // 成功建流后复位会话层鉴权恢复状态，允许长连接后续 401 再次恢复
        authSession?.onConnected();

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
              lastError = undefined;
            } catch (error) {
              fatal = error;
            }
          },
          onRetry(retry) {
            serverRetryMs = retry;
          },
          onError(error) {
            fatal = error;
          },
        });

        armIdleTimer();
        try {
          while (!closed && !fatal) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
            armIdleTimer();
          }
          // flush 尾部多字节字符，避免跨 chunk 截断丢失
          const tail = decoder.decode();
          if (tail) parser.feed(tail);
        } finally {
          clearIdleTimer();
          try {
            await reader.cancel();
          } catch {}
        }

        if (fatal) {
          reportError(fatal);
          return close('error');
        }

        if (!closed) schedule('eof');
      } catch (error) {
        const isAbort =
          (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
        if (closed) return;
        if (idleTriggered) {
          idleTriggered = false;
          return schedule('idle', new Error('SSE idle timeout exceeded'));
        }
        if (isAbort) return;
        if (preparing) {
          reportError(error);
          return close('error');
        }
        schedule('error', error);
      }
    };

    if (options.signal?.aborted) close('signal');
    else {
      options.signal?.addEventListener('abort', abortSubscription, { once: true });
      void connect();
    }

    return {
      close: () => close('manual'),
      get lastEventId() {
        return lastEventId;
      },
    };
  };
};
