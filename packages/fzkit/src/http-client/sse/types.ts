export type SseFetch = typeof fetch;

/**
 * 等效于 fetch 的 RequestInit。字段类型一律从 `SseFetch` 结构化提取，
 * 而不是直接引用 DOM 全局别名（HeadersInit / BodyInit / RequestMode 等）：
 * 浏览器消费者解析为 DOM 类型，纯 Node（@types/node / undici）消费者解析为
 * 对应类型，`fzkit/sse` 的声明文件因此不要求消费者开启 `lib: ["dom"]`。
 */
type SseRequestInit = NonNullable<Parameters<SseFetch>[1]>;

/** 等效于 RequestInit['body']，随消费者环境的 fetch 类型解析 */
export type SseBodyInit = SseRequestInit['body'];
/** 等效于 RequestInit['headers'] */
export type SseHeadersInit = SseRequestInit['headers'];
/** 等效于 RequestInit['credentials'] */
export type SseCredentials = SseRequestInit['credentials'];
/** 等效于 RequestInit['cache'] */
export type SseRequestCache = SseRequestInit['cache'];
/** 等效于 RequestInit['redirect'] */
export type SseRequestRedirect = SseRequestInit['redirect'];
/** 等效于 RequestInit['mode'] */
export type SseRequestMode = SseRequestInit['mode'];
/** 等效于 RequestInit['referrerPolicy'] */
export type SseReferrerPolicy = SseRequestInit['referrerPolicy'];

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

export type SseCloseReason = 'manual' | 'signal' | 'error' | 'reconnect-disabled' | 'max-retries';

/** 订阅生命周期状态（connecting / open / retrying / closed） */
export type SseState = 'connecting' | 'open' | 'retrying' | 'closed';

export type SseRetryReason = 'error' | 'eof' | 'idle' | 'transient';

export interface SseRetryInfo {
  /** 连续失败次数（收到消息后归零），从 1 起 */
  attempt: number;
  /** 本次重连前的等待时长（ms）：默认 eof/idle 优先服务端 retry: 提示、error/transient 走指数退避，可由 retryDelay 定制 */
  delayMs: number;
  reason: SseRetryReason;
}

export class SseError extends Error {
  readonly status?: number;
  /** 出错的最终请求地址（已含 baseURL 解析与 params 序列化，若可得） */
  readonly url?: string;

  constructor(message: string, options: { cause?: unknown; status?: number; url?: string } = {}) {
    super(message, { cause: options.cause });
    this.name = 'SseError';
    this.status = options.status;
    this.url = options.url;
  }
}

export interface SseSubscription {
  close(): void;
  /** 当前已确认的 Last-Event-ID（服务端事件 id，或 options.lastEventId 播种值） */
  readonly lastEventId: string | undefined;
  /** 订阅生命周期状态，可用于连接状态指示（如 UI spinner） */
  readonly state: SseState;
}

export interface SseOptions {
  method?: 'GET' | 'POST';
  /** 走 fetch 原生语义（不经过 axios 转换链）；对象请改用 json 快捷选项 */
  body?: SseBodyInit | null;
  /**
   * 快捷 JSON 请求体：自动 JSON.stringify 作为 body，并在调用方未显式提供
   * content-type 时默认补 `application/json`。显式 body 优先于 json。
   */
  json?: unknown;
  headers?: SseHeadersInit;
  credentials?: SseCredentials;
  cache?: SseRequestCache;
  redirect?: SseRequestRedirect;
  mode?: SseRequestMode;
  referrer?: SseRequestInit['referrer'];
  referrerPolicy?: SseReferrerPolicy;
  integrity?: SseRequestInit['integrity'];
  keepalive?: SseRequestInit['keepalive'];
  signal?: AbortSignal | null;
  fetch?: SseFetch;
  /** 默认重连；绑定 credential 的 POST 默认不重连，以免再次提交任务。 */
  reconnect?: boolean;
  maxRetries?: number;
  /** 初始 Last-Event-ID 播种，用于断点续传 */
  lastEventId?: string;
  /** 空闲超时（ms）。默认关闭；任何字节到达都会重置计时，超时视为连接已死并触发重连 */
  idleTimeoutMs?: number;
  /**
   * 建连超时（ms）。默认关闭；从发起请求到收到响应头之间的上限，
   * 超时视为可恢复错误并触发重连（区别于 open 后的 idleTimeoutMs）。
   * 注意：仅覆盖 fetch 阶段；prepareHeaders / 主动 refresh 等鉴权准备耗时
   * 不受此超时约束（用户回调无法被中断）。
   */
  connectTimeoutMs?: number;
  /**
   * 自定义重连延迟（ms）。缺省为指数退避（1s ~ 30s），
   * eof/idle 时优先服务端 retry: 提示、error/transient 只用退避。
   * attempt 为 1-based 连续失败次数，与 onRetry 的 attempt 一致；
   * 返回非有限数 / 非正数按 0 处理；抛错视为订阅终态失败（onError + 关闭）。
   */
  retryDelay?: (info: {
    attempt: number;
    reason: SseRetryReason;
    serverRetryMs?: number;
  }) => number;
  /**
   * 串行消费模式（默认 false）：前一条 onMessage 返回的 Promise 完成前不处理下一条，
   * 流读取暂停形成背压；处理器错误仍只上报 onError、不中断流。
   * 默认模式下异步处理器 fire-and-forget，不保证按序完成。
   */
  sequentialMessages?: boolean;
  /**
   * 查询参数。仅经 `http.sse()` 生效（按 axios 序列化语义拼进最终 URL，
   * 与 `http.get` 同端点规则）；独立 `createSseClient` 需通过 `resolveUrl` 依赖自行处理。
   */
  params?: Record<string, unknown>;
  /**
   * 每条消息的事件处理器（返回 Promise 时不阻塞流读取，也不保证按序完成）。
   * 处理器出错（同步 throw 或异步 rejection）经 onError 上报，但不会终止订阅。
   */
  onMessage?: (event: SseEvent) => void | Promise<void>;
  /**
   * 建连成功后、读取流之前调用，并等待其完成。
   * 注意：该 Response 的 body 已由订阅内部接管，请勿在 onOpen 中消费
   * （response.json() / text() 等会破坏流）。
   * 处理器出错（同步 throw 或异步 rejection）视为建连失败：上报 onError 并终态关闭。
   */
  onOpen?: (response: Response) => void | Promise<void>;
  /**
   * 上报终态错误与消息处理器错误：
   * - 终态错误后必然伴随 onClose；
   * - onMessage 处理器出错（同步 throw 或异步 rejection）只上报、不中断流。
   */
  onError?: (error: SseError) => void | Promise<void>;
  /** 每次自动重连前触发（初次连接不触发）；通知型回调，内部异常被忽略 */
  onRetry?: (info: SseRetryInfo) => void | Promise<void>;
  /** 订阅终态关闭时触发一次；通知型回调，内部异常被忽略 */
  onClose?: (reason: SseCloseReason) => void | Promise<void>;
}
