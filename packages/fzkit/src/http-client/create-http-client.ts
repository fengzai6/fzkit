import type { AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { DEFAULT_MESSAGES, DEFAULT_REFRESH_BUFFER_MS } from './constants';
import { createDedupeAdapter } from './create-dedupe-adapter';
import { DedupeManager } from './dedupe-manager';
import { REFRESH_SKIPPED, TokenRefreshManager } from './token-refresh-manager';
import type { ErrorContext, RequestRetryState } from './types/common';
import type { HttpClientOptions, ResolvedHttpClientOptions } from './types/http-client-options';
import type { AccessTokenResult } from './types/token';
import { cloneDeep } from './utils/common';
import { cloneError, invokeOnError, normalizeError } from './utils/error';
import { defaultIsRefreshFailure, resolveRetryPolicy, shouldSkipRefresh } from './utils/refresh';
import { extractBareAccessToken, formatAccessToken, isTokenExpiringSoon, normalizeTokenResult } from './utils/token';

export const createHttpClient = <T extends AccessTokenResult = AccessTokenResult>(
  options: HttpClientOptions<T>
): AxiosInstance => {
  // 过滤显式 undefined，避免 {...defaults, ...user} 覆盖默认值
  const definedOptions = Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined)
  ) as HttpClientOptions<T>;

  const resolvedOptions: ResolvedHttpClientOptions<T> = {
    accessTokenHeaderName: 'Authorization',
    accessTokenPrefix: 'Bearer',
    refreshFailureCodes: [],
    unauthorizedStatusCode: 401,
    errorMessages: {},
    isRefreshFailure: (error: unknown) =>
      defaultIsRefreshFailure(error, {
        unauthorizedStatusCode: resolvedOptions.unauthorizedStatusCode,
        refreshFailureCodes: resolvedOptions.refreshFailureCodes,
      }),
    skipRefreshUrls: [],
    refreshBufferMs: DEFAULT_REFRESH_BUFFER_MS,
    shouldRefreshByResponse: () => false,
    ...definedOptions,
  };

  // refreshManager 与 refreshCooldownMs 在类型上互斥；若运行时同时传入（如 JS/类型断言），以 refreshManager 为准
  const refreshManager =
    options.refreshManager ?? new TokenRefreshManager(options.refreshCooldownMs);
  const refreshOwner = Symbol('http-client-refresh-owner');
  let refreshAccessTokenDepth = 0;
  const refreshEnabled = options.refreshAccessToken !== undefined;
  const resolvedRetryPolicy = resolveRetryPolicy(options.retryPolicy);

  // 请求合并（in-flight coalesce）
  // 始终准备 manager：客户端默认关闭时，仍允许请求级 { enabled: true } 临时启用
  // 请求级仅可覆盖 enabled，generateKey 只读取客户端级配置
  const clientDedupePolicy = options.dedupePolicy;
  const clientDedupeEnabled = clientDedupePolicy?.enabled === true;
  const dedupeManager = new DedupeManager(clientDedupePolicy?.generateKey);

  const instance = axios.create({
    timeout: 15 * 1000,
    ...resolvedOptions.axiosConfig,
  });

  // dedupe 放在 adapter 层：覆盖 http() / http.get / http.request 等所有入口。
  // 内部 refresh / retry 仍走 instance.request；失败后 pending 会清理，不会自死锁。
  const originalRequest = instance.request.bind(instance);
  const replayRequest = (config: InternalAxiosRequestConfig & RequestRetryState) =>
    originalRequest(config);

  instance.defaults.adapter = createDedupeAdapter({
    underlyingAdapter: instance.defaults.adapter,
    dedupeManager,
    clientDedupeEnabled,
  });

  const handleAuthFailure = async (error?: unknown) => {
    await resolvedOptions.onAuthFailure?.(error);
  };

  const rejectWithError = async (error: unknown, type: ErrorContext['type']) => {
    const normalized = normalizeError(error);
    const finalError = await invokeOnError(normalized, { type }, resolvedOptions.onError);
    return Promise.reject(finalError);
  };

  const refreshAccessToken = async (): Promise<AccessTokenResult | typeof REFRESH_SKIPPED> => {
    const requestRefreshAccessToken = resolvedOptions.refreshAccessToken;

    if (!refreshEnabled || !requestRefreshAccessToken) {
      throw new Error(DEFAULT_MESSAGES.refreshDisabled);
    }

    const rejectRefreshAuthFailure = async (): Promise<never> => {
      const authError = new Error(
        resolvedOptions.errorMessages?.refreshTokenExpired ?? DEFAULT_MESSAGES.refreshTokenExpired
      );
      await handleAuthFailure(authError);
      throw await invokeOnError(authError, { type: 'refresh' }, resolvedOptions.onError);
    };

    // TokenRefreshManager 共享 Promise：成功结果可共享，失败需为每个 waiter 分叉错误实例
    try {
      return await refreshManager.runRefresh(async () => {
        let result: AccessTokenResult;

        try {
          let refreshResult: T | Promise<T>;
          refreshAccessTokenDepth += 1;
          try {
            refreshResult = requestRefreshAccessToken();
          } finally {
            // 保留到本轮微任务结束，覆盖 refresh 回调内同步发起的同 client 请求；
            // 之后正常新来的业务请求仍可作为 waiter 复用 in-flight refresh。
            queueMicrotask(() => {
              refreshAccessTokenDepth -= 1;
            });
          }
          result = await refreshResult;
        } catch (error) {
          const normalizedError = normalizeError(error);
          const isAuthFailure = resolvedOptions.isRefreshFailure(error);

          if (isAuthFailure) {
            await rejectRefreshAuthFailure();
          }

          // 非鉴权失败（如网络错误 / 编程错误），不调用 handleAuthFailure
          throw await invokeOnError(normalizedError, { type: 'refresh' }, resolvedOptions.onError);
        }

        const { token } = normalizeTokenResult(result);

        // 空 token 视为刷新鉴权失败：不写冷却，不重试业务请求
        if (!token) {
          await rejectRefreshAuthFailure();
        }

        return result;
      }, refreshOwner);
    } catch (error) {
      throw cloneError(error);
    }
  };

  const rejectUnauthorizedAfterLatestToken = async (
    config: InternalAxiosRequestConfig & RequestRetryState,
    originalError?: unknown
  ) => {
    // 已用最新 token 仍未通过：视为该请求/服务拒绝，不 refresh、不登出
    if (originalError !== undefined) {
      return rejectWithError(normalizeError(originalError), 'request');
    }

    const unauthorizedError = new AxiosError(
      `Request failed with status code ${resolvedOptions.unauthorizedStatusCode}`,
      AxiosError.ERR_BAD_RESPONSE,
      config,
      { mock: false },
      {
        data: null,
        status: resolvedOptions.unauthorizedStatusCode,
        statusText: 'Unauthorized',
        headers: {},
        config,
        request: { mock: false },
      }
    );

    return rejectWithError(unauthorizedError, 'request');
  };

  const retryAfterRefresh = async (
    config: InternalAxiosRequestConfig & RequestRetryState,
    originalError?: unknown
  ) => {
    // 已 refresh 重放过仍失败：结束，不登出
    if (config.__authRetried) {
      return rejectUnauthorizedAfterLatestToken(config, originalError);
    }

    const usedToken = config.__accessTokenUsed ?? '';
    const latestFromStore = normalizeTokenResult(await resolvedOptions.getAccessToken()).token;

    // store 与“实际发出 token”不同：先用 store 最新值直重试一次（不 refresh）。
    // 要求 usedToken 非空，避免无指纹时误把任何 401 都当成 stale store 直重试。
    // 已做过 store 直重试后仍失败，再走 refresh。
    let token = '';
    if (
      !config.__authStoreRetried &&
      latestFromStore &&
      usedToken &&
      latestFromStore !== usedToken
    ) {
      token = latestFromStore;
      config.__authStoreRetried = true;
    } else {
      config.__authRetried = true;
      const joinedOtherClientRefresh =
        refreshManager.isRefreshing() && refreshManager.getRefreshingOwner() !== refreshOwner;
      const refreshResult = await refreshAccessToken();

      // 冷却期或共享到其他 client 的 refresh 时，使用当前 client 的 token 源，避免跨域串 token
      const tokenSource =
        refreshResult === REFRESH_SKIPPED || joinedOtherClientRefresh
          ? await resolvedOptions.getAccessToken()
          : refreshResult;
      token = normalizeTokenResult(tokenSource).token;
    }

    // 冷却跳过或刷新结果为空 token 时，不再重试原请求
    if (!token) {
      const authError = new Error(
        resolvedOptions.errorMessages?.loginExpired ?? DEFAULT_MESSAGES.loginExpired
      );
      await handleAuthFailure(authError);
      throw await invokeOnError(authError, { type: 'refresh' }, resolvedOptions.onError);
    }

    const headers = AxiosHeaders.from(config.headers ?? {});
    headers.set(
      resolvedOptions.accessTokenHeaderName,
      formatAccessToken(resolvedOptions.accessTokenPrefix, token)
    );
    config.headers = headers;
    config.__accessTokenUsed = token;
    // 工厂写入的新 token，通用重试时可安全清除后重读 store
    config.__tokenInjected = true;
    // 重试需要重新跑 headersProvider / 请求准备逻辑
    config.__headersPrepared = false;

    return replayRequest(config);
  };

  const prepareRequestHeaders = async (config: InternalAxiosRequestConfig & RequestRetryState) => {
    if (config.__headersPrepared) {
      return config;
    }

    if (refreshAccessTokenDepth > 0) {
      config.__insideRefreshAccessToken = true;
    }

    const headersProvider = resolvedOptions.headersProvider;
    const runtimeHeaders = headersProvider ? await headersProvider() : undefined;
    // 仅快照 headersProvider 返回值供 dedupe key 使用；调用方 headers / token 注入不参与
    config.__dedupeProviderHeaders = runtimeHeaders
      ? { ...runtimeHeaders }
      : headersProvider
        ? {}
        : null;

    // 先合并调用方 / headersProvider 的 headers，再做大小写无关的 token 判定
    const headers = AxiosHeaders.from(config.headers ?? {});
    // 鉴权恢复（store 直重试 / refresh 重试）已写入新 token：保留它，避免 headersProvider 覆盖
    const refreshedAuth =
      config.__authRetried || config.__authStoreRetried
        ? headers.get(resolvedOptions.accessTokenHeaderName)
        : undefined;

    if (runtimeHeaders) {
      headers.set(runtimeHeaders);
    }

    if (refreshedAuth != null) {
      headers.set(resolvedOptions.accessTokenHeaderName, refreshedAuth);
    }

    config.headers = headers;

    const currentAuthorization = headers.get(resolvedOptions.accessTokenHeaderName);

    // 仅在调用方未显式提供 header（undefined/null）时注入 token
    // 空字符串也视为显式控制，不覆盖
    const needToken = currentAuthorization == null;

    if (needToken) {
      const tokenResult = await resolvedOptions.getAccessToken();
      const { token, expiresAt } = normalizeTokenResult(tokenResult);

      if (token) {
        // 主动刷新：token 即将过期时异步触发刷新，不阻塞当前请求
        if (
          refreshEnabled &&
          expiresAt &&
          !shouldSkipRefresh(resolvedOptions.skipRefreshUrls, config)
        ) {
          const bufferMs = resolvedOptions.refreshBufferMs;

          if (bufferMs > 0 && isTokenExpiringSoon(expiresAt, bufferMs)) {
            // fire-and-forget：refreshAccessToken 内部已调用 onError/onAuthFailure
            // 这里仅吞掉 rejection，避免 unhandledrejection，且不阻塞当前请求
            void refreshAccessToken().catch(() => {});
          }
        }

        headers.set(
          resolvedOptions.accessTokenHeaderName,
          formatAccessToken(resolvedOptions.accessTokenPrefix, token)
        );
        config.__accessTokenUsed = token;
        config.__tokenInjected = true;
      }
    } else if (currentAuthorization != null && config.__accessTokenUsed == null) {
      // 显式 header / headersProvider 覆盖：记录实际发出的裸 token，供 401 stale 判断
      config.__accessTokenUsed = extractBareAccessToken(
        currentAuthorization,
        resolvedOptions.accessTokenPrefix
      );
    }

    config.__headersPrepared = true;
    return config;
  };

  instance.interceptors.request.use(
    async (config: InternalAxiosRequestConfig & RequestRetryState) => {
      return prepareRequestHeaders(config);
    },
    (error) => Promise.reject(error)
  );

  instance.interceptors.response.use(
    async (response) => {
      const config = response.config as InternalAxiosRequestConfig & RequestRetryState;

      // 与 401 分支对称：refresh 回调内同步发起的请求不再重入 refresh
      if (
        resolvedOptions.shouldRefreshByResponse(response) &&
        refreshEnabled &&
        !config.__insideRefreshAccessToken &&
        !shouldSkipRefresh(resolvedOptions.skipRefreshUrls, config)
      ) {
        return retryAfterRefresh(config);
      }

      if (resolvedOptions.onBusinessResponse) {
        try {
          const businessResult = await resolvedOptions.onBusinessResponse(response);

          if (businessResult instanceof Error) {
            return rejectWithError(businessResult, 'request');
          }

          // 仅接受完整 AxiosResponse 形态，避免 {status,data} 业务对象被误替换
          if (
            businessResult &&
            typeof businessResult === 'object' &&
            'status' in businessResult &&
            'data' in businessResult &&
            'config' in businessResult &&
            'headers' in businessResult &&
            'statusText' in businessResult
          ) {
            // 替换响应也隔离 data，避免 dedupe 多消费者共享同一引用
            return {
              ...businessResult,
              data: cloneDeep(businessResult.data),
            };
          }
        } catch (businessError) {
          // throw Error / throw 非 Error 与 return Error 对齐，统一进入 onError(request)
          return rejectWithError(businessError, 'request');
        }
      }

      return response;
    },
    async (error: AxiosError) => {
      const config = error.config as (InternalAxiosRequestConfig & RequestRetryState) | undefined;

      const normalizedError = normalizeError(error);

      if (!config) {
        return rejectWithError(normalizedError, 'request');
      }

      const status = error.response?.status;

      // 鉴权失败优先于通用重试，避免 401 被 shouldRetry 空耗重试次数
      if (status === resolvedOptions.unauthorizedStatusCode) {
        if (config.__insideRefreshAccessToken) {
          return rejectWithError(normalizedError, 'request');
        }

        if (!refreshEnabled || shouldSkipRefresh(resolvedOptions.skipRefreshUrls, config)) {
          await handleAuthFailure(normalizedError);
          return rejectWithError(normalizedError, 'request');
        }

        try {
          return await retryAfterRefresh(config, error);
        } catch (refreshError) {
          return Promise.reject(refreshError);
        }
      }

      // 通用重试逻辑（仅处理非鉴权失败）
      if (resolvedRetryPolicy) {
        const retryCount = config.__retryCount ?? 0;

        try {
          const shouldRetry = resolvedRetryPolicy.shouldRetry(error, retryCount);

          if (retryCount < resolvedRetryPolicy.maxRetries && shouldRetry) {
            const rawDelay = resolvedRetryPolicy.retryDelay(retryCount);
            // 非有限 / 负数 delay 归一为 0，避免 timer 警告或异常挂起
            const delay =
              typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay > 0
                ? rawDelay
                : 0;
            config.__retryCount = retryCount + 1;

            // 清除工厂注入的旧 token，让 prepare 重新 getAccessToken / headersProvider
            // 调用方显式 Authorization 不带 __tokenInjected，予以保留
            if (config.__tokenInjected) {
              const headers = AxiosHeaders.from(config.headers ?? {});
              headers.delete(resolvedOptions.accessTokenHeaderName);
              config.headers = headers;
              delete config.__tokenInjected;
              delete config.__accessTokenUsed;
            }
            config.__headersPrepared = false;

            await new Promise((resolve) => setTimeout(resolve, delay));
            return replayRequest(config);
          }
        } catch (policyError) {
          // shouldRetry / retryDelay 编程错误：停止重试并进入 onError(request)
          return rejectWithError(policyError, 'request');
        }
      }

      return rejectWithError(normalizedError, 'request');
    }
  );

  return instance;
};
