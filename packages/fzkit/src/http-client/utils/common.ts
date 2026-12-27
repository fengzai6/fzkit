/**
 * 通用纯工具函数。
 *
 * @internal
 */
import type { CancelToken, InternalAxiosRequestConfig } from 'axios';
import axios, { AxiosError } from 'axios';

export function hasNativeBrand(probe: (() => unknown) | undefined): boolean {
  if (!probe) return false;
  try {
    probe();
    return true;
  } catch {
    return false;
  }
}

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
  typeof timeout === 'number' && timeout > 0 ? timeout : 0;

/**
 * 构造 axios CanceledError。
 */
export const createCanceledError = (config: InternalAxiosRequestConfig) =>
  new axios.CanceledError('canceled', config);

/**
 * 构造 axios timeout 错误（ECONNABORTED）。
 */
export const createTimeoutError = (config: InternalAxiosRequestConfig, timeoutMs: number) =>
  new AxiosError(`timeout of ${timeoutMs}ms exceeded`, AxiosError.ECONNABORTED, config);

/**
 * 深拷贝任意值；不可 clone 时回退浅拷贝。
 */
export const cloneDeep = <T>(value: T): T => {
  if (value == null || typeof value !== 'object') {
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
  onCancel: () => void
): (() => void) => {
  const signal = config.signal as AbortSignal | undefined;
  const onAbort = () => onCancel();
  signal?.addEventListener?.('abort', onAbort);

  const cancelToken = config.cancelToken as CancelTokenLike | undefined;
  let cancelListener: ((reason?: unknown) => void) | undefined;
  if (cancelToken?.subscribe) {
    cancelListener = () => onCancel();
    cancelToken.subscribe(cancelListener);
  } else if (cancelToken?.promise) {
    void cancelToken.promise.then(onCancel, () => {});
  }

  return () => {
    signal?.removeEventListener?.('abort', onAbort);
    if (cancelToken?.unsubscribe && cancelListener) {
      cancelToken.unsubscribe(cancelListener);
    }
  };
};

/**
 * 等待指定毫秒数；期间收到 signal / cancelToken 取消时立刻清理定时器并 reject。
 */
export const waitWithCancel = (
  delayMs: number,
  config: InternalAxiosRequestConfig
): Promise<void> => {
  if (isCanceled(config)) {
    return Promise.reject(createCanceledError(config));
  }
  const normalized = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  if (normalized === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanup = () => {};
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, normalized);
    cleanup = subscribeCancel(config, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(createCanceledError(config));
    });
  });
};
