import {
  DEFAULT_AUTH_HEADER,
  DEFAULT_UNAUTHORIZED_STATUS_CODE,
  LEGACY_HTTP_CLIENT_OPTIONS,
} from './constants';
import type { HttpClientOptions } from './types/http-client-options';

export const resolveHttpClientOptions = (options: HttpClientOptions) => {
  const legacy = LEGACY_HTTP_CLIENT_OPTIONS.find((key) => options[key] !== undefined);
  if (legacy) throw new TypeError(`Removed legacy option ${legacy}; use credential instead`);

  return {
    axiosConfig: options.axiosConfig,
    credential: options.credential,
    authReplayPolicy: options.authReplayPolicy,
    accessTokenHeaderName: options.accessTokenHeaderName ?? DEFAULT_AUTH_HEADER.name,
    accessTokenPrefix: options.accessTokenPrefix ?? DEFAULT_AUTH_HEADER.prefix,
    retryPolicy: options.retryPolicy,
    dedupePolicy: options.dedupePolicy,
    headersProvider: options.headersProvider,
    unauthorizedStatusCode: options.unauthorizedStatusCode ?? DEFAULT_UNAUTHORIZED_STATUS_CODE,
    skipRefreshUrls: options.skipRefreshUrls ?? [],
    shouldRefreshByResponse: options.shouldRefreshByResponse ?? (() => false),
    onBusinessResponse: options.onBusinessResponse,
    onError: options.onError,
  };
};
