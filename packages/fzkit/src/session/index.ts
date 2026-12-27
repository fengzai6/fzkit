type Awaitable<T> = T | Promise<T>;

export type CredentialToken = string | { token: string; expiresAt?: Date | string | number };

export type CredentialErrorCode =
  'cleared' | 'recursive' | 'foreign-snapshot' | 'expired' | 'refresh-failed';

export class CredentialError extends Error {
  readonly code: CredentialErrorCode;

  constructor(code: CredentialErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CredentialError';
    this.code = code;
  }
}

export function isCredentialError(
  error: unknown,
  code?: CredentialErrorCode | readonly CredentialErrorCode[]
): error is CredentialError {
  if (!(error instanceof CredentialError)) return false;
  if (code === undefined) return true;
  return Array.isArray(code) ? code.includes(error.code) : error.code === code;
}

export interface CredentialStore<T> {
  read: () => Awaitable<T | null>;
  write?: (value: T | null) => Awaitable<void>;
}

export interface CredentialSnapshot {
  /** 纯 Cookie 或没有初始令牌时为 null。 */
  readonly token: string | null;
  /** 在当前凭据实例内每成功刷新一次加一，即使令牌内容相同。 */
  readonly version: number;
}

export interface Credential {
  /** 当前凭据实例是否仍活跃；调用 clear() 后立即变为 false。 */
  readonly active: boolean;
  /** 已清理或递归刷新时抛出 CredentialError。 */
  assertActive(): void;
  /** 首次读取存储，后续复用内存快照，已知过期时参与刷新。 */
  getCredential(): Promise<CredentialSnapshot>;
  /** 传回该实例签发的原始快照，不要复制或序列化。 */
  recover(rejected: CredentialSnapshot): Promise<CredentialSnapshot>;
  /** 强制刷新，同一实例内的并发调用共享结果。 */
  refresh(): Promise<CredentialSnapshot>;
  /** 永久停用，切换账号前需等待清理完成。 */
  clear(): Promise<void>;
}

type Lifecycle = {
  /** 只分类刷新接口抛出的异常，默认不认定失效。 */
  isExpired?: (error: unknown) => boolean;
  /** 该凭据确认失效后通知一次，主动清理不触发。 */
  onExpired?: () => Awaitable<void>;
};

type TokenOptions<T> = {
  cookie?: false;
  store: CredentialStore<T>;
  refresh: () => Awaitable<T | null>;
  refreshBufferMs?: number;
} & ([T] extends [CredentialToken]
  ? { resolve?: (value: T) => CredentialToken }
  : { resolve: (value: T) => CredentialToken });

export type CredentialOptions<T = CredentialToken> = Lifecycle &
  (
    | TokenOptions<T>
    | {
        cookie: true;
        refresh: () => Awaitable<void | null>;
        clear?: () => Awaitable<void>;
        store?: never;
        resolve?: never;
        refreshBufferMs?: never;
      }
  );

// JWT exp 只作为续期时间提示，不用于校验签名或认定会话失效。
const jwtExpiry = (value: string): number => {
  const parts = value.split('.');
  if (parts.length !== 3) return Infinity;
  try {
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(atob(payload));
    if (Number.isFinite(exp)) return exp * 1000;
  } catch {
    // 不透明 token 或运行环境无 atob。
  }
  return Infinity;
};

const project = (value: unknown) => {
  const detail = typeof value === 'object' && value !== null ? value : undefined;
  const raw = detail && 'token' in detail ? detail.token : value;
  const token = typeof raw === 'string' ? raw.trim() || null : null;
  const date = detail && 'expiresAt' in detail ? detail.expiresAt : undefined;
  let expiresAt = Infinity;
  if (token) {
    if (date == null) expiresAt = jwtExpiry(token);
    else if (date instanceof Date) expiresAt = date.getTime();
    else if (typeof date === 'number' || typeof date === 'string')
      expiresAt = new Date(date).getTime();
  }
  return { token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Infinity };
};

const toCredentialError = (code: CredentialErrorCode, fallback: string, error: unknown) => {
  if (isCredentialError(error, code)) return error;
  return new CredentialError(code, error instanceof Error ? error.message : fallback, {
    cause: error,
  });
};

/** 每次登录创建新实例。首次按需读取，后续由刷新结果更新内存及可选的外部存储。 */
export const createCredential = <T = CredentialToken>(
  options: CredentialOptions<T>
): Credential => {
  if (typeof options.refresh !== 'function') throw new TypeError('A refresh callback is required');
  if (options.cookie) {
    if (options.store || options.resolve || options.refreshBufferMs !== undefined) {
      throw new TypeError(
        'Cookie credentials cannot use a token store, resolver or refresh buffer'
      );
    }
  } else if (typeof options.store?.read !== 'function') {
    throw new TypeError('A credential store with read() is required');
  }
  const buffer = options.refreshBufferMs ?? 0;
  const windowMs = Number.isFinite(buffer) && buffer > 0 ? buffer : 0;
  const resolve = (value: T | null) =>
    project(value != null && options.resolve ? options.resolve(value) : value);
  const issued = new WeakSet<CredentialSnapshot>();
  let current: CredentialSnapshot | undefined;
  let refreshAt = Infinity;
  let loading: Promise<CredentialSnapshot> | undefined;
  let refreshing: Promise<CredentialSnapshot> | undefined;
  let writing: Promise<void> | undefined;
  let clearing: Promise<void> | undefined;
  let invokingRefresh = false;
  const ownRecursiveErrors = new WeakSet<object>();

  const assertActive = () => {
    if (clearing) throw new CredentialError('cleared', 'Credential cleared');
    if (invokingRefresh) {
      const error = new CredentialError('recursive', 'Recursive credential refresh');
      ownRecursiveErrors.add(error);
      throw error;
    }
  };

  const publish = ({ token, expiresAt }: ReturnType<typeof project>, version: number) => {
    assertActive();
    const threshold = expiresAt - windowMs;
    // 新值本身已落入窗口时，本轮只按实际过期时间续期，避免连续读取不断刷新。
    const now = Date.now();
    // 刷新响应若在本机时钟下已经过期，交给服务端 401 驱动恢复，避免每次读取都主动刷新。
    refreshAt =
      version > 0 && expiresAt <= now
        ? Infinity
        : version > 0 && threshold <= now
          ? expiresAt
          : threshold;
    current = Object.freeze({ token, version });
    issued.add(current);
    return current;
  };

  // 立即停用；仅等待已开始的存储写操作，不等待网络请求。
  const clear = () =>
    (clearing ??= Promise.resolve().then(async () => {
      // 已作废的写入失败由 refresh 透传，不影响清理结果。
      await writing?.catch(() => {});
      current = undefined;
      if (options.cookie) await options.clear?.();
      else await options.store.write?.(null);
    }));

  const expire = async (error: unknown): Promise<never> => {
    assertActive();
    try {
      await clear();
    } finally {
      await options.onExpired?.();
    }
    throw toCredentialError('expired', 'Credential expired', error);
  };

  const invokeRefresh = () => {
    invokingRefresh = true;
    try {
      if (options.cookie) return Promise.resolve(options.refresh()).then(() => null);
      return options.refresh();
    } finally {
      invokingRefresh = false;
    }
  };

  const renew = async () => {
    assertActive();
    let value: T | null;
    try {
      value = await invokeRefresh();
    } catch (error) {
      if (error !== null && typeof error === 'object' && ownRecursiveErrors.has(error)) {
        throw error;
      }
      if (clearing && isCredentialError(error, 'cleared')) {
        throw error;
      }
      if (options.isExpired?.(error)) return expire(error);
      throw toCredentialError('refresh-failed', 'Credential refresh failed', error);
    }
    assertActive();
    let projected: ReturnType<typeof project>;
    try {
      projected = resolve(value);
    } catch (error) {
      throw toCredentialError('refresh-failed', 'Credential refresh failed', error);
    }
    assertActive();
    if (!options.cookie) {
      if (!projected.token) return expire(new CredentialError('expired', 'Credential expired'));
      if (options.store.write) {
        writing = Promise.resolve()
          .then(() => options.store.write!(value))
          .catch((error) => {
            throw toCredentialError('refresh-failed', 'Credential refresh failed', error);
          });
        try {
          await writing;
        } finally {
          writing = undefined;
        }
      }
    }
    return publish(projected, (current?.version ?? 0) + 1);
  };

  const refresh = async () => {
    assertActive();
    return (refreshing ??= Promise.resolve()
      .then(renew)
      .finally(() => {
        refreshing = undefined;
      }));
  };

  const load = async () => {
    const value = options.cookie ? null : await options.store.read();
    assertActive();
    return current ?? publish(resolve(value), 0);
  };

  const getCredential = async () => {
    assertActive();
    if (!current && !refreshing) {
      await (loading ??= load().finally(() => {
        loading = undefined;
      }));
      assertActive();
    }
    if (!refreshing && current && Date.now() < refreshAt) return current;
    return refreshing ?? refresh();
  };

  return {
    get active() {
      return !clearing;
    },
    assertActive,
    clear,
    refresh,
    getCredential,
    async recover(rejected) {
      assertActive();
      if (!issued.has(rejected)) {
        throw new CredentialError('foreign-snapshot', 'Foreign credential snapshot');
      }
      return rejected === current ? refresh() : getCredential();
    },
  };
};

export interface Session<T extends Record<string, Credential> = Record<string, Credential>> {
  readonly credentials: T;
  logout(): Promise<void>;
}

/** 同一凭据可绑定多个服务。退出会等待全部凭据清理结束，若有失败，抛出第一个错误。 */
export const createSession = <T extends Record<string, Credential>>({
  credentials,
}: {
  credentials: T;
}): Session<T> => ({
  credentials,
  async logout() {
    const results = await Promise.allSettled(
      [...new Set(Object.values(credentials))].map(async (c) => c.clear())
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  },
});
