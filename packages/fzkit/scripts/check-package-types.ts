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
