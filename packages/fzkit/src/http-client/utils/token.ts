/**
 * token 格式化与归一化辅助。
 *
 * @internal
 */
import type { AccessTokenResult } from "../types/token";
import { DEDUPE_AUTH_FINGERPRINT } from "../constants";

/**
 * 格式化 token（添加前缀）。
 */
export const formatAccessToken = (prefix: string, token: string) => {
  const normalizedPrefix = prefix.trim();
  return normalizedPrefix ? `${normalizedPrefix} ${token}` : token;
};

const toSafeTokenString = (value: unknown): string => {
  // 只接受 string；其它脏类型安全降级为空串，避免 `.trim is not a function`
  if (typeof value !== "string") {
    return "";
  }
  return value.trim();
};

/**
 * 标准化 token 结果，提取 token 和 expiresAt。
 */
export const normalizeTokenResult = (result: AccessTokenResult) => {
  if (result == null || typeof result === "string") {
    return { token: toSafeTokenString(result), expiresAt: null };
  }

  if (typeof result !== "object") {
    return { token: "", expiresAt: null };
  }

  // 对象形态 token 也可能是 null/undefined/脏类型，统一归一为空串，避免注入 "Bearer null"
  const token = toSafeTokenString((result as { token?: unknown }).token);

  // 验证 expiresAt 是否为有效的时间值；只接受 Date / string / finite number
  const expiresAtValue = (result as { expiresAt?: unknown }).expiresAt;

  if (expiresAtValue == null || expiresAtValue === "" || expiresAtValue === 0) {
    return { token, expiresAt: null };
  }

  let expiresAtDate: Date | null = null;
  if (expiresAtValue instanceof Date) {
    expiresAtDate = expiresAtValue;
  } else if (typeof expiresAtValue === "number") {
    if (Number.isFinite(expiresAtValue)) {
      expiresAtDate = new Date(expiresAtValue);
    }
  } else if (typeof expiresAtValue === "string") {
    expiresAtDate = new Date(expiresAtValue);
  }

  if (!expiresAtDate || Number.isNaN(expiresAtDate.getTime())) {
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


/**
 * 剔除 headersProvider 中的鉴权 header（大小写不敏感）。
 * 鉴权 header 只允许来自请求级 headers / getAccessToken / refresh 写回。
 */
export const sanitizeProviderHeaders = (
  headers: Record<string, string> | undefined,
  accessTokenHeaderName: string,
): Record<string, string> | undefined => {
  if (headers == null) {
    return undefined;
  }

  const blocked = accessTokenHeaderName.toLowerCase();
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== blocked),
  );
};

export interface ExplicitAuthIntent {
  isExplicit: boolean;
  isEmpty: boolean;
  bareToken: string;
}

/**
 * 解析请求级显式鉴权意图。
 * - header 缺失（null/undefined）→ 非显式，走主会话
 * - header 存在（含空串）→ 显式；空 bare token 视为匿名
 */
export const resolveExplicitAuthIntent = (
  headerValue: unknown,
  prefix: string,
): ExplicitAuthIntent => {
  if (headerValue == null) {
    return {
      isExplicit: false,
      isEmpty: false,
      bareToken: "",
    };
  }

  const bareToken = extractBareAccessToken(headerValue, prefix);
  return {
    isExplicit: true,
    isEmpty: !bareToken,
    bareToken,
  };
};

/**
 * 生成 dedupe 默认 key 使用的鉴权指纹。
 */
export const resolveAuthFingerprint = (
  headerValue: unknown,
  prefix: string,
): string => {
  if (headerValue == null) {
    return DEDUPE_AUTH_FINGERPRINT.none;
  }

  const bareToken = extractBareAccessToken(headerValue, prefix);
  return bareToken ? bareToken : DEDUPE_AUTH_FINGERPRINT.empty;
};
