import { createParser } from 'eventsource-parser';
import type { SseEvent, SseOptions } from './types';

export const discardBody = (response: Response) => {
  try {
    void response.body?.cancel();
  } catch {}
};

export interface ConsumeSseStreamInput {
  body: ReadableStream<Uint8Array>;
  sequentialMessages: boolean;
  onMessage?: SseOptions['onMessage'];
  isOpen: () => boolean;
  isCurrent: () => boolean;
  onLastEventId: (id: string) => void;
  onHealthy: () => void;
  onServerRetry: (retryMs: number) => void;
  onActivity: () => void;
  onError: (error: unknown) => void;
  onCleanupTimer: () => void;
}

/**
 * 读取并解析 SSE 响应流，支持默认异步并发与 sequentialMessages 串行背压模式。
 * 返回解析器报告的致命错误（若有）。
 */
export async function consumeSseStream(input: ConsumeSseStreamInput): Promise<unknown> {
  const { body, sequentialMessages, isOpen, isCurrent } = input;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let fatal: unknown;
  const pendingEvents: SseEvent[] = [];

  const drainSequential = async () => {
    while (pendingEvents.length > 0 && !fatal && isOpen() && isCurrent()) {
      const event = pendingEvents.shift()!;
      try {
        await input.onMessage?.(event);
      } catch (handlerError) {
        input.onError(handlerError);
      }
      if (!isOpen() || !isCurrent()) return;
      // 游标与健康度按"处理完成"确认（无论成败）：
      // 中途断流时，未完成处理的事件可凭旧游标重放
      if (event.id !== undefined) input.onLastEventId(event.id);
      input.onHealthy();
      input.onActivity();
    }
  };

  const parser = createParser({
    onEvent(event) {
      if (!isOpen() || !isCurrent()) return;
      const message: SseEvent = {
        id: event.id,
        event: event.event ?? 'message',
        data: event.data,
      };
      if (sequentialMessages) {
        pendingEvents.push(message);
        return;
      }
      if (event.id !== undefined) input.onLastEventId(event.id);
      // 连接健康度按事件到达归零，与处理器是否成功无关
      input.onHealthy();
      try {
        const result = input.onMessage?.(message);
        // 处理器错误（同步 throw / 异步 rejection）上报 onError，但不中断流
        if (result && typeof result.then === 'function') {
          void result.catch((handlerError: unknown) => {
            input.onError(handlerError);
          });
        }
      } catch (handlerError) {
        input.onError(handlerError);
      }
    },
    onRetry(retry) {
      input.onServerRetry(retry);
    },
    onError(error) {
      fatal = error;
    },
  });

  input.onActivity();
  try {
    while (isOpen() && !fatal) {
      const { done, value } = await reader.read();
      if (done || !isOpen() || !isCurrent()) break;
      parser.feed(decoder.decode(value, { stream: true }));
      input.onActivity();
      if (sequentialMessages) await drainSequential();
    }
    // flush 尾部多字节字符，避免跨 chunk 截断丢失
    const tail = decoder.decode();
    if (tail && isOpen() && isCurrent()) parser.feed(tail);
    if (sequentialMessages) await drainSequential();
  } finally {
    input.onCleanupTimer();
    try {
      await reader.cancel();
    } catch {}
  }

  return fatal;
}
