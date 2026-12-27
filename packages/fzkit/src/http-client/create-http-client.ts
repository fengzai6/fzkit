import axios, {
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { isCredentialError } from '../session';
import { DEFAULT_REQUEST_TIMEOUT_MS } from './constants';
import { createDedupeAdapter } from './create-dedupe-adapter';
import { DedupeManager } from './dedupe-manager';
import { resolveHttpClientOptions } from './resolve-http-client-options';
import { createSseClient } from './sse/create-sse-client';
import { createSseHeaders } from './sse/utils';
import type { ErrorContext } from './types/common';
import type { HttpClientInstance, HttpClientOptions } from './types/http-client-options';
import { cloneDeep } from './utils/common';
import { cloneError, invokeOnError, normalizeError } from './utils/error';
import { resolveRetryPolicy, shouldSkipRefreshUrl } from './utils/refresh';
import { sanitizeProviderHeaders } from './utils/token';
import { executeWithTransportCoordinator } from './utils/transport-coordinator';

export const createHttpClient = (options: HttpClientOptions = {}): HttpClientInstance => {
  const settings = resolveHttpClientOptions(options);
  const {
    credential,
    authReplayPolicy,
    accessTokenHeaderName: name,
    accessTokenPrefix: prefix,
    unauthorizedStatusCode,
    skipRefreshUrls,
    headersProvider,
  } = settings;
  const retryPolicy = resolveRetryPolicy(settings.retryPolicy);
  const dedupeManager = new DedupeManager(settings.dedupePolicy?.generateKey);
  const clientDedupeEnabled = settings.dedupePolicy?.enabled === true;
  const refreshErrors = new WeakSet<object>();

  const instance = axios.create({
    timeout: DEFAULT_REQUEST_TIMEOUT_MS,
    ...settings.axiosConfig,
  }) as unknown as HttpClientInstance;

  const baseAdapter = instance.defaults.adapter;
  const wrappedAdapters = new WeakSet<AxiosAdapter>();

  const wrapAdapter = (underlying: InternalAxiosRequestConfig['adapter']): AxiosAdapter => {
    const dedupeDispatch = createDedupeAdapter({
      underlyingAdapter: underlying,
      dedupeManager,
      clientDedupeEnabled,
      authHeaderName: name,
    });
    const coordinated: AxiosAdapter = (request) => {
      // 还原 adapter，避免底层 axios.getAdapter 解析时递归命中协调器。
      request.adapter = underlying;
      return executeWithTransportCoordinator(
        request,
        {
          baseURL: instance.defaults.baseURL,
          credential,
          authReplayPolicy,
          accessTokenHeaderName: name,
          accessTokenPrefix: prefix,
          unauthorizedStatusCode,
          skipRefreshUrls,
          shouldRefreshByResponse: settings.shouldRefreshByResponse,
          retryPolicy,
          headersProvider,
          onRefreshError(error) {
            if (error !== null && typeof error === 'object') {
              refreshErrors.add(error);
            }
          },
        },
        (nextRequest, context) => dedupeDispatch(nextRequest, context)
      );
    };
    wrappedAdapters.add(coordinated);
    return coordinated;
  };

  instance.defaults.adapter = wrapAdapter(baseAdapter);

  // 仅包装请求级自定义 adapter（勿在晚于本拦截器执行的 request 拦截器内覆写 config.adapter，否则会绕过协调层）。
  instance.interceptors.request.use((config) => {
    const custom = config.adapter;
    if (custom && (typeof custom !== 'function' || !wrappedAdapters.has(custom))) {
      config.adapter = wrapAdapter(custom);
    }
    return config;
  });

  const reject = async (error: unknown, type: ErrorContext['type']) => {
    throw await invokeOnError(normalizeError(error), { type }, settings.onError);
  };

  const providerHeaders = async () => sanitizeProviderHeaders(await headersProvider?.(), name);

  const defaultHeaders = (method: 'GET' | 'POST') => {
    const headers = new AxiosHeaders();
    const defaults = instance.defaults.headers;
    for (const source of [
      defaults.common,
      method === 'GET' ? defaults.get : defaults.post,
      defaults,
    ]) {
      for (const [key, value] of Object.entries(source ?? {})) {
        // 顶层对象是 common 和各方法的分组，数组是有效头值。
        if (
          source === defaults &&
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value)
        )
          continue;
        headers.set(key, value, true);
      }
    }
    return headers;
  };

  const defaultCredentials = instance.defaults.withCredentials === true ? 'include' : undefined;
  instance.sse = (url, sseOptions) => {
    let skipRefresh = false;
    const subscribe = createSseClient({
      credential,
      accessTokenHeaderName: name,
      accessTokenPrefix: prefix,
      defaultCredentials,
      baseURL: () => instance.defaults.baseURL,
      resolveUrl: (path, stream) => {
        const { baseURL } = instance.defaults;
        const target = axios.getUri({ url: path, baseURL, params: stream.params });
        skipRefresh = shouldSkipRefreshUrl(skipRefreshUrls, target, baseURL);
        return target;
      },
      isUnauthorized: (status) => status === unauthorizedStatusCode,
      prepareHeaders: async (stream, _url, lastEventId) => {
        const defaults = defaultHeaders(stream.method ?? 'GET');
        const headers = createSseHeaders({
          defaultHeaders: defaults.toJSON(true),
          optionHeaders: stream.headers,
          providerHeaders: await providerHeaders(),
          lastEventId,
        });
        return {
          headers,
          explicitAuthorization: headers.has(name) || defaults.get(name) === false,
          skipRefresh,
        };
      },
    });
    return subscribe(url, sseOptions);
  };

  const handleResponse = async (response: AxiosResponse) => {
    if (settings.onBusinessResponse) {
      try {
        const result = await settings.onBusinessResponse(response);
        if (result instanceof Error) return reject(result, 'request');
        if (
          result &&
          typeof result === 'object' &&
          'status' in result &&
          'data' in result &&
          'config' in result &&
          'headers' in result &&
          'statusText' in result
        ) {
          return { ...result, data: cloneDeep(result.data) };
        }
      } catch (error) {
        return reject(error, 'request');
      }
    }
    return response;
  };

  const handleError = async (error: unknown) => {
    const isRefresh =
      isCredentialError(error, ['refresh-failed', 'expired']) ||
      (error !== null && typeof error === 'object' && refreshErrors.has(error));
    if (isRefresh) {
      return reject(cloneError(error), 'refresh');
    }
    return reject(error, 'request');
  };

  instance.interceptors.response.use(handleResponse, handleError);
  return instance;
};
