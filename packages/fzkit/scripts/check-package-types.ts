import axios from 'axios';
import {
  createCredential,
  createSession,
  CredentialError,
  isCredentialError,
  createSseClient,
  SseError,
  type Credential,
  type CredentialErrorCode,
  type CredentialOptions,
  type CredentialStore,
  type Session,
  type SseBodyInit,
  type SseCredentials,
  type SseFetch,
  type SseHeadersInit,
  type SseReferrerPolicy,
  type SseRequestCache,
  type SseRequestMode,
  type SseRequestRedirect,
  type SseSubscription,
} from 'fzkit';
import type { Session as EntrySession } from 'fzkit/session';
import type {
  SseBodyInit as EntrySseBodyInit,
  SseCredentials as EntrySseCredentials,
  SseFetch as EntrySseFetch,
  SseHeadersInit as EntrySseHeadersInit,
  SseReferrerPolicy as EntrySseReferrerPolicy,
  SseRequestCache as EntrySseRequestCache,
  SseRequestMode as EntrySseRequestMode,
  SseRequestRedirect as EntrySseRequestRedirect,
} from 'fzkit/sse';
import { attachAxiosSession, type AttachAxiosSessionOptions } from 'fzkit/axios';
import {
  createHttpClient,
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

const publicTypes: PublicHttpClientTypes | undefined = undefined;
const instance: HttpClientInstance = createHttpClient({ axiosConfig: {} });
const requestConfig: FzkitAxiosRequestConfig = {
  url: '/x',
  dedupePolicy: { enabled: true },
};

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
const credential: Credential = createCredential({
  store: { read, write: (value) => save(value) },
  refresh: read,
  resolve: (value) => ({ token: value.accessToken, expiresAt: value.expiresAt }),
});
const active: boolean = credential.active;
credential.assertActive();
const code: CredentialErrorCode = 'refresh-failed';
const credError = new CredentialError(code, 'failed');
if (isCredentialError(credError, code)) {
  void credError.code;
}
void active;
createCredential<Login>(options);
createCredential({ cookie: true, refresh: async () => {} });
const session: Session<{ credential: Credential }> = createSession({
  credentials: { credential },
});
const entrySession: EntrySession<{ credential: Credential }> = session;
type SseAuxTypes = [
  SseBodyInit,
  SseCredentials,
  SseFetch,
  SseHeadersInit,
  SseReferrerPolicy,
  SseRequestCache,
  SseRequestMode,
  SseRequestRedirect,
  EntrySseBodyInit,
  EntrySseCredentials,
  EntrySseFetch,
  EntrySseHeadersInit,
  EntrySseReferrerPolicy,
  EntrySseRequestCache,
  EntrySseRequestMode,
  EntrySseRequestRedirect,
];
const sseAuxTypes: SseAuxTypes | undefined = undefined;
void session;
void entrySession;
void sseAuxTypes;

const authReplayPolicy: AuthReplayPolicy = {
  methods: ['GET', 'POST'] as const,
  shouldReplay: ({ url }) => url === '/orders/search',
};
const attachOptions: AttachAxiosSessionOptions = {
  accessTokenHeaderName: 'X-Session-Token',
  accessTokenPrefix: '',
  unauthorizedStatusCode: 403,
  skipRefreshUrls: ['/auth'],
  authReplayPolicy,
  shouldRefreshByResponse: (response) => response.status === 200,
};
const shared: HttpClientInstance = createHttpClient({ credential });
const detach: () => void = attachAxiosSession(axios.create(), credential, attachOptions);
createHttpClient({ credential, authReplayPolicy });
createHttpClient({ credential, authReplayPolicy: { methods: 'all' } });
type RequestPolicyKey = Extract<keyof FzkitAxiosRequestConfig, 'authReplayPolicy'>;
true satisfies [RequestPolicyKey] extends [never] ? true : false;
const subscribe = createSseClient({ credential });
const stream: SseSubscription = subscribe('/events', { onMessage() {} });
void shared;
void detach;
void stream;
void SseError;

type MustReject<Options> = Options extends HttpClientOptions ? never : true;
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
