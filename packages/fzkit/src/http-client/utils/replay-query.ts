import type { AxiosAdapter, AxiosRequestConfig } from 'axios';

export function captureQuery(params: unknown): () => boolean {
  try {
    return captureValue(params, new Set<object>());
  } catch {
    return () => false;
  }
}

function captureValue(params: unknown, ancestors: Set<object>): () => boolean {
  if (params === null || typeof params !== 'object') return () => true;
  if (params instanceof Date) {
    const value = Date.prototype.getTime.call(params);
    return () => Object.is(Date.prototype.getTime.call(params), value);
  }
  if (typeof URLSearchParams !== 'undefined' && params instanceof URLSearchParams) {
    const value = URLSearchParams.prototype.toString.call(params);
    return () => URLSearchParams.prototype.toString.call(params) === value;
  }
  if (ancestors.has(params)) return () => false;
  ancestors.add(params);
  if (params instanceof Map || params instanceof Set) {
    const collection = params as Map<unknown, unknown> | Set<unknown>;
    const entries = () => {
      const values: unknown[] = [];
      if (collection instanceof Map) {
        Map.prototype.forEach.call(collection, (value: unknown, key: unknown) =>
          values.push([key, value])
        );
      } else {
        Set.prototype.forEach.call(collection, (value: unknown) => values.push(value));
      }
      return values;
    };
    const values = entries();
    const checks = values.map((entry) => captureValue(entry, ancestors));
    const mapEntries = params instanceof Map;
    ancestors.delete(params);
    return () => {
      const current = entries();
      return (
        current.length === values.length &&
        values.every((entry, index) => {
          const candidate = current[index];
          return (
            (mapEntries
              ? Array.isArray(entry) &&
                Array.isArray(candidate) &&
                Object.is(entry[0], candidate[0]) &&
                Object.is(entry[1], candidate[1])
              : Object.is(entry, candidate)) && checks[index]()
          );
        })
      );
    };
  }
  const keys = Object.keys(params);
  const fields = keys.map((key) => {
    const property = Object.getOwnPropertyDescriptor(params, key);
    if (!property || !('value' in property)) return () => false;
    const value: unknown = property.value;
    const unchanged = captureValue(value, ancestors);
    return () => {
      const current = Object.getOwnPropertyDescriptor(params, key);
      return (
        current !== undefined &&
        'value' in current &&
        Object.is(current.value, value) &&
        unchanged()
      );
    };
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
