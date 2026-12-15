import { createParser } from 'eventsource-parser';
import type { Credential, CredentialSnapshot } from '../../session';
import { DEFAULT_AUTH_HEADER } from '../constants';
import { formatAccessToken } from '../utils/token';
import type {
  SseCloseReason,
  SseCredentials,
  SseEvent,
  SseHeadersInit,
  SseOptions,
  SseRetryReason,
  SseState,
  SseSubscription,
} from './types';
import {
  assertReplayableBody,
  createSseError,
  resolveReconnectDelay,
  resolveSseUrl,
} from './utils';

export type SseUnauthorizedDecision =
  | { type: 'retry'; token: string }
  | { type: 'close'; /** 会话层已上报过终态错误，传输层不再重复上报 401 */ reported?: boolean }
  | { type: 'transient' };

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
  /** 使用共享凭据，取代 createAuthSession；仅 GET 建连鉴权失败可恢复一次。 */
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
    lastEventId?: string,
    /** 会话恢复已决定的 token，优先于 store 回读，对齐 HTTP 重试路径 */
    recoveryToken?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  /** 每次订阅创建独立鉴权会话，内部持有该订阅的鉴权恢复状态 */
  createAuthSession?: () => SseAuthSession;
  /**
   * 自定义最终 URL 解析（集成层注入 axios 语义，含 params 序列化与 baseURL 拼接）。
   * 缺省用 baseURL 拼接（与 axios combineURLs 一致）。返回的 URL 也会写入 SseError.url。
   */
  resolveUrl?: (url: string, options: SseOptions) => string;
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

/**
 * 订阅生命周期状态机：
 * - connecting：建连中（含 401 鉴权恢复的立即重连）
 * - open：流已建立，读取中
 * - retrying：等待重连计时器
 * - closed：终态，不再有任何连接/计时器动作
 */
type LifecycleState = SseState;

/** 单次连接尝试的上下文：随连接结束销毁，避免闭包级临时变量跨连接互相污染 */
interface ConnectionAttempt {
  controller: AbortController;
  preparing: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTriggered: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  connectTimeoutTriggered: boolean;
  explicitAuthorization: boolean;
  skipRefresh: boolean;
}

export const createSseClient = (dependencies: CreateSseClientDependencies) => {
  return (url: string, options: SseOptions = {}): SseSubscription => {
    const fetchImplementation = options.fetch ?? dependencies.fetch ?? globalThis.fetch;
    const { credential } = dependencies;
    const method = options.method ?? 'GET';
    const reconnect = options.reconnect ?? !(credential && method === 'POST');
    const sequentialMessages = options.sequentialMessages === true;

    assertReplayableBody(options.body, reconnect);

    // —— 订阅级状态（跨连接持久）——
    let state: LifecycleState = 'connecting';
    let closeCalled = false;
    let lastEventId: string | undefined = options.lastEventId;
    let retries = 0;
    let lastError: unknown;
    let lastErrorStatus: number | undefined;
    let serverRetryMs: number | undefined;
    let usedToken = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeAttempt: ConnectionAttempt | undefined;
    let activeUrl: string | undefined;

    const authSession = credential ? undefined : dependencies.createAuthSession?.();
    let recovered = false;

    // 经函数读取状态：闭包（timer / abort 监听）会异步改写 state，
    // 函数调用同时避免 TS 在 connect 内错误收窄该变量
    const isClosed = () => state === 'closed';

    const clearIdleTimer = (attempt: ConnectionAttempt | undefined) => {
      if (attempt?.idleTimer) {
        (dependencies.clearTimeout ?? clearTimeout)(attempt.idleTimer);
        attempt.idleTimer = undefined;
      }
    };

    const armIdleTimer = (attempt: ConnectionAttempt) => {
      clearIdleTimer(attempt);
      if (options.idleTimeoutMs && options.idleTimeoutMs > 0) {
        attempt.idleTimer = (dependencies.setTimeout ?? setTimeout)(() => {
          attempt.idleTriggered = true;
          attempt.controller.abort();
        }, options.idleTimeoutMs);
      }
    };

    const clearConnectTimer = (attempt: ConnectionAttempt | undefined) => {
      if (attempt?.connectTimer) {
        (dependencies.clearTimeout ?? clearTimeout)(attempt.connectTimer);
        attempt.connectTimer = undefined;
      }
    };

    const armConnectTimer = (attempt: ConnectionAttempt) => {
      clearConnectTimer(attempt);
      if (options.connectTimeoutMs && options.connectTimeoutMs > 0) {
        attempt.connectTimer = (dependencies.setTimeout ?? setTimeout)(() => {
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
        (dependencies.clearTimeout ?? clearTimeout)(timer);
        timer = undefined;
      }
      clearIdleTimer(activeAttempt);
      clearConnectTimer(activeAttempt);
      // 释放订阅级 signal 监听：共享长生命周期 signal 下避免监听器累积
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
      if (state === 'closed') return;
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
        // 与 HTTP retryPolicy 对齐：非有限 / 非正数 delay 归一为 0，避免 timer 异常
        delay =
          typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
      } catch (policyError) {
        // retryDelay 编程错误：停止重试并进入终态 onError，与 HTTP 路径策略错误语义一致
        reportError(policyError);
        return close('error');
      }
      retries++;
      notifyRetry({ attempt: retries, delayMs: delay, reason });
      // onRetry 内允许调用 close() 中止本次重连：close 会改状态并清理，
      // 这里必须重新检查，避免 state 被覆盖回 retrying 导致订阅"复活"
      if (isClosed()) return;
      state = 'retrying';
      timer = (dependencies.setTimeout ?? setTimeout)(() => void connect(), delay);
    };

    const isUnauthorized = (status: number) =>
      dependencies.isUnauthorized?.(status) ?? status === 401;

    const connect = async (recoveryToken?: string, updated?: CredentialSnapshot): Promise<void> => {
      if (state === 'closed') return;
      state = 'connecting';
      const attempt: ConnectionAttempt = {
        controller: new AbortController(),
        preparing: true,
        idleTriggered: false,
        connectTimeoutTriggered: false,
        explicitAuthorization: false,
        skipRefresh: false,
      };
      activeAttempt = attempt;
      // retry: 提示只约束"当前连接"结束后的重连时机，新连接重新采集
      serverRetryMs = undefined;

      try {
        const prepared = dependencies.prepareHeaders
          ? await dependencies.prepareHeaders(options, url, lastEventId, recoveryToken)
          : {
              headers: new Headers(dependencies.defaultHeaders?.(method)),
              explicitAuthorization: false,
              skipRefresh: false,
            };
        if (prepared.terminalError !== undefined) {
          reportError(prepared.terminalError);
          return close('error');
        }
        const headers = prepared.headers;
        attempt.explicitAuthorization = prepared.explicitAuthorization;
        attempt.skipRefresh = prepared.skipRefresh;

        if (!dependencies.prepareHeaders) {
          new Headers(options.headers).forEach((value, name) => headers.set(name, value));
          headers.set('Accept', 'text/event-stream');
          if (lastEventId !== undefined) headers.set('Last-Event-ID', lastEventId);
        }

        let snapshot: CredentialSnapshot | undefined;
        const name = dependencies.accessTokenHeaderName ?? DEFAULT_AUTH_HEADER.name;
        if (credential && !attempt.explicitAuthorization && !headers.has(name)) {
          snapshot = updated ?? (await credential.getCredential());
          if (snapshot.token) {
            const prefix = dependencies.accessTokenPrefix ?? DEFAULT_AUTH_HEADER.prefix;
            headers.set(name, formatAccessToken(prefix, snapshot.token));
          }
        }
        if (isClosed()) return;
        attempt.preparing = false;

        // json 快捷选项：body 未显式提供时序列化；content-type 由调用方优先
        const jsonBody = options.body == null && options.json !== undefined;
        const requestBody = options.body ?? (jsonBody ? JSON.stringify(options.json) : undefined);
        if (jsonBody && !headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }

        // 配置级错误（非法 baseURL / resolveUrl 失败）不会因重连自愈：终态关闭
        let finalUrl: string;
        try {
          const baseURL =
            typeof dependencies.baseURL === 'function'
              ? dependencies.baseURL()
              : dependencies.baseURL;
          finalUrl = dependencies.resolveUrl
            ? dependencies.resolveUrl(url, options)
            : resolveSseUrl(url, baseURL);
        } catch (urlError) {
          reportError(urlError);
          return close('error');
        }
        activeUrl = finalUrl;

        armConnectTimer(attempt);
        const response = await fetchImplementation(finalUrl, {
          method,
          body: requestBody,
          headers,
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
        if (isClosed()) {
          discardBody(response);
          return;
        }

        const unauthorized = isUnauthorized(response.status);
        if (credential && unauthorized) {
          discardBody(response);
          if (snapshot && !attempt.skipRefresh && !recovered && method === 'GET') {
            recovered = true;
            try {
              return void connect(undefined, await credential.recover(snapshot));
            } catch (error) {
              if (!isClosed()) reportError(error, response.status);
            }
          } else {
            reportError(
              new Error(`SSE request failed with status ${response.status}`),
              response.status
            );
          }
          return close('error');
        }

        // 每次连接重新提取当前请求实际携带的 token；未携带时清空，不跨连接残留
        usedToken = dependencies.getUsedToken?.(headers) ?? '';

        if (unauthorized && authSession) {
          const decision = await authSession.onUnauthorized({
            explicitAuthorization: attempt.explicitAuthorization,
            skipRefresh: attempt.skipRefresh,
            usedToken,
          });
          discardBody(response);
          if (decision.type === 'retry') {
            return void connect(decision.token);
          }
          if (decision.type === 'transient') return schedule('transient');
          // 会话层已通过 onError 上报终态错误时不重复上报（避免同一失败双触发）
          if (!isClosed() && !decision.reported) {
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
        authSession?.onConnected();

        // 读取流之前等待 onOpen 完成：同步 throw 与异步 rejection 统一视为建连失败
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

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fatal: unknown;
        // sequentialMessages 模式下事件先入队，由读循环逐个 await 处理形成背压
        const pendingEvents: SseEvent[] = [];

        const drainSequential = async () => {
          while (pendingEvents.length > 0 && !fatal && !isClosed()) {
            const event = pendingEvents.shift()!;
            try {
              await options.onMessage?.(event);
            } catch (handlerError) {
              reportError(handlerError);
            }
            // 游标与健康度按"处理完成"确认（无论成败）：
            // 中途断流时，未完成处理的事件可凭旧游标重放
            if (event.id !== undefined) lastEventId = event.id;
            retries = 0;
            lastError = undefined;
            lastErrorStatus = undefined;
            // 处理进度视为活性，重置空闲计时
            armIdleTimer(attempt);
          }
        };

        const parser = createParser({
          onEvent(event) {
            const message: SseEvent = {
              id: event.id,
              event: event.event ?? 'message',
              data: event.data,
            };
            if (sequentialMessages) {
              pendingEvents.push(message);
              return;
            }
            if (event.id !== undefined) lastEventId = event.id;
            // 连接健康度按事件到达归零，与处理器是否成功无关
            retries = 0;
            lastError = undefined;
            lastErrorStatus = undefined;
            try {
              const result = options.onMessage?.(message);
              // 处理器错误（同步 throw / 异步 rejection）上报 onError，但不中断流
              if (result && typeof result.then === 'function') {
                void result.catch((handlerError: unknown) => {
                  if (!isClosed()) reportError(handlerError);
                });
              }
            } catch (handlerError) {
              reportError(handlerError);
            }
          },
          onRetry(retry) {
            serverRetryMs = retry;
          },
          onError(error) {
            fatal = error;
          },
        });

        armIdleTimer(attempt);
        try {
          while (state === 'open' && !fatal) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
            armIdleTimer(attempt);
            if (sequentialMessages) await drainSequential();
          }
          // flush 尾部多字节字符，避免跨 chunk 截断丢失
          const tail = decoder.decode();
          if (tail) parser.feed(tail);
          if (sequentialMessages) await drainSequential();
        } finally {
          clearIdleTimer(attempt);
          try {
            await reader.cancel();
          } catch {}
        }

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
        // 网络/流错误（含非本订阅来源的 AbortError）统一按可恢复错误重连，
        // 不再静默吞掉导致订阅无通知挂死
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
