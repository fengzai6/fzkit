import { createHttpClient } from "fzkit";
import {
  TokenRefreshManager,
  type AccessTokenDetail,
  type AccessTokenResult,
  type BusinessResponseResult,
  type DedupePolicy,
  type ErrorContext,
  type ErrorMessages,
  type HttpClientOptions,
  type RequestDedupePolicy,
  type RetryPolicy,
} from "fzkit/http-client";

type PublicHttpClientTypes = [
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
];

const rootFactory: typeof createHttpClient = createHttpClient;
const refreshManager = new TokenRefreshManager();
const publicTypes: PublicHttpClientTypes | undefined = undefined;

void rootFactory;
void refreshManager;
void publicTypes;
