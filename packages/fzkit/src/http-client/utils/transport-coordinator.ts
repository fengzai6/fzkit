import axios, {
  AxiosHeaders,
  type AxiosResponse,
  type AxiosResponseTransformer,
  type InternalAxiosRequestConfig,
} from 'axios';
import { isCredentialError, type Credential, type CredentialSnapshot } from '../../session';
import { isSharedConfigMutated } from '../create-dedupe-adapter';
import type { DedupeContext } from '../types/common';
import type { AuthReplayPolicy, RetryPolicy } from '../types/http-client-options';
import {
  allowsAuthReplay,
  canReplay,
  captureReplayGuard,
  createMemoizedParamsSerializer,
  reusableBody,
} from './can-replay';
import { createCanceledError, isCanceled, waitWithCancel } from './common';
import { shouldSkipRefresh } from './refresh';
import { matchesService } from './service-origin';
import { formatAccessToken, resolveAuthFingerprint, sanitizeProviderHeaders } from './token';
import { applyTransformErrorResponse, applyTransformResponse } from './transform-response';

export interface TransportCoordinatorOptions {
  baseURL?: string;
  credential?: Credential;
  authReplayPolicy?: AuthReplayPolicy;
  accessTokenHeaderName: string;
  accessTokenPrefix: string;
  unauthorizedStatusCode: number;
  skipRefreshUrls: string[];
  shouldRefreshByResponse?: (response: AxiosResponse<unknown>) => boolean;
  retryPolicy?: Required<RetryPolicy> | null;
  headersProvider?: () => Record<string, string> | Promise<Record<string, string>>;
  onRefreshError?: (error: unknown) => void;
}

export type TransportDispatch = (
  request: InternalAxiosRequestConfig,
  context: DedupeContext
) => Promise<AxiosResponse>;

const NON_REFRESH_CREDENTIAL_CODES = ['cleared', 'recursive', 'foreign-snapshot'] as const;

const clearTransforms = (
  request: InternalAxiosRequestConfig,
  transforms: AxiosResponseTransformer | AxiosResponseTransformer[] | undefined
) => {
  if (transforms !== undefined) {
    request.transformResponse = [];
  }
};

const sameAuth = (
  left: InternalAxiosRequestConfig['auth'],
  right: InternalAxiosRequestConfig['auth']
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.username === right.username && left.password === right.password;
};

const matchesFailureConfig = (
  request: InternalAxiosRequestConfig,
  failure: unknown,
  headerName: string,
  expectedSerializer: InternalAxiosRequestConfig['paramsSerializer']
): boolean => {
  if (!axios.isAxiosError(failure) || !failure.config || failure.config === request) return true;
  try {
    const failed = failure.config;
    return (
      sameAuth(failed.auth, request.auth) &&
      failed.method?.toLowerCase() === request.method?.toLowerCase() &&
      failed.url === request.url &&
      failed.baseURL === request.baseURL &&
      failed.allowAbsoluteUrls === request.allowAbsoluteUrls &&
      failed.params === request.params &&
      failed.paramsSerializer === expectedSerializer &&
      failed.data === request.data &&
      AxiosHeaders.from(failed.headers).get(headerName) ===
        AxiosHeaders.from(request.headers).get(headerName)
    );
  } catch {
    return false;
  }
};

/**
 * HTTP 工厂与 attachAxiosSession 共享的单一传输协调层。
 * 运行于用户 request 拦截器 + transformRequest 之后、纯 dedupe 与底层 adapter 之前：
 * - 统一同源校验、动态头注入、凭据读取与活跃断言
 * - 统一鉴权恢复重放（最多 1 次，独立于通用重试计数）与可取消重试
 * - 需要响应体判定时执行单次 transformResponse，并屏蔽 Axios 二次转换
 */
export async function executeWithTransportCoordinator(
  request: InternalAxiosRequestConfig,
  options: TransportCoordinatorOptions,
  dispatch: TransportDispatch
): Promise<AxiosResponse> {
  if (isCanceled(request)) {
    throw createCanceledError(request);
  }

  const {
    baseURL,
    credential,
    authReplayPolicy,
    accessTokenHeaderName: headerName,
    accessTokenPrefix: prefix,
    unauthorizedStatusCode,
    skipRefreshUrls,
    shouldRefreshByResponse,
    retryPolicy,
    headersProvider,
    onRefreshError,
  } = options;

  const savedTransforms = request.transformResponse;
  const headers = AxiosHeaders.from(request.headers);
  request.headers = headers;

  const hasExplicitAuthHeader = headers.get(headerName) != null;
  const credentialEligible = Boolean(
    credential && !request.auth && !hasExplicitAuthHeader && matchesService(baseURL, request)
  );
  const memoizer = createMemoizedParamsSerializer(request);

  let authRetried = false;
  let retryCount = 0;
  let preloadedSnapshot: CredentialSnapshot | undefined;

  while (true) {
    if (isCanceled(request)) {
      throw createCanceledError(request);
    }

    let providerHeadersSnapshot: Record<string, string> | null = null;
    if (headersProvider) {
      const provided = sanitizeProviderHeaders(await headersProvider(), headerName);
      if (isCanceled(request)) {
        throw createCanceledError(request);
      }
      providerHeadersSnapshot = provided ? { ...provided } : {};
      if (provided) {
        request.headers = AxiosHeaders.from(request.headers);
        request.headers.set(provided);
      }
    }

    let usedSnapshot: CredentialSnapshot | undefined;
    if (credentialEligible && credential) {
      credential.assertActive();
      usedSnapshot = preloadedSnapshot ?? (await credential.getCredential());
      preloadedSnapshot = undefined;
      if (isCanceled(request)) {
        throw createCanceledError(request);
      }
      credential.assertActive();
      request.headers = AxiosHeaders.from(request.headers);
      if (usedSnapshot.token) {
        request.headers.set(headerName, formatAccessToken(prefix, usedSnapshot.token));
      } else {
        request.headers.delete(headerName);
      }
    }

    const currentHeaders = AxiosHeaders.from(request.headers);
    request.headers = currentHeaders;
    const rawFingerprint = resolveAuthFingerprint(currentHeaders.get(headerName), prefix);
    const dedupeContext: DedupeContext = {
      authFingerprint: credential
        ? `${usedSnapshot?.version ?? 'explicit'}:${rawFingerprint}`
        : rawFingerprint,
      providerHeaders: providerHeadersSnapshot,
    };

    const expectedSerializer = memoizer ? memoizer.memoized : request.paramsSerializer;
    const guard = captureReplayGuard(request, headerName);
    const replayableForAuth = Boolean(
      credentialEligible &&
      credential &&
      usedSnapshot &&
      !authRetried &&
      !shouldSkipRefresh(skipRefreshUrls, request) &&
      canReplay(request, authReplayPolicy)
    );

    const runDispatch = () =>
      memoizer
        ? memoizer.withMemoized(request, () => dispatch(request, dedupeContext))
        : dispatch(request, dedupeContext);

    let response: AxiosResponse | undefined;
    let failure: unknown;
    let hasFailure = false;
    let transformed = false;

    try {
      response = await runDispatch();
    } catch (error) {
      hasFailure = true;
      failure = error;
    }

    const sharedResultTarget = !hasFailure ? response : failure;
    const sharedMutated =
      sharedResultTarget !== null &&
      sharedResultTarget !== undefined &&
      typeof sharedResultTarget === 'object' &&
      isSharedConfigMutated(sharedResultTarget);
    const attemptUnchanged = () => !sharedMutated && guard() && (memoizer?.unchanged() ?? true);

    const isUnauthorizedResponse =
      (!hasFailure && response?.status === unauthorizedStatusCode) ||
      (hasFailure &&
        axios.isAxiosError(failure) &&
        failure.response?.status === unauthorizedStatusCode);

    const shouldTransformNow =
      Boolean(savedTransforms) &&
      !isCanceled(request) &&
      ((hasFailure && Boolean(retryPolicy)) ||
        Boolean(shouldRefreshByResponse) ||
        (isUnauthorizedResponse && replayableForAuth));

    if (shouldTransformNow) {
      try {
        if (!hasFailure && response) {
          applyTransformResponse(request, response, savedTransforms);
          transformed = true;
        } else if (hasFailure) {
          transformed = applyTransformErrorResponse(request, failure, savedTransforms);
        }
      } catch (transformError) {
        clearTransforms(request, savedTransforms);
        throw transformError;
      }
      if (isCanceled(request)) {
        if (transformed) clearTransforms(request, savedTransforms);
        throw createCanceledError(request);
      }
    }

    try {
      let unauthorizedResponse: AxiosResponse | undefined;
      let isHttpUnauthorized = false;

      if (!hasFailure && response) {
        if (response.status === unauthorizedStatusCode) {
          isHttpUnauthorized = true;
          unauthorizedResponse = response;
        } else if (
          !isCanceled(request) &&
          !request.auth &&
          replayableForAuth &&
          attemptUnchanged() &&
          shouldRefreshByResponse?.(response) === true
        ) {
          unauthorizedResponse = response;
        }
      } else if (
        hasFailure &&
        axios.isAxiosError(failure) &&
        failure.response?.status === unauthorizedStatusCode
      ) {
        isHttpUnauthorized = true;
        unauthorizedResponse = failure.response;
      }

      if (unauthorizedResponse) {
        if (
          credential &&
          usedSnapshot &&
          !request.auth &&
          replayableForAuth &&
          attemptUnchanged() &&
          (!hasFailure || matchesFailureConfig(request, failure, headerName, expectedSerializer)) &&
          allowsAuthReplay(request, unauthorizedResponse, authReplayPolicy)
        ) {
          if (isCanceled(request)) {
            throw createCanceledError(request);
          }
          try {
            preloadedSnapshot = await credential.recover(usedSnapshot);
          } catch (error) {
            if (!isCredentialError(error, NON_REFRESH_CREDENTIAL_CODES)) {
              onRefreshError?.(error);
            }
            throw error;
          }
          if (isCanceled(request)) {
            throw createCanceledError(request);
          }
          credential.assertActive();
          if (!attemptUnchanged()) {
            throw createCanceledError(request);
          }
          authRetried = true;
          continue;
        }

        if (isHttpUnauthorized) {
          if (transformed) clearTransforms(request, savedTransforms);
          if (hasFailure) throw failure;
          return response!;
        }
      }

      if (
        hasFailure &&
        retryPolicy &&
        !isCanceled(request) &&
        reusableBody(request.data) &&
        attemptUnchanged() &&
        matchesFailureConfig(request, failure, headerName, expectedSerializer)
      ) {
        if (retryPolicy.shouldRetry(failure, retryCount) && retryCount < retryPolicy.maxRetries) {
          const delay = retryPolicy.retryDelay(retryCount);
          retryCount += 1;
          await waitWithCancel(delay, request);
          continue;
        }
      }
    } catch (error) {
      if (transformed) clearTransforms(request, savedTransforms);
      throw error;
    }

    if (transformed) {
      clearTransforms(request, savedTransforms);
    }
    if (hasFailure) {
      throw failure;
    }
    return response!;
  }
}
