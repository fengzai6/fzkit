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
  /** 本次重连前的等待时长（ms），已含服务端 retry: 下限与指数退避 */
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
  onMessage?: (event: SseEvent) => void | Promise<void>;
  onOpen?: (response: Response) => void | Promise<void>;
  /** 仅上报终态错误；可自愈的重试错误改走 onRetry */
  onError?: (error: SseError) => void | Promise<void>;
  /** 每次自动重连前触发（初次连接不触发） */
  onRetry?: (info: SseRetryInfo) => void | Promise<void>;
  onClose?: (reason: SseCloseReason) => void | Promise<void>;
}
