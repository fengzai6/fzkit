/**
 * 错误归一化与 onError 调用辅助。
 *
 * @internal
 */
import axios, { AxiosError } from 'axios';
import { isCredentialError } from '../../session';
import type { ErrorContext } from '../types/common';
import { cloneDeep } from './common';

/**
 * 将任意值标准化为 Error 实例。
 */
export const normalizeError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }

  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return new Error(error.message);
  }

  try {
    return new Error(JSON.stringify(error));
  } catch {
    return new Error(String(error));
  }
};

const cloneErrorInternal = (error: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (error === null || typeof error !== 'object') return error;
  if (seen.has(error)) return seen.get(error);

  const isAxios = axios.isAxiosError(error);
  let forked: Error;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    forked = new DOMException(error.message, error.name);
  } else if (isAxios) {
    forked = new AxiosError(error.message, error.code, error.config, error.request, error.response);
  } else if (error instanceof Error) {
    forked = new Error();
  } else {
    return error;
  }

  seen.set(error, forked);

  const properties: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(error);
  for (const key of ['name', 'message', 'cause', 'stack'] as const) {
    const descriptor = properties[key];
    if (!(key in error) || (descriptor && 'value' in descriptor)) continue;
    properties[key] = {
      value: error[key],
      enumerable: descriptor?.enumerable ?? false,
      writable: true,
      configurable: true,
    };
  }
  if (
    isCredentialError(error) &&
    properties.cause &&
    'value' in properties.cause &&
    properties.cause.value !== undefined
  ) {
    properties.cause = {
      ...properties.cause,
      value: cloneErrorInternal(properties.cause.value, seen),
    };
  }
  if (isAxios && error.response) {
    properties.response = {
      value: { ...error.response, data: cloneDeep(error.response.data) },
      enumerable: true,
      writable: true,
      configurable: true,
    };
  }

  Object.defineProperties(forked, properties);
  // 须在自有属性（含 name/stack）定义完成后再挂载子类原型，
  // 避免 Node 20 V8 重定义 stack 时触发原型 getter 读取未复制的 #private 字段。
  if (error instanceof Error) Object.setPrototypeOf(forked, Object.getPrototypeOf(error));
  return forked;
};

/**
 * 分叉错误实例（含嵌套 cause），避免共享 Promise rejection 让多个消费者拿到同一引用。
 */
export const cloneError = (error: unknown): unknown => cloneErrorInternal(error, new WeakMap());

/**
 * 调用错误回调，返回最终错误。
 */
export const invokeOnError = async (
  error: Error,
  context: ErrorContext,
  onError?: (error: Error, context: ErrorContext) => Error | void | Promise<Error | void>
): Promise<Error> => {
  if (!onError) {
    return error;
  }

  try {
    const result = await onError(error, context);
    return result ? normalizeError(result) : error;
  } catch {
    return error;
  }
};
