import { DEFAULT_AUTH_HEADER, DEFAULT_UNAUTHORIZED_STATUS_CODE } from './constants';
import type { HttpClientOptions } from './types/http-client-options';
import { omitUndefinedOptions } from './utils/common';

const removedOptions = [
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
];

export const resolveHttpClientOptions = (options: HttpClientOptions) => {
  const legacy = removedOptions.find((key) => Reflect.get(options, key) !== undefined);
  if (legacy) throw new TypeError(`Removed legacy option ${legacy}; use credential instead`);

  return {
    accessTokenHeaderName: DEFAULT_AUTH_HEADER.name,
    accessTokenPrefix: DEFAULT_AUTH_HEADER.prefix,
    unauthorizedStatusCode: DEFAULT_UNAUTHORIZED_STATUS_CODE,
    skipRefreshUrls: [],
    shouldRefreshByResponse: () => false,
    ...omitUndefinedOptions(options),
  };
};
