import axios, { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { CredentialSnapshot } from '../session';
import { readCredential } from '../session/credential-read';
import { DEFAULT_REQUEST_TIMEOUT_MS } from './constants';
import { createDedupeAdapter } from './create-dedupe-adapter';
import { DedupeManager } from './dedupe-manager';
import { resolveHttpClientOptions } from './resolve-http-client-options';
import { createSseClient } from './sse/create-sse-client';
import { createSseHeaders } from './sse/utils';
import type { ErrorContext, InternalAxiosRequestState } from './types/common';
import type { HttpClientInstance, HttpClientOptions } from './types/http-client-options';
import { canReplay } from './utils/can-replay';
import { cloneDeep, createCanceledError, isCanceled } from './utils/common';
import { cloneError, invokeOnError, normalizeError } from './utils/error';
import { resolveRetryPolicy, shouldSkipRefresh, shouldSkipRefreshUrl } from './utils/refresh';
import { formatAccessToken, resolveAuthFingerprint, sanitizeProviderHeaders } from './utils/token';

class RefreshFailure {
  constructor(readonly cause: unknown) {}
}

function throwRefreshFailure(error: unknown): never {
  throw new RefreshFailure(error);
}

function isShallowCopy(original: InternalAxiosRequestConfig, copy: InternalAxiosRequestConfig) {
  const keys = Object.keys(original);
  return (
    keys.length === Object.keys(copy).length &&
    keys.every(
      (key) =>
        Object.hasOwn(copy, key) && Object.is(Reflect.get(original, key), Reflect.get(copy, key))
    )
  );
}

export const createHttpClient = (options: HttpClientOptions = {}): HttpClientInstance => {
  const settings = resolveHttpClientOptions(options);
  const {
    credential,
    accessTokenHeaderName: name,
    accessTokenPrefix: prefix,
    unauthorizedStatusCode,
    skipRefreshUrls,
    headersProvider,
  } = settings;
  const retry = resolveRetryPolicy(settings.retryPolicy);
  const instance = axios.create({
    timeout: DEFAULT_REQUEST_TIMEOUT_MS,
    ...settings.axiosConfig,
  }) as unknown as HttpClientInstance;
  const replay = instance.request.bind(instance);
  const REQUEST_ID = Symbol();
  type Request = InternalAxiosRequestConfig & InternalAxiosRequestState & { [REQUEST_ID]?: object };
  const prepared = new WeakMap<object, { config: Request; snapshot?: CredentialSnapshot }>();

  const takePrepared = (config: Request) => {
    const id = config[REQUEST_ID];
    if (!id) return;
    const request = prepared.get(id);
    prepared.delete(id);
    if (!request || request.config === config) return request;
    if (isShallowCopy(request.config, config)) {
      return { config: request.config, snapshot: undefined };
    }
  };

  instance.defaults.adapter = createDedupeAdapter({
    underlyingAdapter: instance.defaults.adapter,
    dedupeManager: new DedupeManager(settings.dedupePolicy?.generateKey),
    clientDedupeEnabled: settings.dedupePolicy?.enabled === true,
  });

  const reject = async (error: unknown, type: ErrorContext['type']) => {
    throw await invokeOnError(normalizeError(error), { type }, settings.onError);
  };

  const providerHeaders = async () => sanitizeProviderHeaders(await headersProvider?.(), name);

  const defaultHeaders = (method: 'GET' | 'POST') => {
    const headers = new Headers();
    const defaults = instance.defaults.headers;
    for (const source of [defaults.common, method === 'GET' ? defaults.get : defaults.post]) {
      for (const [key, value] of Object.entries(source ?? {})) {
        if (value != null) headers.set(key, String(value));
      }
    }
    return headers;
  };

  instance.sse = createSseClient({
    credential,
    accessTokenHeaderName: name,
    accessTokenPrefix: prefix,
    defaultCredentials: instance.defaults.withCredentials === true ? 'include' : undefined,
    resolveUrl: (url, stream) =>
      axios.getUri({ url, baseURL: instance.defaults.baseURL, params: stream.params }),
    isUnauthorized: (status) => status === unauthorizedStatusCode,
    prepareHeaders: async (stream, url, lastEventId) => {
      const headers = createSseHeaders({
        defaultHeaders: defaultHeaders(stream.method ?? 'GET'),
        optionHeaders: stream.headers,
        providerHeaders: await providerHeaders(),
        lastEventId,
      });
      return {
        headers,
        explicitAuthorization: headers.has(name),
        skipRefresh: shouldSkipRefreshUrl(skipRefreshUrls, url),
      };
    },
  });

  instance.interceptors.request.use(async (config: Request) => {
    const headers = AxiosHeaders.from(config.headers);
    const provided = await providerHeaders();
    config.__dedupeProviderHeaders = provided ? { ...provided } : headersProvider ? {} : null;
    if (provided) headers.set(provided);
    const updated = config.__credentialReplay;
    delete config.__credentialReplay;
    let snapshot: CredentialSnapshot | undefined;
    if (credential && !config.auth && headers.get(name) == null) {
      snapshot = updated ?? (await readCredential(credential, throwRefreshFailure));
      if (snapshot.token) {
        headers.set(name, formatAccessToken(prefix, snapshot.token));
        config.__tokenInjected = true;
      }
    }
    config.headers = headers;
    const fingerprint = resolveAuthFingerprint(headers.get(name), prefix);
    config.__dedupeAuthFingerprint = credential
      ? `${snapshot?.version ?? 'explicit'}:${fingerprint}`
      : fingerprint;
    config[REQUEST_ID] = {};
    prepared.set(config[REQUEST_ID], { config, snapshot });
    return config;
  });

  const replayRequest = (config: Request) => {
    if (config.__tokenInjected) {
      config.headers = AxiosHeaders.from(config.headers);
      config.headers.delete(name);
      delete config.__tokenInjected;
    }
    return replay(config);
  };

  const canRecover = (config: Request) =>
    !config.__authRetried && canReplay(config) && !shouldSkipRefresh(skipRefreshUrls, config);

  const recover = async (config: Request, snapshot: CredentialSnapshot) => {
    if (isCanceled(config)) return reject(createCanceledError(config), 'request');
    try {
      config.__credentialReplay = await credential!.recover(snapshot);
    } catch (error) {
      return reject(cloneError(error), 'refresh');
    }
    if (isCanceled(config)) return reject(createCanceledError(config), 'request');
    config.__authRetried = true;
    return replayRequest(config);
  };

  instance.interceptors.response.use(
    async (response) => {
      const request = takePrepared(response.config);
      if (
        request?.snapshot &&
        canRecover(request.config) &&
        (response.status === unauthorizedStatusCode || settings.shouldRefreshByResponse(response))
      ) {
        return recover(request.config, request.snapshot);
      }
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
    },
    async (error: unknown) => {
      if (error instanceof RefreshFailure) return reject(cloneError(error.cause), 'refresh');
      if (!axios.isAxiosError(error) || !error.config) {
        return reject(error, 'request');
      }
      const request = takePrepared(error.config);
      if (!request) return reject(error, 'request');
      const { config, snapshot } = request;
      if (error.response?.status === unauthorizedStatusCode) {
        return snapshot && canRecover(config)
          ? recover(config, snapshot)
          : reject(error, 'request');
      }
      if (retry) {
        const count = config.__retryCount ?? 0;
        try {
          if (retry.shouldRetry(error, count) && count < retry.maxRetries) {
            const delay = retry.retryDelay(count);
            config.__retryCount = count + 1;
            await new Promise((resolve) =>
              setTimeout(resolve, Number.isFinite(delay) && delay > 0 ? delay : 0)
            );
            return replayRequest(config);
          }
        } catch (policyError) {
          return reject(policyError, 'request');
        }
      }
      return reject(error, 'request');
    }
  );
  return instance;
};
