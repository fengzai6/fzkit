import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import axios, { AxiosError } from 'axios';
import type { DedupeManager, SharedPendingEntry } from './dedupe-manager';
import type { DedupeContext } from './types/common';
import type { FzkitInterceptedRequestConfig } from './types/fzkit-request-config';
import { captureReplayGuard } from './utils/can-replay';
import { resolveAdapter } from './utils/resolve-adapter';
import {
  cloneDeep,
  createCanceledError,
  createTimeoutError,
  isCanceled,
  normalizeTimeoutMs,
  subscribeCancel,
} from './utils/common';

/**
 * 将 shared 错误分叉为绑定当前 consumer config 的独立错误实例。
 * 仅 dedupe 合并路径使用。
 */
const forkError = (error: unknown, config: InternalAxiosRequestConfig): unknown => {
  if (axios.isAxiosError(error)) {
    return new AxiosError(
      error.message,
      error.code,
      config,
      error.request,
      error.response
        ? {
            ...error.response,
            data: cloneDeep(error.response.data),
            config,
          }
        : undefined
    );
  }

  if (error instanceof Error) {
    const forked = new Error(error.message);
    forked.name = error.name;
    forked.stack = error.stack;
    if ('cause' in error) {
      (forked as Error & { cause?: unknown }).cause = (
        error as Error & {
          cause?: unknown;
        }
      ).cause;
    }
    return forked;
  }

  return error;
};

export type DedupeDispatch = (
  config: InternalAxiosRequestConfig,
  context?: DedupeContext
) => Promise<AxiosResponse>;

/**
 * 在请求合并场景下返回包含共享配置完整性标记的结果；不接收外部业务回调或反向钩子。
 *
 * @internal
 */
export const isSharedConfigMutated = (target: object): boolean => mutatedSharedResults.has(target);
const mutatedSharedResults = new WeakSet<object>();

/**
 * 纯职责 adapter 层 in-flight GET 合并。
 *
 * - 共享底层网络 Promise + 内部 AbortController
 * - 每个消费者绑定自己的 config / cancel / timeout
 * - 消费者取消仅为逻辑取消；refCount 归零才物理 abort
 * - shared timeout 取参与者中的 max(timeout)；任一无限则 shared 不强制超时
 * - 成功响应与错误响应仅深拷贝 data，避免消费者互相污染
 * - 不感知鉴权重放或重试策略；仅如实标记共享发送配置是否被适配器改写
 *
 * @internal
 */
export const createDedupeAdapter = ({
  underlyingAdapter,
  dedupeManager,
  clientDedupeEnabled,
  authHeaderName,
}: {
  underlyingAdapter: InternalAxiosRequestConfig['adapter'];
  dedupeManager: DedupeManager;
  clientDedupeEnabled: boolean;
  authHeaderName?: string;
}): DedupeDispatch => {
  const dispatch = (config: InternalAxiosRequestConfig): Promise<AxiosResponse> =>
    Promise.resolve(resolveAdapter(underlyingAdapter, config)(config));

  const createSharedEntry = (
    config: InternalAxiosRequestConfig
  ): SharedPendingEntry<AxiosResponse> => {
    const controller = new AbortController();
    // 剥离调用方 cancel / timeout，改绑内部 controller；timeout 由 manager 统一调度
    const { signal: _signal, cancelToken: _cancelToken, timeout: _timeout, ...rest } = config;

    const sharedConfig = {
      ...rest,
      signal: controller.signal,
      // 禁用 axios adapter 内置 timeout，避免与 shared max-timeout 双计时
      timeout: 0,
    } as InternalAxiosRequestConfig;

    const isSharedConfigUnchanged = authHeaderName
      ? captureReplayGuard(sharedConfig, authHeaderName)
      : undefined;

    return {
      promise: dispatch(sharedConfig),
      isSharedConfigUnchanged,
      controller,
      refCount: 0,
      timeouts: [],
      maxTimeoutMs: 0,
      startedAt: Date.now(),
      closed: false,
    };
  };

  const bindConsumer = (
    entry: SharedPendingEntry<AxiosResponse>,
    config: InternalAxiosRequestConfig
  ): Promise<AxiosResponse> =>
    new Promise((resolve, reject) => {
      if (isCanceled(config)) {
        reject(createCanceledError(config));
        return;
      }

      const timeoutMs = normalizeTimeoutMs(config.timeout);
      dedupeManager.retain(entry, timeoutMs);

      let settled = false;
      let localTimeoutId: ReturnType<typeof setTimeout> | undefined;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (localTimeoutId != null) {
          clearTimeout(localTimeoutId);
        }
        cleanupCancel();
        dedupeManager.release(entry, timeoutMs);
        fn();
      };

      const onConsumerLeave = (error: unknown) => {
        settle(() => reject(error));
      };

      const cleanupCancel = subscribeCancel(config, () => {
        onConsumerLeave(createCanceledError(config));
      });

      if (timeoutMs > 0) {
        localTimeoutId = setTimeout(() => {
          onConsumerLeave(createTimeoutError(config, timeoutMs));
        }, timeoutMs);
      }

      const checkMutated = () =>
        entry.isSharedConfigUnchanged !== undefined && entry.isSharedConfigUnchanged() === false;

      void entry.promise.then(
        (response) => {
          if (isCanceled(config)) {
            onConsumerLeave(createCanceledError(config));
            return;
          }
          const mutated = checkMutated();
          settle(() => {
            const forked = {
              ...response,
              data: cloneDeep(response.data),
              config,
            };
            if (mutated) mutatedSharedResults.add(forked);
            resolve(forked);
          });
        },
        (error) => {
          if (isCanceled(config)) {
            onConsumerLeave(createCanceledError(config));
            return;
          }

          // shared 因 max-timeout / 全员取消 abort 时，映射为当前 consumer 语义
          if (
            axios.isCancel(error) ||
            (axios.isAxiosError(error) && error.code === AxiosError.ERR_CANCELED)
          ) {
            if (entry.abortReason === 'timeout') {
              onConsumerLeave(createTimeoutError(config, entry.maxTimeoutMs || timeoutMs || 0));
              return;
            }
            onConsumerLeave(createCanceledError(config));
            return;
          }

          const mutated = checkMutated();
          settle(() => {
            const forked = forkError(error, config);
            if (mutated && forked !== null && typeof forked === 'object') {
              mutatedSharedResults.add(forked);
            }
            reject(forked);
          });
        }
      );
    });

  return (config, context) => {
    const method = (config.method ?? 'get').toLowerCase();
    const enabled =
      (config as FzkitInterceptedRequestConfig).dedupePolicy?.enabled ?? clientDedupeEnabled;

    // Axios 在进入底层 adapter 后才根据 auth 写入 Basic 头，不能按缺失的头合并。
    if (
      method !== 'get' ||
      !enabled ||
      config.auth ||
      config.data != null ||
      config.responseType === 'stream' ||
      (config.params != null && config.paramsSerializer != null)
    ) {
      return dispatch(config);
    }

    // 已取消的请求不创建/join shared，避免孤儿请求
    if (isCanceled(config)) {
      return Promise.reject(createCanceledError(config));
    }

    const key = dedupeManager.getKey(config, context);
    let entry = dedupeManager.getPending<AxiosResponse>(key);
    if (!entry) {
      entry = createSharedEntry(config);
      dedupeManager.setPending(key, entry);
    }

    return bindConsumer(entry, config);
  };
};
