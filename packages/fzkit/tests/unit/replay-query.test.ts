import { describe, expect, it, vi } from 'vitest';
import { canReplay } from '../../src/http-client/utils/can-replay';
import { captureQuery } from '../../src/http-client/utils/replay-query';

describe('replay query snapshots', () => {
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
