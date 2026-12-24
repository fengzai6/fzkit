import { describe, expect, it } from 'vitest';
import * as rootEntry from '../src';
import * as httpClientEntry from '../src/http-client';
import * as sseEntry from '../src/sse';
import * as axiosEntry from '../src/axios';
import * as sessionEntry from '../src/session';
import type { AuthReplayPolicy as AxiosAuthReplayPolicy } from '../src/axios';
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
import type { CreateSseClientDependencies, SsePreparedRequest } from '../src/sse';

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

const ROOT_RUNTIME_EXPORTS = ['createHttpClient'];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];

type PublicSseTypes = [CreateSseClientDependencies, SsePreparedRequest];

describe('public entries', () => {
  it('preserves session and Axios public exports and their replay policy type', () => {
    expect(Object.keys(sessionEntry).sort()).toEqual(['createCredential', 'createSession']);
    expect(Object.keys(axiosEntry).sort()).toEqual(['attachAxiosSession']);
    const policy: AuthReplayPolicy = { methods: ['get'] };
    const adapterPolicy: AxiosAuthReplayPolicy = policy;
    expect(adapterPolicy.methods).toEqual(['get']);
  });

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
