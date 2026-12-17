import { AxiosHeaders, type AxiosRequestConfig, type InternalAxiosRequestConfig } from 'axios';
import type { AuthReplayPolicy } from '../types/http-client-options';

const READ_METHODS = ['get', 'head', 'options'];

export function captureReplayGuard(config: InternalAxiosRequestConfig, header: string) {
  const { data, url, baseURL } = config;
  const method = config.method?.toLowerCase();
  const identity = config.headers.get(header);
  return () =>
    !config.auth &&
    config.method?.toLowerCase() === method &&
    config.url === url &&
    config.baseURL === baseURL &&
    config.data === data &&
    AxiosHeaders.from(config.headers).get(header) === identity;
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

export function isBodylessRead({ method, data }: AxiosRequestConfig) {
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

export function allowsAuthReplay(config: AxiosRequestConfig, policy?: AuthReplayPolicy) {
  return policy?.shouldReplay === undefined || policy.shouldReplay(config) === true;
}
