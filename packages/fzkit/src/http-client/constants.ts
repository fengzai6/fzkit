/**
 * 包内默认常量。
 *
 * @internal
 */
/** Default error messages */
export const DEFAULT_MESSAGES = {
  refreshTokenExpired: 'Refresh token is invalid or expired',
  loginExpired: 'Login session has expired',
  refreshDisabled: 'Refresh token flow is not enabled',
} as const;

/** Default auth header settings */
export const DEFAULT_AUTH_HEADER = {
  name: 'Authorization',
  prefix: 'Bearer',
} as const;

export const SESSION_RECOVERY_RESULT = {
  retry: 'retry',
  reject: 'reject',
  loginExpired: 'login-expired',
  authFailure: 'auth-failure',
  transientFailure: 'transient-failure',
} as const;

export const DEDUPE_AUTH_FINGERPRINT = {
  none: '__none__',
  empty: '__empty__',
} as const;

/** Default proactive refresh buffer (ms) */
export const DEFAULT_REFRESH_BUFFER_MS = 0;

/** Default refresh cooldown (ms) */
export const DEFAULT_COOLDOWN_MS = 15_000;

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
