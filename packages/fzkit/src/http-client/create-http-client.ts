import axios, {
  Axios,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import type { CredentialSnapshot } from '../session';
import { assertCredentialActive, readCredential } from '../session/credential-read';
import { DEFAULT_REQUEST_TIMEOUT_MS } from './constants';
import { createDedupeAdapter } from './create-dedupe-adapter';
import { DedupeManager } from './dedupe-manager';
import { resolveHttpClientOptions } from './resolve-http-client-options';
import { createSseClient } from './sse/create-sse-client';
import { createSseHeaders } from './sse/utils';
import type { ErrorContext, InternalAxiosRequestState } from './types/common';
import type { HttpClientInstance, HttpClientOptions } from './types/http-client-options';
import { allowsAuthReplay, canReplay, captureReplayGuard } from './utils/can-replay';
import { hasUrlIdentity } from './utils/axios-url-identity';
import { cloneDeep, createCanceledError, isCanceled } from './utils/common';
import { cloneError, invokeOnError, normalizeError } from './utils/error';
import { resolveRetryPolicy, shouldSkipRefresh, shouldSkipRefreshUrl } from './utils/refresh';
import { resolveAdapter } from './utils/resolve-adapter';
import { createReplaySender } from './utils/replay-query';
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
    authReplayPolicy,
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
  const authReplay = new Axios();
  const REQUEST_ID = Symbol();
  type Request = InternalAxiosRequestConfig & InternalAxiosRequestState & { [REQUEST_ID]?: object };
  type Recovery = { snapshot: CredentialSnapshot; unchanged: () => boolean; resend: AxiosAdapter };
  type Prepared = { config: Request; recovery?: Recovery };
  const prepared = new WeakMap<object, Prepared>();

  const takePrepared = (config: Request) => {
    const id = config[REQUEST_ID];
    if (!id) return;
    const request = prepared.get(id);
    prepared.delete(id);
    if (!request) return;
    if (request.config === config) {
      return { config, recovery: request.recovery?.unchanged() ? request.recovery : undefined };
    }
    if (isShallowCopy(request.config, config)) {
      return { config: request.config, recovery: undefined };
    }
  };

  instance.defaults.adapter = createDedupeAdapter({
    underlyingAdapter: instance.defaults.adapter,
    dedupeManager: new DedupeManager(settings.dedupePolicy?.generateKey),
    clientDedupeEnabled: settings.dedupePolicy?.enabled === true,
    captureGuard: credential ? (config) => captureReplayGuard(config, name) : undefined,
    onInvalidReplay: (config: Request) => {
      const id = config[REQUEST_ID];
      const entry = id && prepared.get(id);
      if (entry) entry.recovery = undefined;
    },
  });

  const reject = async (error: unknown, type: ErrorContext['type']) => {
    throw await invokeOnError(normalizeError(error), { type }, settings.onError);
  };

  const providerHeaders = async () => sanitizeProviderHeaders(await headersProvider?.(), name);

  const defaultHeaders = (method: 'GET' | 'POST') => {
    const headers = new Headers();
    const defaults = instance.defaults.headers;
    const methodKeys = new Set([
      'common',
      'delete',
      'get',
      'head',
      'post',
      'put',
      'patch',
      'options',
    ]);
    const headersAtRoot = Object.fromEntries(
      Object.entries(defaults).filter(([key]) => !methodKeys.has(key.toLowerCase()))
    );
    for (const source of [
      defaults.common,
      method === 'GET' ? defaults.get : defaults.post,
      headersAtRoot,
    ]) {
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
        skipRefresh:
          shouldSkipRefreshUrl(skipRefreshUrls, url) ||
          shouldSkipRefreshUrl(
            skipRefreshUrls,
            axios.getUri({
              url,
              baseURL: instance.defaults.baseURL,
              params: null,
            })
          ),
      };
    },
  });

  const prepareRequest = async (config: Request) => {
    const headers = AxiosHeaders.from(config.headers);
    const provided = await providerHeaders();
    config.__dedupeProviderHeaders = provided ? { ...provided } : headersProvider ? {} : null;
    if (provided) headers.set(provided);
    const updated = config.__credentialReplay;
    delete config.__credentialReplay;
    let snapshot: CredentialSnapshot | undefined;
    if (credential && !config.auth && headers.get(name) == null && !hasUrlIdentity(config)) {
      if (updated) assertCredentialActive(credential);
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
    const entry: Prepared = { config };
    prepared.set(config[REQUEST_ID], entry);
    if (snapshot && credential && !config.__authRetried) {
      const used = snapshot;
      const identity = headers.get(name);
      const original = config.adapter ?? axios.defaults.adapter;
      config.adapter = (request) => {
        request.adapter = original;
        const adapter = resolveAdapter(original, request);
        if (
          request.auth ||
          request.headers.get(name) !== identity ||
          hasUrlIdentity(request) ||
          !canReplay(request, authReplayPolicy)
        ) {
          return adapter(request);
        }
        const unchanged = captureReplayGuard(request, name);
        const send = createReplaySender(adapter, request);
        entry.recovery = {
          snapshot: used,
          unchanged,
          resend(next) {
            next.adapter = original;
            assertCredentialActive(credential);
            if (!unchanged()) throw createCanceledError(next);
            return send(next);
          },
        };
        return send(request);
      };
    }
    return config;
  };

  const replayRequest = (config: Request, resend?: AxiosAdapter) => {
    if (resend) config = { ...config, headers: new AxiosHeaders(config.headers), adapter: resend };
    if (config.__tokenInjected) {
      config.headers = AxiosHeaders.from(config.headers);
      config.headers.delete(name);
      delete config.__tokenInjected;
    }
    if (config.__authRetried && authReplayPolicy) {
      return authReplay.request({ ...config, transformRequest: [] });
    }
    return replay(config);
  };

  const canRecover = (config: Request) =>
    !config.__authRetried && !shouldSkipRefresh(skipRefreshUrls, config);

  const recover = async (config: Request, recovery: Recovery) => {
    if (isCanceled(config)) return reject(createCanceledError(config), 'request');
    try {
      config.__credentialReplay = await credential!.recover(recovery.snapshot);
    } catch (error) {
      return reject(cloneError(error), 'refresh');
    }
    if (isCanceled(config) || !recovery.unchanged())
      return reject(createCanceledError(config), 'request');
    config.__authRetried = true;
    return replayRequest(
      config,
      authReplayPolicy || config.paramsSerializer ? recovery.resend : undefined
    );
  };

  const tryRecover = (config: Request, recovery: Recovery, response: AxiosResponse) => {
    try {
      if (allowsAuthReplay(config, response, authReplayPolicy)) return recover(config, recovery);
    } catch (error) {
      return reject(error, 'request');
    }
  };

  const handleResponse = async (response: AxiosResponse) => {
    const request = takePrepared(response.config);
    if (request?.recovery && canRecover(request.config)) {
      let shouldRefresh: boolean;
      try {
        shouldRefresh =
          response.status === unauthorizedStatusCode || settings.shouldRefreshByResponse(response);
      } catch (error) {
        return reject(error, 'request');
      }
      if (shouldRefresh) {
        const recovery = tryRecover(request.config, request.recovery, response);
        if (recovery) return recovery;
      }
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
  };

  const handleError = async (error: unknown) => {
    if (error instanceof RefreshFailure) return reject(cloneError(error.cause), 'refresh');
    if (!axios.isAxiosError(error) || !error.config) {
      return reject(error, 'request');
    }
    const request = takePrepared(error.config);
    if (!request) return reject(error, 'request');
    const { config, recovery } = request;
    if (error.response?.status === unauthorizedStatusCode) {
      if (recovery && canRecover(config)) {
        const result = tryRecover(config, recovery, error.response);
        if (result) return result;
      }
      return reject(error, 'request');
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
  };

  instance.interceptors.request.use(prepareRequest);
  instance.interceptors.response.use(handleResponse, handleError);
  authReplay.interceptors.request.use(prepareRequest);
  authReplay.interceptors.response.use(handleResponse, handleError);
  return instance;
};
