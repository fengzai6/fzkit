import { describe, expect, it } from 'vitest';
import * as rootEntry from '../src';
import * as httpClientEntry from '../src/http-client';
import * as sseEntry from '../src/sse';
import * as axiosEntry from '../src/axios';
import * as sessionEntry from '../src/session';
import type {
  AttachAxiosSessionOptions,
  AuthReplayPolicy as AxiosAuthReplayPolicy,
} from '../src/axios';
import type {
  Credential,
  CredentialErrorCode,
  CredentialOptions,
  CredentialSnapshot,
  CredentialStore,
  CredentialToken,
  Session,
  SseBodyInit as RootSseBodyInit,
  SseCredentials as RootSseCredentials,
  SseFetch as RootSseFetch,
  SseHeadersInit as RootSseHeadersInit,
  SseReferrerPolicy as RootSseReferrerPolicy,
  SseRequestCache as RootSseRequestCache,
  SseRequestMode as RootSseRequestMode,
  SseRequestRedirect as RootSseRequestRedirect,
} from '../src';
import type { Session as SessionEntryType } from '../src/session';
import type {
  AuthReplayPolicy,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  HttpClientOptions,
  HttpClientInstance,
  RequestDedupePolicy,
  RetryPolicy,
  SseCloseReason,
  SseError,
  SseEvent,
  SseOptions,
  SseRetryInfo,
  SseRetryReason,
  SseState,
  SseSubscription,
} from '../src/http-client';
import type {
  CreateSseClientDependencies,
  SseBodyInit,
  SseCredentials,
  SseFetch,
  SseHeadersInit,
  SsePreparedRequest,
  SseReferrerPolicy,
  SseRequestCache,
  SseRequestMode,
  SseRequestRedirect,
} from '../src/sse';

type PublicRootTypes = [
  Credential,
  CredentialErrorCode,
  CredentialOptions,
  CredentialSnapshot,
  CredentialStore<string>,
  CredentialToken,
  Session,
  SessionEntryType,
  RootSseBodyInit,
  SseCloseReason,
  RootSseCredentials,
  SseError,
  SseEvent,
  RootSseFetch,
  RootSseHeadersInit,
  SseOptions,
  RootSseReferrerPolicy,
  RootSseRequestCache,
  RootSseRequestMode,
  RootSseRequestRedirect,
  SseRetryInfo,
  SseRetryReason,
  SseState,
  SseSubscription,
];

type PublicHttpClientTypes = [
  AuthReplayPolicy,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  HttpClientOptions,
  HttpClientInstance,
  RequestDedupePolicy,
  RetryPolicy,
  SseCloseReason,
  SseError,
  SseEvent,
  SseOptions,
  SseRetryInfo,
  SseRetryReason,
  SseState,
  SseSubscription,
];

const ROOT_RUNTIME_EXPORTS = [
  'CredentialError',
  'SseError',
  'createCredential',
  'createSession',
  'createSseClient',
  'isCredentialError',
];
const SESSION_RUNTIME_EXPORTS = [
  'CredentialError',
  'createCredential',
  'createSession',
  'isCredentialError',
];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];

type PublicSseTypes = [
  CreateSseClientDependencies,
  SseBodyInit,
  SseCredentials,
  SseFetch,
  SseHeadersInit,
  SsePreparedRequest,
  SseReferrerPolicy,
  SseRequestCache,
  SseRequestMode,
  SseRequestRedirect,
];

describe('public entries', () => {
  it('preserves session and Axios public exports and their option types', () => {
    expect(Object.keys(sessionEntry).sort()).toEqual(SESSION_RUNTIME_EXPORTS);
    expect(Object.keys(axiosEntry).sort()).toEqual(['attachAxiosSession']);
    const policy: AuthReplayPolicy = { methods: ['get'] };
    const adapterPolicy: AxiosAuthReplayPolicy = policy;
    const attachOptions: AttachAxiosSessionOptions = {
      accessTokenHeaderName: 'X-Token',
      accessTokenPrefix: '',
      unauthorizedStatusCode: 403,
      skipRefreshUrls: ['/auth'],
      authReplayPolicy: adapterPolicy,
      shouldRefreshByResponse: () => false,
    };
    expect(attachOptions.authReplayPolicy?.methods).toEqual(['get']);
  });

  it('根入口零 Axios 聚合导出 session 与 sse', () => {
    expect(Object.keys(rootEntry).sort()).toEqual(ROOT_RUNTIME_EXPORTS);
    const rootTypes: PublicRootTypes | undefined = undefined;
    expect(rootTypes).toBeUndefined();
  });

  it('http-client 子路径公开完整运行时 API', () => {
    expect(Object.keys(httpClientEntry).sort()).toEqual(HTTP_CLIENT_RUNTIME_EXPORTS);
  });

  it('sse 子路径公开独立传输层运行时 API', () => {
    expect(Object.keys(sseEntry).sort()).toEqual(SSE_RUNTIME_EXPORTS);
  });

  it('sse 子路径保留装配层公开类型', () => {
    const contract: PublicSseTypes | undefined = undefined;
    expect(contract).toBeUndefined();
  });

  it('http-client 子路径保留公开类型', () => {
    const contract: PublicHttpClientTypes | undefined = undefined;
    expect(contract).toBeUndefined();
  });
});
