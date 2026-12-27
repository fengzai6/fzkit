import { DEFAULT_AUTH_HEADER, DEFAULT_UNAUTHORIZED_STATUS_CODE } from './constants';
import type { HttpClientOptions } from './types/http-client-options';

export const resolveHttpClientOptions = (options: HttpClientOptions) => ({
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
});
