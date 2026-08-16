import { describe, expect, it } from 'vitest';
import {
  assertReplayableBody,
  createSseHeaders,
  getReconnectDelay,
  resolveReconnectDelay,
  resolveSseUrl,
} from '../../src/http-client/sse/utils';

describe('SSE utils', () => {
  it('相对 URL 与 axios combineURLs 语义一致，绝对 URL 保持原样', () => {
    // baseURL 有尾斜杠
    expect(resolveSseUrl('/events', 'https://api.test/v1/')).toBe('https://api.test/v1/events');
    // baseURL 无尾斜杠 + 相对路径不带前导斜杠：与 http.get('events') 一致
    expect(resolveSseUrl('events', 'https://api.test/v1')).toBe('https://api.test/v1/events');
    // 绝对 URL 绕过 baseURL
    expect(resolveSseUrl('https://stream.test/events', 'https://api.test/v1/')).toBe(
      'https://stream.test/events'
    );
    // 协议相对 URL 视为绝对地址
    expect(resolveSseUrl('//stream.test/events', 'https://api.test/v1/')).toBe(
      '//stream.test/events'
    );
    // 无 baseURL 原样返回
    expect(resolveSseUrl('/events')).toBe('/events');
  });

  it('调用方 Last-Event-ID 不得覆盖内部事件游标', () => {
    const headers = createSseHeaders({
      defaultHeaders: { 'x-default': '1' },
      optionHeaders: { 'Last-Event-ID': 'caller' },
      lastEventId: 'received',
    });

    expect(headers.get('x-default')).toBe('1');
    expect(headers.get('accept')).toBe('text/event-stream');
    expect(headers.get('last-event-id')).toBe('received');
  });

  it('开启重连时拒绝 ReadableStream body', () => {
    expect(() => assertReplayableBody(new ReadableStream(), true)).toThrow('replayable');
    expect(() => assertReplayableBody(new ReadableStream(), false)).not.toThrow();
  });

  it('重连使用上限为 30 秒的指数退避', () => {
    expect(getReconnectDelay(0)).toBe(1000);
    expect(getReconnectDelay(2)).toBe(4000);
    expect(getReconnectDelay(10)).toBe(30000);
  });

  it('重连延迟按原因区分：eof/idle 用服务端提示，error/transient 只用退避', () => {
    // eof 有提示 → 用提示
    expect(resolveReconnectDelay('eof', 0, 5000)).toBe(5000);
    // eof 无提示 → 退回退避
    expect(resolveReconnectDelay('eof', 2)).toBe(4000);
    // idle 同样用提示，且受 300s 上限约束
    expect(resolveReconnectDelay('idle', 0, 400_000)).toBe(300_000);
    // error / transient 只用退避，忽略提示
    expect(resolveReconnectDelay('error', 0, 60_000)).toBe(1000);
    expect(resolveReconnectDelay('transient', 3, 60_000)).toBe(8000);
  });
});
