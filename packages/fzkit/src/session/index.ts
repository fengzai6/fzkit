type Awaitable<T> = T | Promise<T>;

/** expiresAt 为毫秒时间戳、Date 或可解析的日期字符串。普通字符串尝试读取 JWT exp。 */
export type CredentialToken = string | null | { token: string; expiresAt: Date | string | number };

export interface CredentialSnapshot {
  /** 纯 Cookie 或没有初始令牌时为 null。 */
  readonly token: string | null;
  /** 在当前凭据实例内每成功刷新一次加一，即使令牌内容相同。 */
  readonly version: number;
}

export interface Credential {
  /** 首次读取存储，后续复用内存快照，已知过期时参与刷新。 */
  getCredential(): Promise<CredentialSnapshot>;
  /** 传回该实例签发的原始快照，不要复制或序列化。 */
  recover(rejected: CredentialSnapshot): Promise<CredentialSnapshot>;
  /** 强制刷新，同一实例内的并发调用共享结果。 */
  refresh(): Promise<CredentialSnapshot>;
  /** 永久停用，切换账号前需等待清理完成。 */
  clear(): Promise<void>;
}

export type CredentialOptions = {
  /** 缺省时用 setToken(null) 清除外部存储。 */
  clearToken?: () => Awaitable<void>;
  /** 只分类刷新接口抛出的异常，默认不认定失效。 */
  isExpired?: (error: unknown) => boolean;
  /** 该凭据确认失效后通知一次，主动清理不触发。 */
  onExpired?: () => Awaitable<void>;
} & (
  | {
      cookie?: false;
      getToken: () => Awaitable<CredentialToken>;
      /** 使用独立请求，不要回调当前凭据。返回 null 表示确认失效。 */
      refresh: () => Awaitable<CredentialToken>;
      setToken?: (token: string | null) => Awaitable<void>;
    }
  /** Cookie 由浏览器管理，续期成功无需返回 token。 */
  | { cookie: true; refresh: () => Awaitable<void | null> }
);

// JWT exp 只作为续期时间提示，不用于校验签名或认定会话失效。
const expiry = (value: CredentialToken): number => {
  if (!value) return Infinity;
  if (typeof value !== 'string') {
    const date = value.expiresAt;
    return date instanceof Date ? date.getTime() : new Date(date).getTime();
  }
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

const tokenOf = (value: CredentialToken) =>
  (typeof value === 'string' ? value : value?.token) || null;

/** 每次登录创建新实例。首次按需读取，后续由刷新结果更新内存及可选的外部存储。 */
export const createCredential = (options: CredentialOptions): Credential => {
  const issued = new WeakSet<CredentialSnapshot>();
  let current: CredentialSnapshot | undefined;
  let expiresAt = Infinity;
  let loading: Promise<CredentialSnapshot> | undefined;
  let refreshing: Promise<CredentialSnapshot> | undefined;
  let writing: Promise<void> | undefined;
  let clearing: Promise<void> | undefined;
  let invokingRefresh = false;

  const checkActive = () => {
    if (clearing) throw new Error('Credential cleared');
    if (invokingRefresh) throw new Error('Recursive credential refresh');
  };

  const publish = (value: CredentialToken, version: number) => {
    checkActive();
    const token = tokenOf(value);
    expiresAt = token ? expiry(value) : Infinity;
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
      if (options.clearToken) await options.clearToken();
      else if (!options.cookie) await options.setToken?.(null);
    }));

  const expire = async (error: unknown): Promise<never> => {
    checkActive();
    try {
      await clear();
    } finally {
      await options.onExpired?.();
    }
    throw error;
  };

  const invokeRefresh = () => {
    invokingRefresh = true;
    try {
      return options.refresh();
    } finally {
      invokingRefresh = false;
    }
  };

  const renew = async () => {
    checkActive();
    let value: CredentialToken;
    try {
      const result = await invokeRefresh();
      value = options.cookie ? null : (result ?? null);
    } catch (error) {
      if (options.isExpired?.(error)) return expire(error);
      throw error;
    }
    checkActive();
    if (!options.cookie) {
      const token = tokenOf(value);
      if (!token) return expire(new Error('Credential expired'));
      if (options.setToken) {
        writing = Promise.resolve(options.setToken(token));
        try {
          await writing;
        } finally {
          writing = undefined;
        }
      }
    }
    return publish(value, (current?.version ?? 0) + 1);
  };

  const refresh = async () => {
    checkActive();
    return (refreshing ??= Promise.resolve()
      .then(renew)
      .finally(() => {
        refreshing = undefined;
      }));
  };

  const load = async () => {
    const value = options.cookie ? null : await options.getToken();
    checkActive();
    return current ?? publish(value, 0);
  };

  const getCredential = async () => {
    checkActive();
    if (!current && !refreshing) {
      await (loading ??= load().finally(() => {
        loading = undefined;
      }));
      checkActive();
    }
    if (refreshing) return refreshing;
    if (!current || Date.now() >= expiresAt) return refresh();
    return current;
  };

  return {
    clear,
    refresh,
    getCredential,
    async recover(rejected) {
      checkActive();
      if (!issued.has(rejected)) throw new Error('Foreign credential snapshot');
      return rejected === current ? refresh() : getCredential();
    },
  };
};

/** 同一凭据可绑定多个服务。退出会等待全部凭据清理结束，若有失败，抛出第一个错误。 */
export const createSession = <T extends Record<string, Credential>>({
  credentials,
}: {
  credentials: T;
}) => ({
  credentials,
  async logout() {
    const results = await Promise.allSettled(
      [...new Set(Object.values(credentials))].map(async (c) => c.clear())
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  },
});
