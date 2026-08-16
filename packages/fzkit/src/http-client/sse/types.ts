export type SseFetch = typeof fetch;

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

export type SseCloseReason = 'manual' | 'signal' | 'error' | 'reconnect-disabled' | 'max-retries';

export type SseRetryReason = 'error' | 'eof' | 'idle' | 'transient';

export interface SseRetryInfo {
  /** 连续失败次数（收到消息后归零），从 1 起 */
  attempt: number;
  /** 本次重连前的等待时长（ms）：eof/idle 优先服务端 retry: 提示，error/transient 走指数退避 */
  delayMs: number;
  reason: SseRetryReason;
}

export class SseError extends Error {
  readonly status?: number;

  constructor(message: string, options: { cause?: unknown; status?: number } = {}) {
    super(message, { cause: options.cause });
    this.name = 'SseError';
    this.status = options.status;
  }
}

export interface SseSubscription {
  close(): void;
  /** 当前已确认的 Last-Event-ID（服务端事件 id，或 options.lastEventId 播种值） */
  readonly lastEventId: string | undefined;
}

export interface SseOptions {
  method?: 'GET' | 'POST';
  body?: BodyInit | null;
  headers?: HeadersInit;
  credentials?: RequestCredentials;
  cache?: RequestCache;
  redirect?: RequestRedirect;
  mode?: RequestMode;
  referrer?: string;
  referrerPolicy?: ReferrerPolicy;
  integrity?: string;
  keepalive?: boolean;
  signal?: AbortSignal | null;
  fetch?: SseFetch;
  reconnect?: boolean;
  maxRetries?: number;
  /** 初始 Last-Event-ID 播种，用于断点续传 */
  lastEventId?: string;
  /** 空闲超时（ms）。默认关闭；任何字节到达都会重置计时，超时视为连接已死并触发重连 */
  idleTimeoutMs?: number;
  /**
   * 每条消息的事件处理器（返回 Promise 时不阻塞流读取，也不保证按序完成）。
   * 处理器出错（同步 throw 或异步 rejection）经 onError 上报，但不会终止订阅。
   */
  onMessage?: (event: SseEvent) => void | Promise<void>;
  /**
   * 建连成功后、读取流之前调用，并等待其完成。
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
