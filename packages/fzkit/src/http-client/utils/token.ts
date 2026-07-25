/**
 * token 格式化与归一化辅助。
 *
 * @internal
 */
import type { AccessTokenResult } from "../types/token";

/**
 * 格式化 token（添加前缀）。
 */
export const formatAccessToken = (prefix: string, token: string) => {
  const normalizedPrefix = prefix.trim();
  return normalizedPrefix ? `${normalizedPrefix} ${token}` : token;
};

/**
 * 标准化 token 结果，提取 token 和 expiresAt。
 */
export const normalizeTokenResult = (result: AccessTokenResult) => {
  if (!result || typeof result === "string") {
    return { token: (result ?? "").trim(), expiresAt: null };
  }

  // 对象形态 token 也可能是 null/undefined，统一归一为空串，避免注入 "Bearer null"
  const token = (result.token ?? "").trim();

  // 验证 expiresAt 是否为有效的时间值
  const expiresAtValue = result.expiresAt;

  // 处理无效值：null、undefined、空字符串、0
  if (expiresAtValue == null || expiresAtValue === "" || expiresAtValue === 0) {
    return { token, expiresAt: null };
  }

  const expiresAtDate = new Date(expiresAtValue);

  // 检查是否为 Invalid Date
  if (Number.isNaN(expiresAtDate.getTime())) {
    return { token, expiresAt: null };
  }

  return {
    token,
    expiresAt: expiresAtDate,
  };
};

/**
 * 判断 token 是否即将过期。
 */
export const isTokenExpiringSoon = (
  expiresAt: Date,
  refreshBufferMs: number,
): boolean => {
  return Date.now() >= expiresAt.getTime() - refreshBufferMs;
};

/**
 * 从 Authorization header 值中提取裸 access token。
 * 兼容 `Bearer <token>`、`Bearer<token>`、以及无前缀裸 token。
 */
export const extractBareAccessToken = (headerValue: unknown, prefix: string): string => {
  const raw = Array.isArray(headerValue)
    ? String(headerValue[0] ?? "")
    : String(headerValue ?? "");
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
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
