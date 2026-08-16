import { vi } from 'vitest';

export const createSseResponse = (chunks: string[], init: ResponseInit = {}): Response => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    ...init,
  });
};

/** 按原始字节分块构造 SSE 响应，用于验证跨 chunk 拆分的多字节字符处理 */
export const createSseResponseBytes = (chunks: Uint8Array[], init: ResponseInit = {}): Response => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    ...init,
  });
};

export const createFetchSequence = (results: Array<Response | Error>) => {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const result = results.shift();
    if (!result) {
      throw new Error('Unexpected fetch call');
    }
    if (result instanceof Error) {
      throw result;
    }
    return result;
  });
};

export const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};
