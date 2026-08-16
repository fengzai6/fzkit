import { SseError } from './types';
import type { SseBodyInit, SseHeadersInit, SseRetryReason } from './types';

/** axios isAbsoluteURL 同款判定：`<scheme>://` 或 `//`（协议相对）视为绝对地址 */
const isAbsoluteUrl = (url: string): boolean => /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url);

/**
 * 与 axios buildFullPath / combineURLs 完全一致的拼接语义，
 * 保证 `http.sse('/x')` 与 `http.get('/x')` 命中同一端点。
 */
export const resolveSseUrl = (url: string, baseURL?: string): string => {
  if (!baseURL || isAbsoluteUrl(url)) {
    return url;
  }
  return baseURL.replace(/\/?\/$/, '') + '/' + url.replace(/^\/+/, '');
};

export const createSseHeaders = (input: {
  defaultHeaders?: SseHeadersInit;
  optionHeaders?: SseHeadersInit;
  providerHeaders?: SseHeadersInit;
  authorization?: { name: string; value: string };
  lastEventId?: string;
}): Headers => {
  const headers = new Headers(input.defaultHeaders);
  // 先清掉 defaultHeaders 里可能残留的 Last-Event-ID，避免旧游标被错误带出；
  // set + delete 两步是为了在 Headers 大小写归一后确保该键被移除
  headers.set('Last-Event-ID', '');
  headers.delete('Last-Event-ID');
  new Headers(input.optionHeaders).forEach((value, name) => {
    if (name.toLowerCase() !== 'last-event-id') {
      headers.set(name, value);
    }
  });
  new Headers(input.providerHeaders).forEach((value, name) => headers.set(name, value));
  if (input.authorization) {
    headers.set(input.authorization.name, input.authorization.value);
  }
  // SSE 必须强制 Accept，避免被 Axios 默认 application/json 挡住
  headers.set('Accept', 'text/event-stream');
  if (input.lastEventId !== undefined) {
    headers.set('Last-Event-ID', input.lastEventId);
  }
  return headers;
};

export const isReplayableBody = (body: SseBodyInit | null | undefined): boolean => {
  return !(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream);
};

export const assertReplayableBody = (
  body: SseBodyInit | null | undefined,
  reconnect: boolean
): void => {
  if (reconnect && !isReplayableBody(body)) {
    throw new SseError('SSE reconnect requires a replayable request body');
  }
};

export const getReconnectDelay = (retryCount: number): number => {
  return Math.min(1000 * 2 ** retryCount, 30000);
};

/** 服务端 retry: 提示的上限，避免荒谬值导致永久失联 */
export const MAX_SERVER_RETRY_MS = 300_000;

/**
 * 按重连原因计算延迟：
 * - eof / idle：服务端 retry: 提示生效（缺失时退回指数退避），符合 SSE 规范语义；
 * - error / transient：仅用指数退避。服务器提示不抬升失败重连的下限，
 *   避免一次网络瞬断被巨大 hint 放大成分钟级失联。
 */
export const resolveReconnectDelay = (
  reason: SseRetryReason,
  retryCount: number,
  serverRetryMs?: number
): number => {
  const backoff = getReconnectDelay(retryCount);
  if (reason === 'eof' || reason === 'idle') {
    return Math.min(serverRetryMs ?? backoff, MAX_SERVER_RETRY_MS);
  }
  return backoff;
};

export const createSseError = (
  message: string,
  options: { cause?: unknown; status?: number; url?: string } = {}
): SseError => new SseError(message, options);
