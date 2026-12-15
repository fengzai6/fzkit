import type { InternalAxiosRequestConfig } from 'axios';
import type { CredentialSnapshot } from '../session';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { DEFAULT_MESSAGES, DEFAULT_REQUEST_TIMEOUT_MS, SESSION_RECOVERY_RESULT } from './constants';
import { createDedupeAdapter } from './create-dedupe-adapter';
import { createSessionRecovery } from './create-session-recovery';
import { createSseClient } from './sse/create-sse-client';
import type { SseHeadersInit } from './sse/types';
import { createSseHeaders } from './sse/utils';
import { DedupeManager } from './dedupe-manager';
import { resolveHttpClientOptions } from './resolve-http-client-options';
import { TokenRefreshManager } from './token-refresh-manager';
import type { ErrorContext, InternalAxiosRequestState } from './types/common';
import { LEGACY_TOKEN_OPTIONS } from './types/http-client-options';
import type { HttpClientInstance, HttpClientOptions } from './types/http-client-options';
import type { AccessTokenResult } from './types/token';
import { cloneDeep } from './utils/common';
import { invokeOnError, normalizeError } from './utils/error';
import {
  resolveRetryPolicy,
  shouldBypassSessionRecovery,
  shouldSkipRefresh,
  shouldSkipRefreshUrl,
} from './utils/refresh';
import {
  extractBareAccessToken,
  formatAccessToken,
  resolveAuthFingerprint,
  resolveExplicitAuthIntent,
  sanitizeProviderHeaders,
} from './utils/token';
import { buildRecoveryTerminalError, resolveSessionAuthorization } from './utils/session-auth';

export const createHttpClient = <T extends AccessTokenResult = AccessTokenResult>(
  options: HttpClientOptions<T>
): HttpClientInstance => {
  const resolvedOptions = resolveHttpClientOptions(options);
  const { credential } = options;
  if (credential && LEGACY_TOKEN_OPTIONS.some((key) => options[key] !== undefined)) {
    throw new Error('credential cannot be combined with legacy token management');
  }
  const getAccessToken = options.getAccessToken ?? (() => null);
  // Axios 合并配置时会复制普通对象，恢复必须拿到发出请求时的原始快照。
  const snapshots = new WeakMap<InternalAxiosRequestConfig, CredentialSnapshot>();

  // 外部 manager 必须显式绑定唯一鉴权域，运行时也校验 JS / 类型断言绕过。
  if (options.refreshManager) {
    if (
      typeof options.refreshScopeKey !== 'string' &&
      typeof options.refreshScopeKey !== 'symbol'
    ) {
      throw new Error('refreshScopeKey is required when refreshManager is provided');
    }
    options.refreshManager.bindScope(options.refreshScopeKey);
  }

  const refreshManager =
    options.refreshManager ?? new TokenRefreshManager(options.refreshCooldownMs);
  const refreshOwner = Symbol('http-client-refresh-owner');
  const resolvedRetryPolicy = resolveRetryPolicy(options.retryPolicy);

  // 请求合并（in-flight coalesce）
  // 始终准备 manager：客户端默认关闭时，仍允许请求级 { enabled: true } 临时启用
  // 请求级仅可覆盖 enabled，generateKey 只读取客户端级配置
  const clientDedupePolicy = options.dedupePolicy;
  const clientDedupeEnabled = clientDedupePolicy?.enabled === true;
  const dedupeManager = new DedupeManager(clientDedupePolicy?.generateKey);

  // HttpClientInstance 是类型交叉（含 sse 必选成员），axios.create 的返回类型
  // 无法直接转换，经 unknown 收窄到工厂返回类型
  const instance = axios.create({
    timeout: DEFAULT_REQUEST_TIMEOUT_MS,
    ...resolvedOptions.axiosConfig,
  }) as unknown as HttpClientInstance;

  // dedupe 放在 adapter 层：覆盖 http() / http.get / http.request 等所有入口。
  // 内部 refresh / retry 仍走 instance.request；失败后 pending 会清理，不会自死锁。
  const originalRequest = instance.request.bind(instance);
  const replayRequest = (config: InternalAxiosRequestConfig & InternalAxiosRequestState) =>
    originalRequest(config);

  instance.defaults.adapter = createDedupeAdapter({
    underlyingAdapter: instance.defaults.adapter,
    dedupeManager,
    clientDedupeEnabled,
  });

  const handleAuthFailure = async (error?: unknown) => {
    try {
      await resolvedOptions.onAuthFailure?.(error);
    } catch (callbackError) {
      // 保留原始鉴权错误，避免 logout 副作用错误完全覆盖诊断信息
      const sideEffectError = normalizeError(callbackError);
      if (error !== undefined && (sideEffectError as Error & { cause?: unknown }).cause == null) {
        (sideEffectError as Error & { cause?: unknown }).cause = error;
      }
      throw sideEffectError;
    }
  };

  /**
   * 鉴权失败副作用（onAuthFailure → onError），返回最终错误。
   * HTTP 请求路径用 throw 传播；SSE 传输路径吞掉，避免掉进 schedule() 重连风暴。
   */
  const applyAuthFailure = async (authError: Error, type: ErrorContext['type']): Promise<Error> => {
    await handleAuthFailure(authError);
    return invokeOnError(authError, { type }, resolvedOptions.onError);
  };

  const rejectWithError = async (error: unknown, type: ErrorContext['type']) => {
    const normalized = normalizeError(error);
    const finalError = await invokeOnError(normalized, { type }, resolvedOptions.onError);
    return Promise.reject(finalError);
  };

  const rejectRefreshAuthFailure = async (): Promise<never> => {
    const authError = new Error(
      resolvedOptions.errorMessages?.refreshTokenExpired ?? DEFAULT_MESSAGES.refreshTokenExpired
    );
    throw await applyAuthFailure(authError, 'refresh');
  };

  const sessionRecovery = createSessionRecovery({
    getAccessToken,
    refreshAccessToken: resolvedOptions.refreshAccessToken,
    refreshManager,
    refreshOwner,
    isRefreshFailure: resolvedOptions.isRefreshFailure,
    rejectRefreshAuthFailure,
    rejectRefreshError: async (error) => {
      throw await invokeOnError(error, { type: 'refresh' }, resolvedOptions.onError);
    },
  });

  const getDefaultSseHeaders = (method: 'GET' | 'POST'): SseHeadersInit => {
    const headers = new Headers();
    // axios 用 undefined/null 表示"未设置"（defaults.headers.common 默认就带
    // Content-Type: undefined）。Headers 构造会把 undefined 强转成字符串
    // "undefined"，导致发出垃圾头并阻止 json 默认 content-type 生效，
    // 因此必须在进入 Headers 之前过滤掉空值。
    const copyDefined = (source: unknown) => {
      for (const [name, value] of Object.entries((source ?? {}) as Record<string, unknown>)) {
        if (value !== undefined && value !== null) headers.set(name, String(value));
      }
    };
    copyDefined(instance.defaults.headers.common);
    copyDefined(method === 'GET' ? instance.defaults.headers.get : instance.defaults.headers.post);
    return headers;
  };

  instance.sse = createSseClient({
    credential,
    accessTokenHeaderName: resolvedOptions.accessTokenHeaderName,
    accessTokenPrefix: resolvedOptions.accessTokenPrefix,
    baseURL: () => instance.defaults.baseURL,
    defaultCredentials: instance.defaults.withCredentials === true ? 'include' : undefined,
    defaultHeaders: (method) => getDefaultSseHeaders(method),
    // 与 axios 完全一致的 URL 语义（combineURLs + params 序列化），
    // 保证 http.sse('/x', { params }) 与 http.get('/x', { params }) 命中同一端点
    resolveUrl: (requestUrl, sseOptions) =>
      axios.getUri({
        url: requestUrl,
        baseURL: instance.defaults.baseURL,
        params: sseOptions.params,
      }),
    isUnauthorized: (status) => status === resolvedOptions.unauthorizedStatusCode,
    prepareHeaders: async (sseOptions, requestUrl, lastEventId, recoveryToken) => {
      const method = sseOptions.method ?? 'GET';
      const accessTokenHeaderName = resolvedOptions.accessTokenHeaderName;
      const requestAuthorization = new Headers(sseOptions.headers).get(accessTokenHeaderName);
      const explicitIntent = resolveExplicitAuthIntent(
        requestAuthorization,
        resolvedOptions.accessTokenPrefix
      );
      const providerHeaders = sanitizeProviderHeaders(
        resolvedOptions.headersProvider ? await resolvedOptions.headersProvider() : undefined,
        accessTokenHeaderName
      );

      let authorization: { name: string; value: string } | undefined;
      let terminalError: unknown;
      if (recoveryToken) {
        // 会话恢复 token 优先，对齐 HTTP 直接写回 recovery.token
        authorization = {
          name: accessTokenHeaderName,
          value: formatAccessToken(resolvedOptions.accessTokenPrefix, recoveryToken),
        };
      } else if (!credential && !explicitIntent.isExplicit) {
        // 与 HTTP 路径共享 token 获取 + 主动刷新装配；SSE 建连需阻塞式刷新保证新 token
        const resolved = await resolveSessionAuthorization(
          {
            getAccessToken,
            refreshEnabled: sessionRecovery.isRefreshEnabled(),
            refreshBufferMs: resolvedOptions.refreshBufferMs,
            skipRefreshUrls: resolvedOptions.skipRefreshUrls,
            refresh: () => sessionRecovery.refresh(),
            refreshMode: 'await',
          },
          requestUrl
        );
        terminalError = resolved.terminalError;
        if (!terminalError && resolved.token) {
          authorization = {
            name: accessTokenHeaderName,
            value: formatAccessToken(resolvedOptions.accessTokenPrefix, resolved.token),
          };
        }
      }

      return {
        headers: createSseHeaders({
          defaultHeaders: getDefaultSseHeaders(method),
          optionHeaders: sseOptions.headers,
          providerHeaders,
          authorization,
          lastEventId,
        }),
        explicitAuthorization: explicitIntent.isExplicit,
        skipRefresh: shouldSkipRefreshUrl(resolvedOptions.skipRefreshUrls, requestUrl),
        terminalError,
      };
    },
    getUsedToken: (headers) =>
      extractBareAccessToken(
        headers.get(resolvedOptions.accessTokenHeaderName),
        resolvedOptions.accessTokenPrefix
      ),
    createAuthSession: () => {
      // 鉴权恢复状态归会话层持有，传输层只认 retry(token) / close / transient
      let retriedWithStoreToken = false;
      let retriedAfterRefresh = false;

      return {
        onUnauthorized: async (state) => {
          if (
            shouldBypassSessionRecovery({
              skipRefresh: state.skipRefresh,
              explicitAuthorization: state.explicitAuthorization,
            })
          )
            // 显式鉴权 / 跳过 refresh 的 401：不做会话副作用，由传输层上报原始 401
            return { type: 'close' };
          if (!sessionRecovery.isRefreshEnabled()) {
            let reported = false;
            try {
              const authError = new Error(
                `SSE request failed with status ${resolvedOptions.unauthorizedStatusCode}`
              );
              await applyAuthFailure(authError, 'request');
              reported = true;
            } catch {
              // 副作用回调自身抛错时吞掉保证 close 语义；不标记 reported，由传输层兜底上报
            }
            return { type: 'close', reported };
          }
          const recovery = await sessionRecovery.recoverUnauthorized({
            usedToken: state.usedToken,
            retriedWithStoreToken,
            retriedAfterRefresh,
          });
          if (recovery.type === SESSION_RECOVERY_RESULT.retry) {
            retriedWithStoreToken = recovery.retriedWithStoreToken;
            retriedAfterRefresh = recovery.retriedAfterRefresh;
            return { type: 'retry', token: recovery.token };
          }
          if (recovery.type === SESSION_RECOVERY_RESULT.transientFailure)
            return { type: 'transient' };
          if (
            recovery.type === SESSION_RECOVERY_RESULT.authFailure ||
            recovery.type === SESSION_RECOVERY_RESULT.loginExpired
          ) {
            // 终态错误只上报一次：refresh 管线已上报（handled）则直接标记，否则这里补发
            let reported =
              recovery.type === SESSION_RECOVERY_RESULT.authFailure && recovery.handled;
            try {
              if (recovery.type === SESSION_RECOVERY_RESULT.loginExpired || !recovery.handled) {
                const authError = buildRecoveryTerminalError(
                  recovery.type,
                  resolvedOptions.errorMessages
                );
                await applyAuthFailure(authError, 'refresh');
                reported = true;
              }
            } catch {
              // 吞掉，保证 close 语义
            }
            return { type: 'close', reported };
          }
          return { type: 'close' };
        },
        onConnected: () => {
          // 成功建流后复位，允许长连接后续 401 再次恢复
          retriedWithStoreToken = false;
          retriedAfterRefresh = false;
        },
      };
    },
  });

  const rejectSessionRecoveryFailure = async (recovery: {
    type:
      typeof SESSION_RECOVERY_RESULT.authFailure | typeof SESSION_RECOVERY_RESULT.transientFailure;
    error?: Error;
    handled?: boolean;
  }): Promise<never> => {
    if (recovery.handled) {
      throw recovery.error ?? new Error(DEFAULT_MESSAGES.refreshTokenExpired);
    }
    if (recovery.type === SESSION_RECOVERY_RESULT.authFailure) {
      return rejectRefreshAuthFailure();
    }

    throw await invokeOnError(recovery.error!, { type: 'refresh' }, resolvedOptions.onError);
  };

  const rejectUnauthorizedAfterLatestToken = async (
    config: InternalAxiosRequestConfig & InternalAxiosRequestState,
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

  const canReplayCredential = (config: InternalAxiosRequestConfig & InternalAxiosRequestState) =>
    !config.__authRetried &&
    ['get', 'head', 'options'].includes(config.method?.toLowerCase() ?? 'get') &&
    config.data == null;

  const retryAfterRefresh = async (
    config: InternalAxiosRequestConfig & InternalAxiosRequestState,
    originalError?: unknown
  ) => {
    // 显式鉴权意图（空串匿名 / 非空第三方 token）：不 refresh、不改写主会话
    if (config.__explicitAuthorization) {
      return rejectUnauthorizedAfterLatestToken(config, originalError);
    }

    if (credential) {
      const snapshot = snapshots.get(config);
      if (!snapshot || !canReplayCredential(config)) {
        return rejectUnauthorizedAfterLatestToken(config, originalError);
      }
      let updated: CredentialSnapshot;
      try {
        updated = await credential.recover(snapshot);
      } catch (error) {
        return rejectWithError(error, 'refresh');
      }
      config.__authRetried = true;
      config.__headersPrepared = false;
      config.__credentialReplay = updated;
      config.headers = AxiosHeaders.from(config.headers);
      config.headers.delete(resolvedOptions.accessTokenHeaderName);
      return replayRequest(config);
    }

    const recovery = await sessionRecovery.recoverUnauthorized({
      usedToken: config.__accessTokenUsed ?? '',
      retriedWithStoreToken: config.__authStoreRetried === true,
      retriedAfterRefresh: config.__authRetried === true,
    });

    if (recovery.type === SESSION_RECOVERY_RESULT.reject) {
      return rejectUnauthorizedAfterLatestToken(config, originalError);
    }

    if (recovery.type === SESSION_RECOVERY_RESULT.loginExpired) {
      throw await applyAuthFailure(
        buildRecoveryTerminalError(recovery.type, resolvedOptions.errorMessages),
        'refresh'
      );
    }

    if (
      recovery.type === SESSION_RECOVERY_RESULT.authFailure ||
      recovery.type === SESSION_RECOVERY_RESULT.transientFailure
    ) {
      return rejectSessionRecoveryFailure(recovery);
    }

    const { token } = recovery;
    config.__authStoreRetried = recovery.retriedWithStoreToken || undefined;
    config.__authRetried = recovery.retriedAfterRefresh || undefined;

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

  const prepareRequestHeaders = async (
    config: InternalAxiosRequestConfig & InternalAxiosRequestState
  ) => {
    if (config.__headersPrepared) {
      return config;
    }

    // 同步嵌套保护：refresh 回调同步段内 depth>0 → inside，401 短路。
    if (sessionRecovery.isInsideRefreshCallback()) {
      config.__insideRefreshAccessToken = true;
    }

    const headersProvider = resolvedOptions.headersProvider;
    const runtimeHeaders = headersProvider ? await headersProvider() : undefined;
    const accessTokenHeaderName = resolvedOptions.accessTokenHeaderName;
    const accessTokenPrefix = resolvedOptions.accessTokenPrefix;

    // headersProvider 不得提供鉴权 header：大小写不敏感剔除后，再快照供 dedupe key 使用
    const sanitizedProviderHeaders = sanitizeProviderHeaders(runtimeHeaders, accessTokenHeaderName);
    config.__dedupeProviderHeaders = sanitizedProviderHeaders
      ? { ...sanitizedProviderHeaders }
      : headersProvider
        ? {}
        : null;

    // 先以调用方 headers 判定显式鉴权意图，再合并 headersProvider（不含鉴权 header）
    const headers = AxiosHeaders.from(config.headers ?? {});
    // 鉴权恢复（store 直重试 / refresh 重试）已写入新 token：保留它
    const refreshedAuth =
      config.__authRetried || config.__authStoreRetried
        ? headers.get(accessTokenHeaderName)
        : undefined;

    // 仅在“尚未进入鉴权恢复写回”时，用请求级 header 判定显式意图
    const requestAuthorization =
      refreshedAuth == null ? headers.get(accessTokenHeaderName) : undefined;
    const explicitIntent =
      refreshedAuth == null
        ? resolveExplicitAuthIntent(requestAuthorization, accessTokenPrefix)
        : { isExplicit: false, isEmpty: false, bareToken: '' };

    if (sanitizedProviderHeaders) {
      headers.set(sanitizedProviderHeaders);
    }

    if (refreshedAuth != null) {
      headers.set(accessTokenHeaderName, refreshedAuth);
    }

    config.headers = headers;

    // 每次准备都以最终 header 重算状态
    delete config.__accessTokenUsed;
    delete config.__explicitAuthorization;
    delete config.__dedupeAuthFingerprint;

    // 仅在调用方未显式提供 header（undefined/null）时注入 token
    // 空字符串也视为显式控制，不覆盖
    const needToken = !explicitIntent.isExplicit && headers.get(accessTokenHeaderName) == null;

    if (credential && config.auth) {
      config.__explicitAuthorization = true;
    } else if (credential && needToken) {
      const snapshot = config.__credentialReplay ?? (await credential.getCredential());
      delete config.__credentialReplay;
      snapshots.set(config, snapshot);
      if (snapshot.token) {
        headers.set(accessTokenHeaderName, formatAccessToken(accessTokenPrefix, snapshot.token));
        config.__tokenInjected = true;
      }
    } else if (needToken) {
      // 与 SSE 路径共享 token 获取 + 主动刷新装配；HTTP 请求用 fire-and-forget 不阻塞
      const { token } = await resolveSessionAuthorization(
        {
          getAccessToken,
          refreshEnabled: sessionRecovery.isRefreshEnabled(),
          refreshBufferMs: resolvedOptions.refreshBufferMs,
          skipRefreshUrls: resolvedOptions.skipRefreshUrls,
          refresh: () => sessionRecovery.refresh(),
          refreshMode: 'notify',
        },
        config.url ?? ''
      );

      if (token) {
        headers.set(accessTokenHeaderName, formatAccessToken(accessTokenPrefix, token));
        config.__accessTokenUsed = token;
        config.__tokenInjected = true;
      }
    } else if (explicitIntent.isExplicit) {
      // 请求级显式鉴权：空串=匿名，非空=第三方/临时身份；均不走主会话恢复
      config.__explicitAuthorization = true;
      config.__accessTokenUsed = explicitIntent.bareToken;
      // 确保显式值不被前面逻辑改写
      headers.set(accessTokenHeaderName, requestAuthorization as string);
    } else {
      // 恢复写回路径：记录当前实际 token 指纹
      const currentAuthorization = headers.get(accessTokenHeaderName);
      if (currentAuthorization != null) {
        config.__accessTokenUsed = extractBareAccessToken(currentAuthorization, accessTokenPrefix);
      }
    }

    config.__dedupeAuthFingerprint = resolveAuthFingerprint(
      headers.get(accessTokenHeaderName),
      accessTokenPrefix
    );
    if (credential) {
      // 纯 Cookie 续期前后没有可区分的 header，也不能与显式身份合并。
      const version = snapshots.get(config)?.version;
      config.__dedupeAuthFingerprint = `${version ?? 'explicit'}:${config.__dedupeAuthFingerprint}`;
    }

    config.__headersPrepared = true;
    return config;
  };

  instance.interceptors.request.use(
    async (config: InternalAxiosRequestConfig & InternalAxiosRequestState) => {
      return prepareRequestHeaders(config);
    },
    (error) => Promise.reject(error)
  );

  instance.interceptors.response.use(
    async (response) => {
      const config = response.config as InternalAxiosRequestConfig & InternalAxiosRequestState;

      // 与 401 分支对称：
      // - refresh 回调内同步发起的请求不再重入 refresh
      // - 显式鉴权 / skipRefreshUrls 不走主会话业务刷新
      if (
        (!credential || canReplayCredential(config)) &&
        (resolvedOptions.shouldRefreshByResponse(response) ||
          (credential && response.status === resolvedOptions.unauthorizedStatusCode)) &&
        (credential || sessionRecovery.isRefreshEnabled()) &&
        !config.__insideRefreshAccessToken &&
        !shouldBypassSessionRecovery({
          skipRefresh: shouldSkipRefresh(resolvedOptions.skipRefreshUrls, config),
          explicitAuthorization: config.__explicitAuthorization,
        })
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
      const config = error.config as
        (InternalAxiosRequestConfig & InternalAxiosRequestState) | undefined;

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

        // 会话无关接口 / 显式身份：只失败请求，不 refresh、不 onAuthFailure
        if (
          shouldBypassSessionRecovery({
            skipRefresh: shouldSkipRefresh(resolvedOptions.skipRefreshUrls, config),
            explicitAuthorization: config.__explicitAuthorization,
          })
        ) {
          return rejectWithError(normalizedError, 'request');
        }

        // 主会话路径：无 refresh 时 401 直接登出
        if (!credential && !sessionRecovery.isRefreshEnabled()) {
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
