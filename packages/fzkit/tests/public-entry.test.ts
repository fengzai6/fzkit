import { describe, expect, it } from 'vitest';
import * as rootEntry from '../src';
import * as httpClientEntry from '../src/http-client';
import * as sseEntry from '../src/sse';
import type {
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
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
  SseAuthSession,
  SsePreparedRequest,
  SseUnauthorizedDecision,
} from '../src/sse';

type PublicHttpClientTypes = [
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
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

const ROOT_RUNTIME_EXPORTS = ['createHttpClient'];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'TokenRefreshManager', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];

type PublicSseTypes = [
  CreateSseClientDependencies,
  SseAuthSession,
  SsePreparedRequest,
  SseUnauthorizedDecision,
];

describe('public entries', () => {
  it('根入口只公开 createHttpClient', () => {
    expect(Object.keys(rootEntry).sort()).toEqual(ROOT_RUNTIME_EXPORTS);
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
