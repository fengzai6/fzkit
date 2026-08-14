import { SseError } from './types';

export const resolveSseUrl = (url: string, baseURL?: string): string => {
  if (!baseURL) {
    return url;
  }
  return new URL(url, baseURL).toString();
};

export const createSseHeaders = (input: {
  defaultHeaders?: HeadersInit;
  optionHeaders?: HeadersInit;
  providerHeaders?: HeadersInit;
  authorization?: { name: string; value: string };
  lastEventId?: string;
}): Headers => {
  const headers = new Headers(input.defaultHeaders);
  headers.set('Last-Event-ID', '');
  headers.delete('Last-Event-ID');
  new Headers(input.optionHeaders).forEach((value, name) => {
    if (name.toLowerCase() !== 'last-event-id') {
      headers.set(name, value);
    }
  });
  new Headers(input.providerHeaders).forEach((value, name) => headers.set(name, value));
  if (input.authorization) {
    headers.set(input.authorization.name, input.authorization.value);
  }
  // SSE 必须强制 Accept，避免被 Axios 默认 application/json 挡住
  headers.set('Accept', 'text/event-stream');
  if (input.lastEventId !== undefined) {
    headers.set('Last-Event-ID', input.lastEventId);
  }
  return headers;
};

export const isReplayableBody = (body: BodyInit | null | undefined): boolean => {
  return !(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream);
};

export const assertReplayableBody = (
  body: BodyInit | null | undefined,
  reconnect: boolean
): void => {
  if (reconnect && !isReplayableBody(body)) {
    throw new SseError('SSE reconnect requires a replayable request body');
  }
};

export const getReconnectDelay = (retryCount: number): number => {
  return Math.min(1000 * 2 ** retryCount, 30000);
};

export const createSseError = (
  message: string,
  options: { cause?: unknown; status?: number } = {}
): SseError => new SseError(message, options);
