import { describe, expect, it, vi } from 'vitest';
import { DedupeManager } from '../../src/http-client/dedupe-manager';
import { canReplay } from '../../src/http-client/utils/can-replay';
import { captureQuery } from '../../src/http-client/utils/replay-query';

describe('replay query snapshots', () => {
  it('跨 realm 原生查询值按内容参与合并，并捕捉条目和嵌套变化', async () => {
    const { runInNewContext } = await vi.importActual<{
      runInNewContext(code: string, context: object): unknown;
    }>('node:vm');
    const local = {
      date: new Date(0),
      search: new URLSearchParams('a=1&b=2'),
      map: new Map([
        ['a', { page: 2 }],
        ['b', { page: 1 }],
      ]),
      set: new Set([{ page: 1 }, { page: 2 }]),
    };
    // Node 的 VM 没有全局 URLSearchParams，使用原生构造器与 VM 自己的原型。
    const foreign = runInNewContext(
      `
        class SearchParams {}
        Object.defineProperties(SearchParams.prototype, Object.getOwnPropertyDescriptors(URLSearchParams.prototype));
        ({
          date: new Date(0),
          search: Reflect.construct(URLSearchParams, ['b=2&a=1'], SearchParams),
          map: new Map([['b', { page: 1 }], ['a', { page: 2 }]]),
          set: new Set([{ page: 2 }, { page: 1 }]),
        })
      `,
      { URLSearchParams }
    ) as typeof local;
    const manager = new DedupeManager();
    const key = (params: unknown) => manager.getKey({ url: '/orders', params });
    for (const field of ['date', 'search', 'map', 'set'] as const) {
      expect(foreign[field]).not.toBeInstanceOf(local[field].constructor);
      expect.soft(key(foreign[field])).toBe(key(local[field]));
    }
    for (const mutate of [
      () => foreign.date.setTime(1),
      () => foreign.search.append('c', '3'),
      () => foreign.map.get('b')!.page++,
      () => foreign.map.delete('a'),
      () => [...foreign.set][0].page++,
      () => foreign.set.add({ page: 4 }),
    ]) {
      const unchanged = captureQuery(foreign);
      const before = key(foreign);
      expect(unchanged()).toBe(true);
      mutate();
      expect.soft(unchanged()).toBe(false);
      expect.soft(key(foreign)).not.toBe(before);
    }
  });

  it('核对原生条目时不访问用户定义的类型标签或迭代方法', () => {
    const get = vi.fn(() => 'Set');
    const map = new Map([['a', 1]]);
    Object.defineProperty(map, Symbol.toStringTag, { get });
    Object.defineProperty(map, 'entries', { get });
    const manager = new DedupeManager();
    const unchanged = captureQuery(map);
    expect(manager.getKey({ params: map })).toBe(manager.getKey({ params: new Map([['a', 1]]) }));
    map.set('a', 2);
    expect(unchanged()).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it('tracks ordered map and set values and nested data', () => {
    const value = { page: 1 };
    const map = new Map([['key', value]]);
    const set = new Set(['first', 'second']);
    const unchanged = captureQuery({ map, set });
    expect(unchanged()).toBe(true);
    value.page = 2;
    expect(unchanged()).toBe(false);
    value.page = 1;
    set.delete('first');
    set.add('first');
    expect(unchanged()).toBe(false);
  });

  it('does not call an accessor to decide whether replay is safe', () => {
    const get = vi.fn(() => 'value');
    const params = Object.defineProperty({}, 'term', { get, enumerable: true });
    expect(captureQuery(params)()).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

it('accepts supported body representations by native brand rather than prototype', () => {
  const policy = { methods: 'all' } as const;
  const binary = new ArrayBuffer(4);
  Object.setPrototypeOf(binary, Object.prototype);
  expect(binary).not.toBeInstanceOf(ArrayBuffer);
  for (const data of [binary, 0, false, new URLSearchParams('q=test')]) {
    expect(canReplay({ method: 'post', data }, policy)).toBe(true);
  }
});
