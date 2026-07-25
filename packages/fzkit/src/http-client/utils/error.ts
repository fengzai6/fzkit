/**
 * 错误归一化与 onError 调用辅助。
 *
 * @internal
 */
import axios, { AxiosError } from "axios";
import type { ErrorContext } from "../types/common";
import { cloneDeep } from "./common";

/**
 * 将任意值标准化为 Error 实例。
 */
export const normalizeError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return new Error(error.message);
  }

  try {
    return new Error(JSON.stringify(error));
  } catch {
    return new Error(String(error));
  }
};

/**
 * 分叉错误实例，避免共享 Promise rejection 让多个消费者拿到同一引用。
 */
export const cloneError = (error: unknown): unknown => {
  if (axios.isAxiosError(error)) {
    return new AxiosError(
      error.message,
      error.code,
      error.config,
      error.request,
      error.response
        ? {
            ...error.response,
            data: cloneDeep(error.response.data),
          }
        : undefined,
    );
  }

  if (error instanceof Error) {
    const forked = new Error(error.message);
    forked.name = error.name;
    forked.stack = error.stack;
    if ("cause" in error) {
      (forked as Error & { cause?: unknown }).cause = (
        error as Error & { cause?: unknown }
      ).cause;
    }

    // 保留 onError 替换错误上的自定义字段（如 code/meta）
    for (const key of Object.keys(error)) {
      if (key === "name" || key === "message" || key === "stack" || key === "cause") {
        continue;
      }
      try {
        (forked as Error & Record<string, unknown>)[key] = (
          error as Error & Record<string, unknown>
        )[key];
      } catch {
        // ignore non-writable properties
      }
    }

    return forked;
  }

  return error;
};

/**
 * 调用错误回调，返回最终错误。
 */
export const invokeOnError = async (
  error: Error,
  context: ErrorContext,
  onError?: (
    error: Error,
    context: ErrorContext,
  ) => Error | void | Promise<Error | void>,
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
