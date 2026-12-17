import { describe, expect, it, vi } from 'vitest';
import { normalizeError, invokeOnError, cloneError } from '../../src/http-client/utils/error';

describe('normalizeError', () => {
  it('Error 实例直接返回', () => {
    const error = new Error('test');
    expect(normalizeError(error)).toBe(error);
  });

  it('具有 message 属性的对象 → 构造 Error', () => {
    const result = normalizeError({ message: 'from object' });
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('from object');
  });

  it('可序列化值 → JSON.stringify 结果作为 message', () => {
    expect(normalizeError({ code: 1 }).message).toBe('{"code":1}');
    expect(normalizeError('string error').message).toBe('"string error"');
    expect(normalizeError(42).message).toBe('42');
    expect(normalizeError(null).message).toBe('null');
    expect(normalizeError(undefined).message).toBe('');
  });

  it('循环引用对象 → String(error) 作为降级', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const result = normalizeError(circular);
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('[object Object]');
  });
});

describe('invokeOnError', () => {
  const baseError = new Error('original');

  it('未传 onError → 返回原 error', async () => {
    const result = await invokeOnError(baseError, { type: 'request' });
    expect(result).toBe(baseError);
  });

  it('onError 返回 void/undefined → 返回原 error，并透传 context', async () => {
    const onVoid = vi.fn(() => {});
    const onUndefined = vi.fn(() => undefined);

    await expect(invokeOnError(baseError, { type: 'request' }, onVoid)).resolves.toBe(baseError);
    expect(onVoid).toHaveBeenCalledWith(baseError, { type: 'request' });

    await expect(invokeOnError(baseError, { type: 'refresh' }, onUndefined)).resolves.toBe(
      baseError
    );
    expect(onUndefined).toHaveBeenCalledWith(baseError, { type: 'refresh' });
  });

  it('onError 返回新 Error → 替换原 error', async () => {
    const replacement = new Error('replaced');
    const onError = vi.fn(() => replacement);
    const result = await invokeOnError(baseError, { type: 'refresh' }, onError);
    expect(result).toBe(replacement);
  });

  it('onError 抛错 → 返回原 error（降级）', async () => {
    const onError = vi.fn(() => {
      throw new Error('callback failed');
    });
    const result = await invokeOnError(baseError, { type: 'request' }, onError);
    expect(result).toBe(baseError);
  });

  it('onError 异步返回新 Error → 替换原 error', async () => {
    const replacement = new Error('async replaced');
    const onError = vi.fn(async () => replacement);
    const result = await invokeOnError(baseError, { type: 'request' }, onError);
    expect(result).toBe(replacement);
  });

  it('onError 异步抛错 → 返回原 error（降级）', async () => {
    const onError = vi.fn(async () => {
      throw new Error('async callback failed');
    });
    const result = await invokeOnError(baseError, { type: 'request' }, onError);
    expect(result).toBe(baseError);
  });
});

describe('cloneError', () => {
  it('从原始业务异常读取依赖私有字段的标准错误属性', () => {
    class SessionFailure extends Error {
      #reason = new Error('offline');
      get cause() {
        return this.#reason;
      }
      get message() {
        return this.#reason.message;
      }
      get name() {
        return this.#reason.name;
      }
    }
    const original = new SessionFailure();
    const cloned = cloneError(original) as SessionFailure;
    expect(cloned).toBeInstanceOf(SessionFailure);
    expect(cloned.cause).toBe(original.cause);
    expect(cloned.name).toBe(original.name);
    expect(cloned.message).toBe(original.message);
  });

  it('复制 fetch 取消异常后仍能访问 DOMException 的原生属性', () => {
    const original = new DOMException('renewal aborted', 'AbortError');
    const cloned = cloneError(original);
    expect(cloned).not.toBe(original);
    expect(cloned).toBeInstanceOf(DOMException);
    expect(cloned).toMatchObject({ name: 'AbortError', message: 'renewal aborted' });
  });

  it('cloneError 保留自定义属性', () => {
    const original = new Error('mapped') as Error & {
      code?: string;
      meta?: { source: string };
    };
    original.name = 'MappedError';
    original.code = 'MAPPED';
    original.meta = { source: 'onError' };

    const cloned = cloneError(original) as Error & {
      code?: string;
      meta?: { source: string };
    };

    expect(cloned).not.toBe(original);
    expect(cloned.message).toBe('mapped');
    expect(cloned.name).toBe('MappedError');
    expect(cloned.code).toBe('MAPPED');
    expect(cloned.meta).toEqual({ source: 'onError' });
  });
});
