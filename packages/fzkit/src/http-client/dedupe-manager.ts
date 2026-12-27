import type { AxiosRequestConfig } from 'axios';
import { DEDUPE_AUTH_FINGERPRINT } from './constants';
import type { DedupeContext } from './types/common';
import { queryBrand } from './utils/replay-query';

/**
 * 共享 in-flight 请求的运行时状态。
 *
 * @internal
 */
export interface SharedPendingEntry<T = unknown> {
  /** 底层网络 Promise（结果会被各 consumer fork） */
  promise: Promise<T>;
  /** 校验共享发送配置未被适配器篡改 */
  isSharedConfigUnchanged?: () => boolean;
  /** 内部 AbortController：仅在 refCount 归零或 shared timeout 时 abort */
  controller: AbortController;
  /** 仍在等待结果的消费者数量 */
  refCount: number;
  /** 当前参与者 timeout 列表；0 表示无超时（无限） */
  timeouts: number[];
  /** 当前生效的 shared 物理 timeout（ms）；0 表示无超时 */
  maxTimeoutMs: number;
  /** shared 请求开始时间，用于延长 timeout 时计算剩余时间 */
  startedAt: number;
  /** shared 侧 timeout 定时器 */
  timeoutId?: ReturnType<typeof setTimeout>;
  /** 已关闭：不可再 join，防止 abort 后 race 复用 */
  closed: boolean;
  /** 关闭原因，供 consumer 映射错误语义 */
  abortReason?: 'timeout' | 'release';
}

/**
 * 请求合并管理器。
 * 仅合并仍在进行中的相同请求（in-flight coalesce）。
 *
 * @internal
 */
export class DedupeManager {
  private pending = new Map<string, SharedPendingEntry>();
  private generateKey: (config: AxiosRequestConfig, context?: DedupeContext) => string;

  constructor(generateKey?: (config: AxiosRequestConfig) => string) {
    this.generateKey =
      generateKey ?? ((config, context) => this.defaultGenerateKey(config, context));
  }

  /**
   * 默认的 key 生成器。
   * 由 lower-case method + baseURL + url + URL 解析选项 + 响应类型 + 稳定序列化 params + headersProvider 快照 + 鉴权指纹组成。
   */
  private defaultGenerateKey(config: AxiosRequestConfig, context?: DedupeContext): string {
    const method = (config.method ?? 'get').toLowerCase();
    const baseURL = config.baseURL ?? '';
    const url = config.url ?? '';
    const sortedParams = this.stableSerialize(config.params);
    const providerHeaders = this.stableSerialize(context?.providerHeaders ?? null);
    // 鉴权指纹：隔离主会话 / 显式 token / 匿名 in-flight GET
    const authFingerprint = context?.authFingerprint ?? DEDUPE_AUTH_FINGERPRINT.none;
    return JSON.stringify([
      method,
      baseURL,
      url,
      config.allowAbsoluteUrls ?? true,
      config.responseType ?? '',
      config.responseEncoding ?? '',
      sortedParams,
      providerHeaders,
      authFingerprint,
    ]);
  }

  private stableSerialize(value: unknown): string {
    if (value == null) {
      return '';
    }

    return JSON.stringify(this.normalizeForSerialize(value, new WeakSet<object>()));
  }

  private normalizeForSerialize(value: unknown, seen: WeakSet<object>): unknown {
    if (value == null || typeof value !== 'object') {
      return value;
    }

    if (seen.has(value)) {
      throw new TypeError('Circular structure in dedupe key serialization');
    }

    const brand = queryBrand(value);
    if (brand === 'Date') {
      return { __type: 'Date', value: Date.prototype.toISOString.call(value) };
    }

    if (brand === 'URLSearchParams') {
      return {
        __type: 'URLSearchParams',
        value: Array.from(URLSearchParams.prototype.entries.call(value)).sort(([a], [b]) =>
          a.localeCompare(b)
        ),
      };
    }

    if (brand === 'Set') {
      seen.add(value);
      try {
        const items = Array.from(Set.prototype.values.call(value), (item: unknown) =>
          this.normalizeForSerialize(item, seen)
        );
        return {
          __type: 'Set',
          value: items
            .map((item) => JSON.stringify(item))
            .sort((a, b) => a.localeCompare(b))
            .map((item) => JSON.parse(item) as unknown),
        };
      } finally {
        seen.delete(value);
      }
    }

    if (brand === 'Map') {
      seen.add(value);
      try {
        const entries = Array.from(Map.prototype.entries.call(value)).map(
          ([key, nested]) =>
            [
              this.normalizeForSerialize(key, seen),
              this.normalizeForSerialize(nested, seen),
            ] as const
        );
        return {
          __type: 'Map',
          value: entries
            .map(([key, nested]) => [JSON.stringify(key), key, nested] as const)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, key, nested]) => [key, nested]),
        };
      } finally {
        seen.delete(value);
      }
    }

    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => this.normalizeForSerialize(item, seen));
      }

      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, nested]) => [key, this.normalizeForSerialize(nested, seen)])
      );
    } finally {
      seen.delete(value);
    }
  }

  /**
   * 生成请求的唯一 key。
   */
  getKey(config: AxiosRequestConfig, context?: DedupeContext): string {
    const key = this.generateKey(config, context);
    if (typeof key !== 'string' || key.trim() === '') {
      return this.defaultGenerateKey(config, context);
    }
    return key;
  }

  /**
   * 读取可 join 的 pending entry。
   * closed 的 entry 视为不可复用。
   */
  getPending<T>(key: string): SharedPendingEntry<T> | null {
    const entry = this.pending.get(key);
    if (!entry || entry.closed) {
      return null;
    }
    return entry as SharedPendingEntry<T>;
  }

  /**
   * 注册新的 shared 请求。
   */
  setPending<T>(key: string, entry: SharedPendingEntry<T>): void {
    this.pending.set(key, entry as SharedPendingEntry);

    const cleanup = () => {
      this.clearTimer(entry);
      if (this.pending.get(key) === entry) {
        this.pending.delete(key);
      }
    };
    // then 替代 finally，避免派生 Promise 未消费导致 unhandledrejection
    void entry.promise.then(cleanup, cleanup);
  }

  /**
   * consumer 加入 shared。
   * @param timeoutMs 0 表示无超时
   */
  retain(entry: SharedPendingEntry, timeoutMs: number): void {
    entry.refCount += 1;
    entry.timeouts.push(timeoutMs);
    this.recomputeTimeout(entry);
  }

  /**
   * consumer 离开 shared。
   * 当 refCount 归零时 abort 底层请求并标记 closed。
   */
  release(entry: SharedPendingEntry, timeoutMs: number): void {
    const index = entry.timeouts.indexOf(timeoutMs);
    if (index >= 0) {
      entry.timeouts.splice(index, 1);
    }

    entry.refCount = Math.max(0, entry.refCount - 1);

    if (entry.closed) {
      return;
    }

    if (entry.refCount === 0) {
      this.abortEntry(entry, 'release');
      return;
    }

    this.recomputeTimeout(entry);
  }

  private recomputeTimeout(entry: SharedPendingEntry): void {
    if (entry.closed) {
      return;
    }

    // 任一参与者无 timeout（0）时，shared 不强制超时
    if (entry.timeouts.some((item) => item <= 0)) {
      entry.maxTimeoutMs = 0;
      this.clearTimer(entry);
      return;
    }

    const nextMax = entry.timeouts.length > 0 ? Math.max(...entry.timeouts) : 0;
    entry.maxTimeoutMs = nextMax;

    if (nextMax <= 0) {
      this.clearTimer(entry);
      return;
    }

    const elapsed = Date.now() - entry.startedAt;
    const remaining = nextMax - elapsed;

    this.clearTimer(entry);

    if (remaining <= 0) {
      this.abortEntry(entry, 'timeout');
      return;
    }

    entry.timeoutId = setTimeout(() => {
      this.abortEntry(entry, 'timeout');
    }, remaining);
  }

  private abortEntry(entry: SharedPendingEntry, reason: 'timeout' | 'release'): void {
    if (entry.closed) {
      return;
    }

    entry.closed = true;
    entry.abortReason = reason;
    this.clearTimer(entry);

    if (!entry.controller.signal.aborted) {
      entry.controller.abort();
    }
  }

  private clearTimer(entry: SharedPendingEntry): void {
    if (entry.timeoutId != null) {
      clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
    }
  }
}
