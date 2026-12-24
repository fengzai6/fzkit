import axios from 'axios';
import { attachAxiosSession } from 'fzkit/axios';
import { createCredential, type CredentialStore, type CredentialOptions } from 'fzkit/session';
import { createSseClient, type SseSubscription } from 'fzkit/sse';
import { createHttpClient } from 'fzkit';
import {
  type AuthReplayPolicy,
  type BusinessResponseResult,
  type DedupePolicy,
  type ErrorContext,
  type FzkitAxiosRequestConfig,
  type FzkitInterceptedRequestConfig,
  type HttpClientInstance,
  type HttpClientOptions,
  type RequestDedupePolicy,
  type RetryPolicy,
} from 'fzkit/http-client';

type PublicHttpClientTypes = [
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  FzkitAxiosRequestConfig,
  FzkitInterceptedRequestConfig,
  HttpClientInstance,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
];

const rootFactory: typeof createHttpClient = createHttpClient;
const publicTypes: PublicHttpClientTypes | undefined = undefined;

const instance: HttpClientInstance = createHttpClient({
  axiosConfig: {},
});
const requestConfig: FzkitAxiosRequestConfig = {
  url: '/x',
  dedupePolicy: { enabled: true },
};

void rootFactory;
void publicTypes;
void instance;
void requestConfig;

type Login = { accessToken: string; expiresAt: number; account: string };
declare const read: () => Promise<Login | null>;
declare const save: (value: Login | null) => void;
const store: CredentialStore<Login> = { read, write: save };
const options: CredentialOptions<Login> = {
  store,
  refresh: read,
  resolve: (value) => ({ token: value.accessToken, expiresAt: value.expiresAt }),
  refreshBufferMs: 60_000,
};
const credential = createCredential({
  store: { read, write: (value) => save(value) },
  refresh: read,
  resolve: (value) => ({ token: value.accessToken, expiresAt: value.expiresAt }),
});
createCredential<Login>(options);
createCredential({ cookie: true, refresh: async () => {} });
const shared: HttpClientInstance = createHttpClient({ credential });
const detach: () => void = attachAxiosSession(axios.create(), credential);
const authReplayPolicy: AuthReplayPolicy = {
  methods: ['GET', 'POST'] as const,
  shouldReplay: ({ url }) => url === '/orders/search',
};
createHttpClient({ credential, authReplayPolicy });
createHttpClient({ credential, authReplayPolicy: { methods: 'all' } });
attachAxiosSession(axios.create(), credential, { authReplayPolicy });
type RequestPolicyKey = Extract<keyof FzkitAxiosRequestConfig, 'authReplayPolicy'>;
true satisfies [RequestPolicyKey] extends [never] ? true : false;
const subscribe = createSseClient({ credential });
const stream: SseSubscription = subscribe('/events', { onMessage() {} });
void shared;
void detach;
void stream;

const legacy = { axiosConfig: {}, getAccessToken: () => 'old' };
const mixed = { credential, ...legacy };
type MustReject<Options> = Options extends HttpClientOptions ? never : true;
true satisfies MustReject<typeof legacy>;
true satisfies MustReject<typeof mixed>;
true satisfies MustReject<{ authReplayPolicy: { methods: 'post' } }>;
true satisfies MustReject<{ authReplayPolicy: { shouldReplay: () => Promise<boolean> } }>;

// @ts-expect-error 自定义业务对象必须提供 resolve
createCredential({ store, refresh: read });
// @ts-expect-error 刷新结果必须与完整业务对象一致
createCredential<Login>({ ...options, refresh: () => 'token' });
// @ts-expect-error 纯 Cookie 不接受提前刷新窗口
createCredential({ cookie: true, refresh: () => null, refreshBufferMs: 10 });
// @ts-expect-error 传输快照不暴露业务字段
void credential.getCredential().then((value) => value.account);
// @ts-expect-error 旧凭据回调不再是公开配置
createCredential({ getToken: () => 'token', refresh: () => 'new' });
// @ts-expect-error 无凭据客户端也不接受旧配置
createHttpClient({ axiosConfig: {}, getAccessToken: () => 'old' });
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
createHttpClient({ credential, refreshManager: {} });
