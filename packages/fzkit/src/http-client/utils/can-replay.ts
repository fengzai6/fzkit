import {
  AxiosHeaders,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import type { AuthReplayPolicy } from '../types/http-client-options';
import { createCanceledError, hasNativeBrand, isCanceled } from './common';
import { captureQuery, captureSerializer } from './replay-query';

const READ_METHODS = ['get', 'head', 'options'];

export function captureReplayGuard(config: InternalAxiosRequestConfig, header: string) {
  const { auth, data, url, baseURL, allowAbsoluteUrls, params, paramsSerializer } = config;
  const authUsername = auth?.username;
  const authPassword = auth?.password;
  const queryUnchanged = captureQuery(params);
  const serializerUnchanged = captureSerializer(paramsSerializer);
  const method = config.method?.toLowerCase();
  const identity = config.headers.get(header);
  return () => {
    try {
      return (
        config.auth === auth &&
        config.auth?.username === authUsername &&
        config.auth?.password === authPassword &&
        config.method?.toLowerCase() === method &&
        config.url === url &&
        config.baseURL === baseURL &&
        config.allowAbsoluteUrls === allowAbsoluteUrls &&
        config.params === params &&
        config.paramsSerializer === paramsSerializer &&
        serializerUnchanged() &&
        queryUnchanged() &&
        config.data === data &&
        AxiosHeaders.from(config.headers).get(header) === identity
      );
    } catch {
      return false;
    }
  };
}

export interface MemoizedParamsSerializer {
  readonly memoized: NonNullable<AxiosRequestConfig['paramsSerializer']>;
  unchanged(): boolean;
  withMemoized<T>(request: InternalAxiosRequestConfig, run: () => Promise<T>): Promise<T>;
}

/**
 * 为自定义 paramsSerializer 创建请求级记忆化包装，确保重放或重试复用首次生成的查询串，
 * 并检测原配置及临时配置上的序列化器是否被改写。
 */
export function createMemoizedParamsSerializer(
  config: InternalAxiosRequestConfig
): MemoizedParamsSerializer | null {
  const serializer = config.paramsSerializer;
  if (!serializer || !config.params) return null;
  if (!captureSerializer(serializer)()) return null;
  const serialize = typeof serializer === 'function' ? serializer : serializer.serialize;
  if (!serialize) return null;

  let cachedQuery: string | undefined;
  const memoized: NonNullable<AxiosRequestConfig['paramsSerializer']> = {
    ...(typeof serializer === 'object' ? serializer : {}),
    serialize: (params, options) => (cachedQuery ??= serialize(params, options)),
  };
  const memoizedUnchanged = captureSerializer(memoized);

  return {
    memoized,
    unchanged: () => memoizedUnchanged(),
    async withMemoized<T>(request: InternalAxiosRequestConfig, run: () => Promise<T>): Promise<T> {
      const original = request.paramsSerializer;
      request.paramsSerializer = memoized;
      try {
        return await run();
      } finally {
        if (request.paramsSerializer === memoized) request.paramsSerializer = original;
      }
    },
  };
}

export function reusableBody(data: unknown): boolean {
  if (data == null || ['string', 'number', 'boolean'].includes(typeof data)) return true;
  if (typeof data !== 'object' || 'pipe' in data || 'getReader' in data) return false;

  const arrayBufferLength = Object.getOwnPropertyDescriptor(
    ArrayBuffer.prototype,
    'byteLength'
  )?.get;
  const blobSize =
    typeof Blob === 'undefined'
      ? undefined
      : Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get;
  return (
    ArrayBuffer.isView(data) ||
    hasNativeBrand(arrayBufferLength && (() => arrayBufferLength.call(data))) ||
    hasNativeBrand(blobSize && (() => blobSize.call(data))) ||
    hasNativeBrand(
      typeof FormData === 'undefined'
        ? undefined
        : () => Reflect.apply(FormData.prototype.has, data, [''])
    ) ||
    hasNativeBrand(
      typeof URLSearchParams === 'undefined'
        ? undefined
        : () => URLSearchParams.prototype.toString.call(data)
    )
  );
}

function isBodylessRead({ method, data }: AxiosRequestConfig) {
  return data == null && READ_METHODS.includes(method?.toLowerCase() ?? '');
}

export function canReplay(config: AxiosRequestConfig, policy?: AuthReplayPolicy) {
  const methods = policy?.methods;
  if (methods === undefined) return isBodylessRead(config);
  const method = config.method?.toLowerCase();
  if (!method || !reusableBody(config.data)) return false;
  return (
    methods === 'all' ||
    (Array.isArray(methods) &&
      methods.some((item) => typeof item === 'string' && item.toLowerCase() === method))
  );
}

function discardStream(data: unknown) {
  if (!data || typeof data !== 'object') return;
  try {
    if ('getReader' in data && 'cancel' in data && typeof data.cancel === 'function') {
      void Promise.resolve(data.cancel()).catch(() => {});
    } else if ('pipe' in data && 'destroy' in data && typeof data.destroy === 'function') {
      data.destroy();
    }
  } catch {}
}

export function allowsAuthReplay(
  config: InternalAxiosRequestConfig,
  response: AxiosResponse,
  policy?: AuthReplayPolicy
) {
  let keepResponse = false;
  try {
    if (isCanceled(config)) throw createCanceledError(config);
    const allowed = policy?.shouldReplay === undefined || policy.shouldReplay(config) === true;
    if (isCanceled(config)) throw createCanceledError(config);
    keepResponse = !allowed;
    return allowed;
  } finally {
    if (!keepResponse && config.responseType === 'stream') discardStream(response.data);
  }
}
