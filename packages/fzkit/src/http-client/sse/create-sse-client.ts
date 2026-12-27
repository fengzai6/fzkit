import type { Credential, CredentialSnapshot } from '../../session';
import { prepareSseAttempt, type SsePreparedRequest } from './prepare-request';
import { consumeSseStream, discardBody } from './stream-consumer';
import type {
  SseCloseReason,
  SseCredentials,
  SseHeadersInit,
  SseOptions,
  SseRetryReason,
  SseState,
  SseSubscription,
} from './types';
import { assertReplayableBody, createSseError, resolveReconnectDelay } from './utils';

export type { SsePreparedRequest };

export interface CreateSseClientDependencies {
  credential?: Credential;
  accessTokenHeaderName?: string;
  accessTokenPrefix?: string;
  fetch?: typeof fetch;
  baseURL?: string | (() => string | undefined);
  defaultCredentials?: SseCredentials;
  defaultHeaders?: (method: 'GET' | 'POST') => SseHeadersInit;
  /** 与 HTTP 客户端 unauthorizedStatusCode 对齐；默认 401 */
  isUnauthorized?: (status: number) => boolean;
  prepareHeaders?: (
    options: SseOptions,
    url: string,
    lastEventId?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  /**
   * 自定义最终 URL 解析（集成层注入 axios 语义，含 params 序列化与 baseURL 拼接）。
   * 缺省用 baseURL 拼接（与 axios combineURLs 一致）。返回的 URL 也会写入 SseError.url。
   */
  resolveUrl?: (url: string, options: SseOptions) => string;
  setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * 订阅生命周期状态机：
 * - connecting：建连中（含 401 鉴权恢复的立即重连）
 * - open：流已建立，读取中
 * - retrying：等待重连计时器
 * - closed：终态，不再有任何连接/计时器动作
 */
interface ConnectionAttempt {
  controller: AbortController;
  preparing: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTriggered: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  connectTimeoutTriggered: boolean;
}

export const createSseClient = (dependencies: CreateSseClientDependencies) => {
  return (url: string, options: SseOptions = {}): SseSubscription => {
    const fetchImplementation = options.fetch ?? dependencies.fetch ?? globalThis.fetch;
    const { credential } = dependencies;
    const method = options.method ?? 'GET';
    const reconnect = options.reconnect ?? !(credential && method === 'POST');
    const sequentialMessages = options.sequentialMessages === true;
    const setTimer = dependencies.setTimeout ?? setTimeout;
    const clearTimer = dependencies.clearTimeout ?? clearTimeout;

    assertReplayableBody(options.body, reconnect);

    let state: SseState = 'connecting';
    let closeCalled = false;
    let lastEventId: string | undefined = options.lastEventId;
    let retries = 0;
    let lastError: unknown;
    let lastErrorStatus: number | undefined;
    let serverRetryMs: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeAttempt: ConnectionAttempt | undefined;
    let activeUrl: string | undefined;
    let activeBaseUrl: string | undefined;
    let recovered = false;

    const isClosed = () => state === 'closed';

    const clearIdleTimer = (attempt: ConnectionAttempt | undefined) => {
      if (attempt?.idleTimer) {
        clearTimer(attempt.idleTimer);
        attempt.idleTimer = undefined;
      }
    };

    const armIdleTimer = (attempt: ConnectionAttempt) => {
      clearIdleTimer(attempt);
      if (options.idleTimeoutMs && options.idleTimeoutMs > 0) {
        attempt.idleTimer = setTimer(() => {
          attempt.idleTriggered = true;
          attempt.controller.abort();
        }, options.idleTimeoutMs);
      }
    };

    const clearConnectTimer = (attempt: ConnectionAttempt | undefined) => {
      if (attempt?.connectTimer) {
        clearTimer(attempt.connectTimer);
        attempt.connectTimer = undefined;
      }
    };

    const armConnectTimer = (attempt: ConnectionAttempt) => {
      clearConnectTimer(attempt);
      if (options.connectTimeoutMs && options.connectTimeoutMs > 0) {
        attempt.connectTimer = setTimer(() => {
          attempt.connectTimeoutTriggered = true;
          attempt.controller.abort();
        }, options.connectTimeoutMs);
      }
    };

    const abortSubscription = () => close('signal');

    const close = (reason: SseCloseReason) => {
      if (closeCalled) return;
      closeCalled = true;
      state = 'closed';
      activeAttempt?.controller.abort();
      if (timer) {
        clearTimer(timer);
        timer = undefined;
      }
      clearIdleTimer(activeAttempt);
      clearConnectTimer(activeAttempt);
      options.signal?.removeEventListener('abort', abortSubscription);
      try {
        void options.onClose?.(reason);
      } catch {}
    };

    const reportError = (error: unknown, status?: number) => {
      const sseError = createSseError(error instanceof Error ? error.message : String(error), {
        cause: error,
        status,
        url: activeUrl,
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

    const schedule = (reason: SseRetryReason, error?: unknown, status?: number) => {
      if (isClosed()) return;
      if (error !== undefined) {
        lastError = error;
        lastErrorStatus = status;
      }
      if (!reconnect) {
        if (error !== undefined) reportError(error);
        return close('reconnect-disabled');
      }
      if (options.maxRetries !== undefined && retries >= options.maxRetries) {
        if (lastError !== undefined) reportError(lastError, lastErrorStatus);
        return close('max-retries');
      }
      let delay: number;
      try {
        const rawDelay = options.retryDelay
          ? options.retryDelay({ attempt: retries + 1, reason, serverRetryMs })
          : resolveReconnectDelay(reason, retries, serverRetryMs);
        delay =
          typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
      } catch (policyError) {
        reportError(policyError);
        return close('error');
      }
      retries++;
      notifyRetry({ attempt: retries, delayMs: delay, reason });
      if (isClosed()) return;
      state = 'retrying';
      timer = setTimer(() => void connect(), delay);
    };

    const isUnauthorized = (status: number) =>
      dependencies.isUnauthorized?.(status) ?? status === 401;

    const connect = async (updated?: CredentialSnapshot): Promise<void> => {
      if (isClosed()) return;
      state = 'connecting';
      const attempt: ConnectionAttempt = {
        controller: new AbortController(),
        preparing: true,
        idleTriggered: false,
        connectTimeoutTriggered: false,
      };
      activeAttempt = attempt;
      serverRetryMs = undefined;

      try {
        if (!updated || activeUrl === undefined) {
          activeUrl = undefined;
          activeBaseUrl = undefined;
        }
        const prepared = await prepareSseAttempt({
          url,
          method,
          options,
          lastEventId,
          cachedUrl: activeUrl,
          cachedBaseURL: activeBaseUrl,
          updatedSnapshot: updated,
          credential,
          accessTokenHeaderName: dependencies.accessTokenHeaderName,
          accessTokenPrefix: dependencies.accessTokenPrefix,
          baseURL: dependencies.baseURL,
          defaultHeaders: dependencies.defaultHeaders,
          resolveUrl: dependencies.resolveUrl,
          prepareHeaders: dependencies.prepareHeaders,
          onResolvedUrl(resolved) {
            activeUrl = resolved;
          },
          isStale: () => isClosed() || activeAttempt !== attempt,
        });
        if (!prepared) return;
        activeUrl = prepared.activeUrl;
        activeBaseUrl = prepared.baseURL;
        attempt.preparing = false;

        armConnectTimer(attempt);
        const response = await fetchImplementation(prepared.requestUrl, {
          method,
          body: prepared.body,
          headers: prepared.headers,
          signal: attempt.controller.signal,
          credentials: options.credentials ?? dependencies.defaultCredentials,
          cache: options.cache,
          redirect: options.redirect,
          mode: options.mode,
          referrer: options.referrer,
          referrerPolicy: options.referrerPolicy,
          integrity: options.integrity,
          keepalive: options.keepalive,
        });
        clearConnectTimer(attempt);
        if (isClosed() || activeAttempt !== attempt) {
          discardBody(response);
          return;
        }

        if (isUnauthorized(response.status)) {
          discardBody(response);
          if (
            credential &&
            prepared.snapshot &&
            !prepared.skipRefresh &&
            !recovered &&
            method === 'GET'
          ) {
            recovered = true;
            try {
              return void connect(await credential.recover(prepared.snapshot));
            } catch (error) {
              if (!isClosed()) reportError(error);
            }
          } else {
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
              new Error(`SSE request failed with status ${response.status}`),
              response.status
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

        // 建流成功进入 open：复位会话层鉴权恢复状态，允许长连接后续 401 再次恢复
        state = 'open';
        recovered = false;

        try {
          await options.onOpen?.(response);
        } catch (error) {
          if (!isClosed()) reportError(error);
          discardBody(response);
          return close('error');
        }

        if (isClosed()) {
          discardBody(response);
          return;
        }

        const fatal = await consumeSseStream({
          body: response.body,
          sequentialMessages,
          onMessage: options.onMessage,
          isOpen: () => state === 'open',
          isCurrent: () => activeAttempt === attempt,
          onLastEventId(id) {
            lastEventId = id;
          },
          onHealthy() {
            retries = 0;
            lastError = undefined;
            lastErrorStatus = undefined;
          },
          onServerRetry(retry) {
            serverRetryMs = retry;
          },
          onActivity: () => armIdleTimer(attempt),
          onError(error) {
            if (!isClosed()) reportError(error);
          },
          onCleanupTimer: () => clearIdleTimer(attempt),
        });

        if (fatal) {
          reportError(fatal);
          return close('error');
        }

        if (!isClosed()) schedule('eof');
      } catch (error) {
        clearConnectTimer(attempt);
        if (isClosed()) return;
        if (attempt.idleTriggered) {
          attempt.idleTriggered = false;
          return schedule('idle', new Error('SSE idle timeout exceeded'));
        }
        if (attempt.connectTimeoutTriggered) {
          attempt.connectTimeoutTriggered = false;
          return schedule('error', new Error('SSE connect timeout exceeded'));
        }
        if (attempt.preparing) {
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
      get state() {
        return state;
      },
    };
  };
};
