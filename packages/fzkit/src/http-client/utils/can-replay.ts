import {
  AxiosHeaders,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import type { AuthReplayPolicy } from '../types/http-client-options';
import { createCanceledError, isCanceled } from './common';
import { captureQuery } from './replay-query';

const READ_METHODS = ['get', 'head', 'options'];

export function captureReplayGuard(
  config: InternalAxiosRequestConfig,
  header: string,
  policy?: AuthReplayPolicy
) {
  const { data, url, baseURL, allowAbsoluteUrls, params, paramsSerializer } = config;
  const queryUnchanged = policy && captureQuery(params);
  const method = config.method?.toLowerCase();
  const identity = config.headers.get(header);
  return () => {
    try {
      return (
        !config.auth &&
        config.method?.toLowerCase() === method &&
        config.url === url &&
        config.baseURL === baseURL &&
        config.allowAbsoluteUrls === allowAbsoluteUrls &&
        (!queryUnchanged ||
          (config.params === params &&
            config.paramsSerializer === paramsSerializer &&
            queryUnchanged())) &&
        config.data === data &&
        AxiosHeaders.from(config.headers).get(header) === identity
      );
    } catch {
      return false;
    }
  };
}

function reusableBody(data: unknown): boolean {
  if (data == null || typeof data === 'string') return true;
  if (typeof data !== 'object' || 'pipe' in data || 'getReader' in data) return false;
  return (
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    (typeof Blob !== 'undefined' && data instanceof Blob) ||
    (typeof FormData !== 'undefined' && data instanceof FormData)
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
