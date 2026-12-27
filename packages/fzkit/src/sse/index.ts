/**
 * `fzkit/sse` —— 零 axios 依赖的独立 SSE 传输层。
 *
 * 不需要 HTTP 客户端（token 注入 / refresh / dedupe）时可直接使用：
 * 可通过 `createSseClient({ credential })` 共享凭据，
 * 或直接用 `http.sse()` 获得集成好的行为。
 */
export { createSseClient } from '../http-client/sse/create-sse-client';
export type {
  CreateSseClientDependencies,
  SsePreparedRequest,
} from '../http-client/sse/create-sse-client';
export { SseError } from '../http-client/sse/types';
export type {
  SseBodyInit,
  SseCloseReason,
  SseCredentials,
  SseEvent,
  SseFetch,
  SseHeadersInit,
  SseOptions,
  SseReferrerPolicy,
  SseRequestCache,
  SseRequestMode,
  SseRequestRedirect,
  SseRetryInfo,
  SseRetryReason,
  SseState,
  SseSubscription,
} from '../http-client/sse/types';
