/**
 * `fzkit` 零 axios 依赖核心门面：聚合导出 `fzkit/session` 与 `fzkit/sse`。
 * 需要 Axios 集成时请按需引入 `fzkit/axios` 或 `fzkit/http-client`。
 */
export { createCredential, createSession, CredentialError, isCredentialError } from './session';
export type {
  Credential,
  CredentialErrorCode,
  CredentialOptions,
  CredentialSnapshot,
  CredentialStore,
  CredentialToken,
} from './session';
export { createSseClient, SseError } from './sse';
export type {
  CreateSseClientDependencies,
  SseCloseReason,
  SseEvent,
  SseOptions,
  SsePreparedRequest,
  SseRetryInfo,
  SseRetryReason,
  SseState,
  SseSubscription,
} from './sse';
