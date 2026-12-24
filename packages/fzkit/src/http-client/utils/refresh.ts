/**
 * 刷新判定与重试策略辅助。
 *
 * @internal
 */
import type { InternalAxiosRequestConfig } from 'axios';
import axios, { AxiosError } from 'axios';
import {
  DEFAULT_MAX_RETRIES_CAP,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_DELAY_CAP,
} from '../constants';
import type { InternalAxiosRequestState } from '../types/common';
import type { RetryPolicy } from '../types/http-client-options';

/**
 * 默认的重试判断逻辑。
 * 网络错误（AxiosError 无 response）或 5xx 状态码时重试。
 * 用户取消 / 非 AxiosError 不重试。
 */
export const defaultShouldRetry = (error: unknown): boolean => {
  // 非 AxiosError 不重试（如 onBusinessResponse 抛出的普通 Error）
  if (!axios.isAxiosError(error)) {
    return false;
  }

  // 用户取消（AbortController / CancelToken）不重试
  if (axios.isCancel(error) || error.code === AxiosError.ERR_CANCELED) {
    return false;
  }

  // 网络错误（无 response）重试
  if (!error.response) {
    return true;
  }

  // 5xx 状态码重试
  return error.response.status >= 500;
};

/**
 * 默认的重试延迟计算。
 * 指数退避：1000 * 2^retryCount，上限 30 秒。
 */
export const defaultRetryDelay = (retryCount: number): number => {
  return Math.min(DEFAULT_RETRY_BASE_DELAY_MS * Math.pow(2, retryCount), DEFAULT_RETRY_DELAY_CAP);
};

/**
 * 解析重试策略，补齐默认值。
 */
export const resolveRetryPolicy = (retryPolicy?: RetryPolicy): Required<RetryPolicy> | null => {
  if (!retryPolicy) {
    return null;
  }

  const rawMaxRetries = retryPolicy.maxRetries ?? 0;
  if (typeof rawMaxRetries !== 'number' || !Number.isFinite(rawMaxRetries)) {
    return null;
  }

  // 先取整再判断是否启用；超过硬上限则 clamp，避免请求风暴。
  const maxRetries = Math.min(Math.floor(rawMaxRetries), DEFAULT_MAX_RETRIES_CAP);
  if (maxRetries <= 0) {
    return null;
  }

  return {
    maxRetries,
    shouldRetry: retryPolicy.shouldRetry ?? defaultShouldRetry,
    retryDelay: retryPolicy.retryDelay ?? defaultRetryDelay,
  };
};

/**
 * 判断是否跳过刷新流程。
 *
 * 匹配规则：
 * - 仅 exact / prefix 路径匹配
 * - 不是任意子串 includes，也不做中间段滑动匹配
 * - 例如 `/auth` 匹配 `/auth`、`/auth/login`
 * - 只在同源且命中完整基础路径段时，再匹配去掉 baseURL 前缀的路径
 */
export const shouldSkipRefreshUrl = (
  skipRefreshUrls: string[],
  requestUrl?: string,
  baseURL?: string
): boolean => {
  if (!requestUrl || skipRefreshUrls.length === 0) return false;
  const matches = (path: string) => skipRefreshUrls.some((skip) => matchesSkipPath(path, skip));
  const page = globalThis.document?.baseURI ?? globalThis.location?.href ?? 'http://localhost';
  try {
    const target = new URL(requestUrl, page);
    if (matches(target.pathname)) return true;
    if (!baseURL) return false;

    const base = new URL(baseURL, page);
    const prefix = base.pathname.replace(/\/+$/, '');
    if (!prefix || target.origin !== base.origin || !matchesSkipPath(target.pathname, prefix)) {
      return false;
    }
    return matches(target.pathname.slice(prefix.length) || '/');
  } catch {
    const path = requestUrl.split(/[?#]/, 1)[0];
    return matches(path.startsWith('/') ? path : '/' + path);
  }
};

export const shouldSkipRefresh = (
  skipRefreshUrls: string[],
  config?: InternalAxiosRequestConfig & InternalAxiosRequestState
): boolean => {
  if (!config || skipRefreshUrls.length === 0) return false;
  const { url, baseURL, allowAbsoluteUrls } = config;
  if (!baseURL) return shouldSkipRefreshUrl(skipRefreshUrls, url);
  try {
    const address = axios.getUri({ url, baseURL, allowAbsoluteUrls, params: null });
    return shouldSkipRefreshUrl(skipRefreshUrls, address, baseURL);
  } catch {
    return false;
  }
};

const matchesSkipPath = (requestPath: string, skipUrl: string): boolean => {
  if (!skipUrl) {
    return false;
  }

  const normalizedSkip = skipUrl.startsWith('/') ? skipUrl : `/${skipUrl}`;
  const skipPath = normalizedSkip.replace(/\/+$/, '') || '/';
  const path = requestPath.replace(/\/+$/, '') || '/';

  return path === skipPath || path.startsWith(`${skipPath}/`);
};
