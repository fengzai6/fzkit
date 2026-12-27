import { describe, expect, it } from 'vitest';
import { DedupeManager } from '../../src/http-client/dedupe-manager';

describe('DedupeManager', () => {
  describe('defaultGenerateKey / stableSerialize', () => {
    it('separates response representations and URL resolution options', () => {
      const manager = new DedupeManager();
      const url = '/items';
      expect(manager.getKey({ url, responseType: 'json' })).not.toBe(
        manager.getKey({ url, responseType: 'arraybuffer' })
      );
      expect(manager.getKey({ url, allowAbsoluteUrls: false })).not.toBe(
        manager.getKey({ url, allowAbsoluteUrls: true })
      );
    });

    it('params 对象键顺序不同时 key 相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        baseURL: '/api',
        url: '/profile',
        params: { b: 2, a: 1 },
      });
      const b = manager.getKey({
        method: 'get',
        baseURL: '/api',
        url: '/profile',
        params: { a: 1, b: 2 },
      });
      expect(a).toBe(b);
    });

    it('URLSearchParams 顺序不同时 key 相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: new URLSearchParams('b=2&a=1'),
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: new URLSearchParams('a=1&b=2'),
      });
      expect(a).toBe(b);
    });

    it('headersProvider 快照键顺序不同时 key 相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey(
        { method: 'get', url: '/profile' },
        { authFingerprint: '__none__', providerHeaders: { 'x-tenant-id': 't1', 'x-region': 'cn' } }
      );
      const b = manager.getKey(
        { method: 'get', url: '/profile' },
        { authFingerprint: '__none__', providerHeaders: { 'x-region': 'cn', 'x-tenant-id': 't1' } }
      );
      expect(a).toBe(b);
    });

    it('Date params 不同值生成不同 key', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { at: new Date('2020-01-01T00:00:00.000Z') },
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { at: new Date('2021-01-01T00:00:00.000Z') },
      });
      expect(a).not.toBe(b);
    });

    it('Date params 相同时间生成相同 key', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { at: new Date('2020-01-01T00:00:00.000Z') },
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { at: new Date('2020-01-01T00:00:00.000Z') },
      });
      expect(a).toBe(b);
    });

    it('循环引用 params 抛出可控错误，不栈溢出', () => {
      const manager = new DedupeManager();
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      expect(() =>
        manager.getKey({
          method: 'get',
          url: '/profile',
          params: cyclic,
        })
      ).toThrow(/circular|循环/i);
    });

    it('自引用 Set params 抛出可控错误，不栈溢出', () => {
      const manager = new DedupeManager();
      const cyclic = new Set<unknown>();
      cyclic.add(cyclic);

      expect(() =>
        manager.getKey({
          method: 'get',
          url: '/profile',
          params: cyclic,
        })
      ).toThrow(/circular|循环/i);
    });

    it('自引用 Map params 抛出可控错误，不栈溢出', () => {
      const manager = new DedupeManager();
      const cyclic = new Map<string, unknown>();
      cyclic.set('self', cyclic);

      expect(() =>
        manager.getKey({
          method: 'get',
          url: '/profile',
          params: cyclic,
        })
      ).toThrow(/circular|循环/i);
    });

    it('Set params 内容不同生成不同 key，顺序不同相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { tags: new Set(['a', 'b']) },
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { tags: new Set(['x', 'y']) },
      });
      const c = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { tags: new Set(['b', 'a']) },
      });
      expect(a).not.toBe(b);
      expect(a).toBe(c);
    });

    it('Map params 内容不同生成不同 key，插入顺序不同相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: {
          filter: new Map([
            ['b', 2],
            ['a', 1],
          ]),
        },
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: {
          filter: new Map([
            ['a', 1],
            ['b', 2],
          ]),
        },
      });
      const c = manager.getKey({
        method: 'get',
        url: '/profile',
        params: {
          filter: new Map([
            ['a', 1],
            ['b', 3],
          ]),
        },
      });
      expect(a).toBe(b);
      expect(a).not.toBe(c);
    });

    it('undefined 字段会被 JSON 丢掉，因此与缺省字段 key 相同', () => {
      const manager = new DedupeManager();
      const a = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { a: 1, b: undefined },
      });
      const b = manager.getKey({
        method: 'get',
        url: '/profile',
        params: { a: 1 },
      });
      expect(a).toBe(b);
    });
  });

  describe('pending lifecycle', () => {
    it('closed entry 不可再 getPending', () => {
      const manager = new DedupeManager();
      let rejectPromise: ((error: unknown) => void) | undefined;
      const promise = new Promise((_, reject) => {
        rejectPromise = reject;
      });
      const controller = new AbortController();
      const entry = {
        promise,
        controller,
        refCount: 0,
        timeouts: [] as number[],
        maxTimeoutMs: 0,
        startedAt: Date.now(),
        closed: false,
      };
      manager.setPending('k', entry);
      manager.retain(entry, 100);
      expect(manager.getPending('k')).toBe(entry);

      manager.release(entry, 100);
      expect(entry.closed).toBe(true);
      expect(manager.getPending('k')).toBeNull();
      rejectPromise?.(new Error('cleanup'));
    });

    it('retain 更长 timeout 会提升 maxTimeoutMs', () => {
      const manager = new DedupeManager();
      const promise = new Promise(() => {});
      const entry = {
        promise,
        controller: new AbortController(),
        refCount: 0,
        timeouts: [] as number[],
        maxTimeoutMs: 0,
        startedAt: Date.now(),
        closed: false,
      };
      manager.setPending('k', entry);
      manager.retain(entry, 30);
      expect(entry.maxTimeoutMs).toBe(30);
      manager.retain(entry, 90);
      expect(entry.maxTimeoutMs).toBe(90);
      manager.release(entry, 90);
      expect(entry.maxTimeoutMs).toBe(30);
      manager.release(entry, 30);
    });
  });
});
