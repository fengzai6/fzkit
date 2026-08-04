/**
 * 通用纯工具函数。
 *
 * @internal
 */
import type { CancelToken, InternalAxiosRequestConfig } from "axios";
import axios, { AxiosError } from "axios";

type CancelTokenLike = CancelToken & {
  subscribe?: (listener: (reason?: unknown) => void) => void;
  unsubscribe?: (listener: (reason?: unknown) => void) => void;
};

/**
 * 判断 config 是否已通过 signal / cancelToken 取消。
 */
export const isCanceled = (config: InternalAxiosRequestConfig): boolean => {
  if (config.signal?.aborted) {
    return true;
  }
  try {
    config.cancelToken?.throwIfRequested();
  } catch {
    return true;
  }
  return false;
};

/**
 * 归一化 timeout：仅正数生效，其余视为 0（无超时）。
 */
export const normalizeTimeoutMs = (timeout: unknown): number =>
  typeof timeout === "number" && timeout > 0 ? timeout : 0;

/**
 * 构造 axios CanceledError。
 */
export const createCanceledError = (config: InternalAxiosRequestConfig) =>
  new axios.CanceledError("canceled", config);

/**
 * 构造 axios timeout 错误（ECONNABORTED）。
 */
export const createTimeoutError = (
  config: InternalAxiosRequestConfig,
  timeoutMs: number,
) =>
  new AxiosError(
    `timeout of ${timeoutMs}ms exceeded`,
    AxiosError.ECONNABORTED,
    config,
  );

/**
 * 深拷贝任意值；不可 clone 时回退浅拷贝。
 */
export const cloneDeep = <T>(value: T): T => {
  if (value == null || typeof value !== "object") {
    return value;
  }

  try {
    return structuredClone(value);
  } catch {
    if (Array.isArray(value)) {
      return [...value] as T;
    }
    return { ...(value as Record<string, unknown>) } as T;
  }
};

/**
 * 订阅 config 的取消事件（signal / cancelToken），返回取消订阅函数。
 */
export const subscribeCancel = (
  config: InternalAxiosRequestConfig,
  onCancel: () => void,
): (() => void) => {
  const signal = config.signal as AbortSignal | undefined;
  const onAbort = () => onCancel();
  signal?.addEventListener?.("abort", onAbort);

  const cancelToken = config.cancelToken as CancelTokenLike | undefined;
  let cancelListener: ((reason?: unknown) => void) | undefined;
  if (cancelToken?.subscribe) {
    cancelListener = () => onCancel();
    cancelToken.subscribe(cancelListener);
  } else if (cancelToken?.promise) {
    void cancelToken.promise.then(onCancel, () => {});
  }

  return () => {
    signal?.removeEventListener?.("abort", onAbort);
    if (cancelToken?.unsubscribe && cancelListener) {
      cancelToken.unsubscribe(cancelListener);
    }
  };
};


/**
 * 过滤对象中的显式 undefined，避免覆盖默认值。
 */
export const omitUndefinedOptions = <T extends Record<string, unknown>>(options: T): Partial<T> => {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
};
