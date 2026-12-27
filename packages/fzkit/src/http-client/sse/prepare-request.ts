import type { Credential, CredentialSnapshot } from '../../session';
import { DEFAULT_AUTH_HEADER } from '../constants';
import { matchesServiceOrigin } from '../utils/origin';
import { formatAccessToken } from '../utils/token';
import type { SseBodyInit, SseHeadersInit, SseOptions } from './types';
import { resolveSseUrl } from './utils';

export interface SsePreparedRequest {
  headers: Headers;
  explicitAuthorization: boolean;
  skipRefresh: boolean;
}

export interface PrepareSseAttemptInput {
  url: string;
  method: 'GET' | 'POST';
  options: SseOptions;
  lastEventId?: string;
  cachedUrl?: string;
  cachedBaseURL?: string;
  updatedSnapshot?: CredentialSnapshot;
  credential?: Credential;
  accessTokenHeaderName?: string;
  accessTokenPrefix?: string;
  baseURL?: string | (() => string | undefined);
  defaultHeaders?: (method: 'GET' | 'POST') => SseHeadersInit;
  resolveUrl?: (url: string, options: SseOptions) => string;
  prepareHeaders?: (
    options: SseOptions,
    url: string,
    lastEventId?: string
  ) => Promise<SsePreparedRequest> | SsePreparedRequest;
  onResolvedUrl?: (url: string) => void;
  isStale: () => boolean;
}

export interface PreparedSseAttempt {
  requestUrl: string;
  activeUrl: string;
  baseURL?: string;
  headers: Headers;
  body: SseBodyInit | null | undefined;
  snapshot?: CredentialSnapshot;
  explicitAuthorization: boolean;
  skipRefresh: boolean;
}

/**
 * 准备单次 SSE 建连所需的目标地址、请求头、凭据快照和序列化请求体。
 * 若在异步等待期间订阅已关闭或被新尝试替代，返回 null。
 */
export async function prepareSseAttempt(
  input: PrepareSseAttemptInput
): Promise<PreparedSseAttempt | null> {
  const { options, method, lastEventId, credential, isStale } = input;

  // 只有鉴权恢复复用被拒的目标，普通重连重新读取动态地址。
  let activeUrl: string;
  let resolvedBaseURL: string | undefined;
  if (input.updatedSnapshot && input.cachedUrl !== undefined) {
    activeUrl = input.cachedUrl;
    resolvedBaseURL = input.cachedBaseURL;
  } else {
    resolvedBaseURL = typeof input.baseURL === 'function' ? input.baseURL() : input.baseURL;
    activeUrl = input.resolveUrl
      ? input.resolveUrl(input.url, options)
      : resolveSseUrl(input.url, resolvedBaseURL);
  }
  input.onResolvedUrl?.(activeUrl);

  const prepared: SsePreparedRequest = input.prepareHeaders
    ? await input.prepareHeaders(options, input.url, lastEventId)
    : {
        headers: new Headers(input.defaultHeaders?.(method)),
        explicitAuthorization: false,
        skipRefresh: false,
      };
  if (isStale()) return null;

  const headers = new Headers(prepared.headers);
  if (!input.prepareHeaders) {
    new Headers(options.headers).forEach((value, name) => headers.set(name, value));
    headers.set('Accept', 'text/event-stream');
    if (lastEventId !== undefined) headers.set('Last-Event-ID', lastEventId);
  }

  let snapshot: CredentialSnapshot | undefined;
  const headerName = input.accessTokenHeaderName ?? DEFAULT_AUTH_HEADER.name;
  const fetchBase = globalThis.document?.baseURI ?? globalThis.location?.href;
  const address = new URL(activeUrl, fetchBase ?? 'http://localhost');
  if (fetchBase) {
    activeUrl = address.href;
    input.onResolvedUrl?.(activeUrl);
  }

  const acceptsSession = matchesServiceOrigin(resolvedBaseURL, activeUrl);
  if (credential && acceptsSession && !prepared.explicitAuthorization && !headers.has(headerName)) {
    credential.assertActive();
    snapshot = input.updatedSnapshot ?? (await credential.getCredential());
    if (isStale()) return null;
    credential.assertActive();
    if (snapshot.token) {
      const prefix = input.accessTokenPrefix ?? DEFAULT_AUTH_HEADER.prefix;
      headers.set(headerName, formatAccessToken(prefix, snapshot.token));
    }
  }
  if (isStale()) return null;

  // json 快捷选项：body 未显式提供时序列化；content-type 由调用方优先
  const jsonBody = options.body == null && options.json !== undefined;
  const body = options.body ?? (jsonBody ? JSON.stringify(options.json) : undefined);
  if (jsonBody && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  return {
    requestUrl: fetchBase ? address.href : activeUrl,
    activeUrl,
    baseURL: resolvedBaseURL,
    headers,
    body,
    snapshot,
    explicitAuthorization: prepared.explicitAuthorization,
    skipRefresh: prepared.skipRefresh,
  };
}
