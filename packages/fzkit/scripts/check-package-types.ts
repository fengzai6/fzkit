import axios from 'axios';
import { attachAxiosSession } from 'fzkit/axios';
import { createCredential } from 'fzkit/session';
import { createSseClient, type SseSubscription } from 'fzkit/sse';
import { createHttpClient } from 'fzkit';
import {
  TokenRefreshManager,
  type AccessTokenDetail,
  type AccessTokenResult,
  type BusinessResponseResult,
  type DedupePolicy,
  type ErrorContext,
  type ErrorMessages,
  type FzkitAxiosRequestConfig,
  type FzkitInterceptedRequestConfig,
  type HttpClientInstance,
  type HttpClientOptions,
  type RequestDedupePolicy,
  type RetryPolicy,
} from 'fzkit/http-client';

type PublicHttpClientTypes = [
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
  FzkitAxiosRequestConfig,
  FzkitInterceptedRequestConfig,
  HttpClientInstance,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
];

const rootFactory: typeof createHttpClient = createHttpClient;
const refreshManager = new TokenRefreshManager();
const publicTypes: PublicHttpClientTypes | undefined = undefined;

const instance: HttpClientInstance = createHttpClient({
  axiosConfig: {},
  getAccessToken: () => 'token',
});
const requestConfig: FzkitAxiosRequestConfig = {
  url: '/x',
  dedupePolicy: { enabled: true },
};

void rootFactory;
void refreshManager;
void publicTypes;
void instance;
void requestConfig;

const credential = createCredential({ getToken: () => 'token', refresh: () => 'new' });
const shared: HttpClientInstance = createHttpClient({ credential });
const detach: () => void = attachAxiosSession(axios.create(), credential);
const subscribe = createSseClient({ credential });
const stream: SseSubscription = subscribe('/events', { onMessage() {} });
void shared;
void detach;
void stream;

const mixed = { credential, axiosConfig: {}, getAccessToken: () => 'old' };
// @ts-expect-error 即使旧配置字段齐全，也不能把带凭据的变量当成旧模式
createHttpClient(mixed);
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, onAuthFailure: () => {} });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshBufferMs: 0 });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshFailureCodes: [401] });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, isRefreshFailure: () => true });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, errorMessages: {} });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, getAccessToken: () => null });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshAccessToken: () => null });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshScopeKey: 'user' });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshCooldownMs: 0 });
// @ts-expect-error credential 模式拒绝旧鉴权配置
createHttpClient({ credential, refreshManager, refreshScopeKey: 'user' });
