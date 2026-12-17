/**
 * 包内默认常量。
 *
 * @internal
 */
/** Default auth header settings */
export const DEFAULT_AUTH_HEADER = {
  name: 'Authorization',
  prefix: 'Bearer',
} as const;

export const DEDUPE_AUTH_FINGERPRINT = {
  none: '__none__',
  empty: '__empty__',
} as const;

/** Default client request timeout (ms) */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Default unauthorized status code that triggers session recovery */
export const DEFAULT_UNAUTHORIZED_STATUS_CODE = 401;

/** Default retry delay cap (ms) */
export const DEFAULT_RETRY_DELAY_CAP = 30000;

/** Default retry base delay (ms) for exponential backoff */
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;

/** maxRetries 硬上限（不含首次请求），防止配置成请求风暴 */
export const DEFAULT_MAX_RETRIES_CAP = 10;

export const LEGACY_HTTP_CLIENT_OPTIONS = [
  'getAccessToken',
  'refreshAccessToken',
  'refreshManager',
  'refreshScopeKey',
  'refreshCooldownMs',
  'onAuthFailure',
  'refreshBufferMs',
  'refreshFailureCodes',
  'isRefreshFailure',
  'errorMessages',
] as const;
