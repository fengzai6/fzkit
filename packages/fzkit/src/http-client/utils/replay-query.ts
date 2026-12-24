import type { AxiosRequestConfig } from 'axios';
import { hasNativeBrand } from './common';

// 用方法名筛掉普通对象，再用原生方法核实内部槽，避免读取自定义 getter。
export function queryBrand(value: object) {
  if ('getTime' in value && hasNativeBrand(() => Date.prototype.getTime.call(value))) return 'Date';
  if (
    'clear' in value &&
    'get' in value &&
    hasNativeBrand(() => Map.prototype.has.call(value, undefined))
  )
    return 'Map';
  if ('add' in value && hasNativeBrand(() => Set.prototype.has.call(value, undefined)))
    return 'Set';
  if (
    typeof URLSearchParams !== 'undefined' &&
    'append' in value &&
    hasNativeBrand(() => URLSearchParams.prototype.has.call(value, ''))
  )
    return 'URLSearchParams';
}

export function captureQuery(params: unknown): () => boolean {
  try {
    return captureValue(params, new Set<object>());
  } catch {
    return () => false;
  }
}

function captureValue(params: unknown, ancestors: Set<object>): () => boolean {
  if (params === null || typeof params !== 'object') return () => true;
  const brand = queryBrand(params);
  if (brand === 'Date') {
    const value = Date.prototype.getTime.call(params);
    return () => Object.is(Date.prototype.getTime.call(params), value);
  }
  if (brand === 'URLSearchParams') {
    const value = URLSearchParams.prototype.toString.call(params);
    return () => URLSearchParams.prototype.toString.call(params) === value;
  }
  if (ancestors.has(params)) return () => false;
  ancestors.add(params);
  if (brand === 'Map' || brand === 'Set') {
    const mapEntries = brand === 'Map';
    const entries = () => {
      const values: unknown[] = [];
      if (mapEntries) {
        Map.prototype.forEach.call(params, (value: unknown, key: unknown) =>
          values.push([key, value])
        );
      } else {
        Set.prototype.forEach.call(params, (value: unknown) => values.push(value));
      }
      return values;
    };
    const values = entries();
    const checks = values.map((entry) => captureValue(entry, ancestors));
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
  return captureFields(params, ancestors, Object.keys);
}

function captureFields(
  params: object,
  ancestors: Set<object>,
  keysOf: (value: object) => PropertyKey[]
) {
  const keys = keysOf(params);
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
        current.enumerable === property.enumerable &&
        Object.is(current.value, value) &&
        unchanged()
      );
    };
  });
  ancestors.delete(params);
  return () => {
    const current = keysOf(params);
    return (
      current.length === keys.length &&
      fields.every((check, index) => current[index] === keys[index] && check())
    );
  };
}

export function captureSerializer(serializer: AxiosRequestConfig['paramsSerializer']) {
  if (!serializer || typeof serializer === 'function') return () => true;
  try {
    // Axios 读取自身的非枚举选项，也允许类原型提供 encode / serialize。
    const checks: Array<() => boolean> = [];
    const seen = new Set<object>();
    let source: object | null = serializer;
    while (source && source !== Object.prototype) {
      if (seen.has(source)) return () => false;
      seen.add(source);
      const owner = source;
      const parent = Object.getPrototypeOf(owner);
      const fields = captureFields(owner, new Set([owner]), Reflect.ownKeys);
      checks.push(() => Object.getPrototypeOf(owner) === parent && fields());
      source = parent;
    }
    return () => checks.every((check) => check());
  } catch {
    return () => false;
  }
}
