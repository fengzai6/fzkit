/**
 * token 格式化与归一化辅助。
 *
 * @internal
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { DEDUPE_AUTH_FINGERPRINT } from '../constants';

export function hasUrlIdentity({ baseURL, url, allowAbsoluteUrls }: AxiosRequestConfig) {
  if (!baseURL?.includes('@') && !url?.includes('@')) return false;
  try {
    const address = axios.getUri({ baseURL: baseURL ?? '', url, allowAbsoluteUrls, params: null });
    const target = new URL(address, 'http://localhost');
    return Boolean(target.username || target.password);
  } catch {
    return true;
  }
}

/**
 * 格式化 token（添加前缀）。
 */
export const formatAccessToken = (prefix: string, token: string) => {
  const normalizedPrefix = prefix.trim();
  return normalizedPrefix ? `${normalizedPrefix} ${token}` : token;
};

/**
 * 从 Authorization header 值中提取裸 access token。
 * 兼容 `Bearer <token>`、`Bearer<token>`、以及无前缀裸 token。
 */
export const extractBareAccessToken = (headerValue: unknown, prefix: string): string => {
  const raw = Array.isArray(headerValue) ? String(headerValue[0] ?? '') : String(headerValue ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  const normalizedPrefix = prefix.trim();
  if (!normalizedPrefix) {
    return trimmed;
  }

  const prefixWithSpace = `${normalizedPrefix} `;
  if (trimmed.toLowerCase().startsWith(prefixWithSpace.toLowerCase())) {
    return trimmed.slice(prefixWithSpace.length).trim();
  }

  // 兼容 "Bearer<token>" 无空格，或值本身就是裸 token
  if (trimmed.toLowerCase().startsWith(normalizedPrefix.toLowerCase())) {
    return trimmed.slice(normalizedPrefix.length).trim();
  }

  return trimmed;
};

/**
 * 剔除 headersProvider 中的鉴权 header（大小写不敏感）。
 * 鉴权 header 只允许来自请求级 headers / credential。
 */
export const sanitizeProviderHeaders = (
  headers: Record<string, string> | undefined,
  accessTokenHeaderName: string
): Record<string, string> | undefined => {
  if (headers == null) {
    return undefined;
  }

  const blocked = accessTokenHeaderName.trim().toLowerCase();
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.trim().toLowerCase() !== blocked)
  );
};

/**
 * 生成 dedupe 默认 key 使用的鉴权指纹。
 */
export const resolveAuthFingerprint = (headerValue: unknown, prefix: string): string => {
  if (headerValue == null) {
    return DEDUPE_AUTH_FINGERPRINT.none;
  }

  const bareToken = extractBareAccessToken(headerValue, prefix);
  return bareToken ? bareToken : DEDUPE_AUTH_FINGERPRINT.empty;
};
