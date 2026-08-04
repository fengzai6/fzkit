export type SseFetch = typeof fetch;

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

export type SseCloseReason =
  | "manual"
  | "signal"
  | "error"
  | "reconnect-disabled"
  | "max-retries";

export class SseError extends Error {
  readonly status?: number;

  constructor(message: string, options: { cause?: unknown; status?: number } = {}) {
    super(message, { cause: options.cause });
    this.name = "SseError";
    this.status = options.status;
  }
}

export interface SseSubscription {
  close(): void;
}

export interface SseOptions {
  method?: "GET" | "POST";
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
  onMessage?: (event: SseEvent) => void | Promise<void>;
  onOpen?: (response: Response) => void | Promise<void>;
  onError?: (error: SseError) => void | Promise<void>;
  onClose?: (reason: SseCloseReason) => void | Promise<void>;
}
