import { createParser } from 'eventsource-parser';
import type { SseOptions, SseSubscription } from './types';
import { assertReplayableBody, createSseError, getReconnectDelay, resolveSseUrl } from './utils';

export interface CreateSseClientDependencies {
  fetch?: typeof fetch;
  baseURL?: string | (() => string | undefined);
  defaultCredentials?: RequestCredentials;
  defaultHeaders?: (method: 'GET' | 'POST') => HeadersInit;
  prepareHeaders?: (
    options: SseOptions,
    url: string,
    lastEventId?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  createUnauthorizedHandler?: () => (input: {
    url: string;
    headers: Headers;
    explicitAuthorization: boolean;
    skipRefresh: boolean;
    usedToken: string;
    retriedWithStoreToken: boolean;
    retriedAfterRefresh: boolean;
  }) => Promise<'retry' | 'close' | 'transient'>;
  getUsedToken?: (headers: Headers) => string;
  setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface SsePreparedRequest {
  headers: Headers;
  explicitAuthorization: boolean;
  skipRefresh: boolean;
}

export const createSseClient = (dependencies: CreateSseClientDependencies) => {
  return (url: string, options: SseOptions = {}): SseSubscription => {
    const fetchImplementation = options.fetch ?? dependencies.fetch ?? globalThis.fetch;
    const reconnect = options.reconnect !== false;
    const method = options.method ?? 'GET';

    assertReplayableBody(options.body, reconnect);

    let closed = false;
    let closeCalled = false;
    let activeController: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    let lastEventId: string | undefined;
    let retries = 0;
    let usedToken = '';
    let retriedWithStoreToken = false;
    let retriedAfterRefresh = false;
    let explicitAuthorization = false;
    let skipRefresh = false;

    const onUnauthorized = dependencies.createUnauthorizedHandler?.();

    const close = (
      reason: 'manual' | 'signal' | 'error' | 'reconnect-disabled' | 'max-retries'
    ) => {
      if (closeCalled) return;
      closeCalled = true;
      closed = true;
      activeController?.abort();
      if (timer) (dependencies.clearTimeout ?? clearTimeout)(timer);
      try {
        void options.onClose?.(reason);
      } catch {}
    };

    const abortSubscription = () => close('signal');

    const reportError = (error: unknown, status?: number) => {
      const sseError = createSseError(error instanceof Error ? error.message : String(error), {
        cause: error,
        status,
      });
      try {
        const result = options.onError?.(sseError);
        if (result && typeof result.then === 'function') void result.catch(() => {});
      } catch {}
    };

    const schedule = () => {
      if (closed) return;
      if (!reconnect) return close('reconnect-disabled');
      if (options.maxRetries !== undefined && retries >= options.maxRetries)
        return close('max-retries');
      const delay = getReconnectDelay(retries++);
      timer = (dependencies.setTimeout ?? setTimeout)(() => void connect(), delay);
    };

    const connect = async (): Promise<void> => {
      if (closed) return;
      activeController = new AbortController();

      try {
        const prepared = dependencies.prepareHeaders
          ? await dependencies.prepareHeaders(options, url, lastEventId)
          : {
              headers: new Headers(dependencies.defaultHeaders?.(method)),
              explicitAuthorization: false,
              skipRefresh: false,
            };
        const headers = prepared.headers;
        explicitAuthorization = prepared.explicitAuthorization;
        skipRefresh = prepared.skipRefresh;

        if (!dependencies.prepareHeaders) {
          new Headers(options.headers).forEach((value, name) => headers.set(name, value));
          if (!headers.has('Accept')) headers.set('Accept', 'text/event-stream');
          if (lastEventId !== undefined) headers.set('Last-Event-ID', lastEventId);
        }

        const baseURL =
          typeof dependencies.baseURL === 'function'
            ? dependencies.baseURL()
            : dependencies.baseURL;
        const response = await fetchImplementation(resolveSseUrl(url, baseURL), {
          method,
          body: options.body,
          headers,
          signal: activeController.signal,
          credentials: options.credentials ?? dependencies.defaultCredentials,
          cache: options.cache,
          redirect: options.redirect,
          mode: options.mode,
          referrer: options.referrer,
          referrerPolicy: options.referrerPolicy,
          integrity: options.integrity,
          keepalive: options.keepalive,
        });

        usedToken = dependencies.getUsedToken?.(headers) ?? usedToken;

        if (response.status === 401 && onUnauthorized) {
          const decision = await onUnauthorized({
            url,
            headers,
            explicitAuthorization,
            skipRefresh,
            usedToken,
            retriedWithStoreToken,
            retriedAfterRefresh,
          });
          if (decision === 'retry') {
            retriedWithStoreToken = true;
            return void connect();
          }
          if (decision === 'transient') return schedule();
          return close('error');
        }

        if (!response.ok) {
          reportError(
            new Error(`SSE request failed with status ${response.status}`),
            response.status
          );
          return response.status === 429 || response.status >= 500 ? schedule() : close('error');
        }

        if (
          !response.headers.get('content-type')?.includes('text/event-stream') ||
          !response.body
        ) {
          reportError(new Error('Expected text/event-stream response'));
          return close('error');
        }

        try {
          const result = options.onOpen?.(response);
          if (result && typeof result.then === 'function') void result.catch(() => {});
        } catch (error) {
          reportError(error);
          return close('error');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fatal: unknown;
        const parser = createParser({
          onEvent(event) {
            if (event.id !== undefined) lastEventId = event.id;
            try {
              const result = options.onMessage?.({
                id: event.id,
                event: event.event ?? 'message',
                data: event.data,
              });
              if (result && typeof result.then === 'function') void result.catch(() => {});
              retries = 0;
            } catch (error) {
              fatal = error;
            }
          },
          onError(error) {
            fatal = error;
          },
        });

        while (!closed && !fatal) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }

        if (fatal) {
          reportError(fatal);
          return close('error');
        }

        if (!closed) schedule();
      } catch (error) {
        if (!closed && !(error instanceof DOMException && error.name === 'AbortError')) {
          reportError(error);
          schedule();
        }
      }
    };

    if (options.signal?.aborted) close('signal');
    else {
      options.signal?.addEventListener('abort', abortSubscription, { once: true });
      void connect();
    }

    return { close: () => close('manual') };
  };
};
