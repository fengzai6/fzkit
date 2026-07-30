import {
  DEFAULT_AUTH_HEADER,
  DEFAULT_REFRESH_BUFFER_MS,
  DEFAULT_UNAUTHORIZED_STATUS_CODE,
} from './constants';
import type { HttpClientOptions, ResolvedHttpClientOptions } from './types/http-client-options';
import type { AccessTokenResult } from './types/token';
import { omitUndefinedOptions } from './utils/common';
import { defaultIsRefreshFailure } from './utils/refresh';

/**
 * 解析客户端配置，避免显式 undefined 覆盖默认值。
 *
 * @internal
 */
export const resolveHttpClientOptions = <T extends AccessTokenResult>(
  options: HttpClientOptions<T>
): ResolvedHttpClientOptions<T> => {
  const definedOptions = omitUndefinedOptions(
    options as HttpClientOptions<T> & Record<string, unknown>
  ) as HttpClientOptions<T>;
  const { isRefreshFailure, ...otherOptions } = definedOptions;
  const resolvedOptions = {
    accessTokenHeaderName: DEFAULT_AUTH_HEADER.name,
    accessTokenPrefix: DEFAULT_AUTH_HEADER.prefix,
    refreshFailureCodes: [],
    unauthorizedStatusCode: DEFAULT_UNAUTHORIZED_STATUS_CODE,
    errorMessages: {},
    skipRefreshUrls: [],
    refreshBufferMs: DEFAULT_REFRESH_BUFFER_MS,
    shouldRefreshByResponse: () => false,
    ...otherOptions,
  } as Omit<ResolvedHttpClientOptions<T>, 'isRefreshFailure'>;

  return {
    ...resolvedOptions,
    isRefreshFailure:
      isRefreshFailure ??
      ((error: unknown) =>
        defaultIsRefreshFailure(error, {
          unauthorizedStatusCode: resolvedOptions.unauthorizedStatusCode,
          refreshFailureCodes: resolvedOptions.refreshFailureCodes,
        })),
  };
};
