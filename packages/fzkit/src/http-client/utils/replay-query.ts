import type { AxiosAdapter, AxiosRequestConfig } from 'axios';

export function captureQuery(params: unknown, ancestors = new Set<object>()): () => boolean {
  if (params === null || typeof params !== 'object') return () => true;
  if (params instanceof Date) {
    const value = params.getTime();
    return () => Object.is(params.getTime(), value);
  }
  if (typeof URLSearchParams !== 'undefined' && params instanceof URLSearchParams) {
    const value = params.toString();
    return () => params.toString() === value;
  }
  if (ancestors.has(params)) return () => false;
  ancestors.add(params);
  const keys = Object.keys(params);
  const fields = keys.map((key) => {
    const property = Object.getOwnPropertyDescriptor(params, key);
    if (!property || !('value' in property)) return () => false;
    const value: unknown = property.value;
    const unchanged = captureQuery(value, ancestors);
    return () => Object.is(Reflect.get(params, key), value) && unchanged();
  });
  ancestors.delete(params);
  return () => {
    const current = Object.keys(params);
    return (
      current.length === keys.length &&
      fields.every((check, index) => current[index] === keys[index] && check())
    );
  };
}

export function createReplaySender(send: AxiosAdapter, config: AxiosRequestConfig): AxiosAdapter {
  const serializer = config.paramsSerializer;
  const serialize = typeof serializer === 'function' ? serializer : serializer?.serialize;
  if (!serialize || !config.params) return send;
  let query: string | undefined;
  return async (request) => {
    const original = request.paramsSerializer;
    const memoized: typeof request.paramsSerializer = {
      ...(typeof serializer === 'object' ? serializer : {}),
      serialize: (params, options) => (query ??= serialize(params, options)),
    };
    request.paramsSerializer = memoized;
    try {
      return await send(request);
    } finally {
      if (request.paramsSerializer === memoized) request.paramsSerializer = original;
    }
  };
}
