import axios from 'axios';
import { describe, expect, it } from 'vitest';
import { createHttpClient } from '../../src';
import { queueCustomHandler, wait } from '../test-utils/http-test-server';

/**
 * 外部 QA / 对抗视角：只依据 README 公开语义验证 in-flight GET dedupe 的取消边界。
 * 文档锚点：
 * - 每个消费者的 signal / cancelToken 只取消自己
 * - 引用计数；全部消费者离开后才 abort 底层 shared
 * - 已取消请求不会创建 shared
 * - 网络侧 config 以 leader 为准（除 cancel/timeout）
 */
describe('createHttpClient / dedupe adversarial cancel', () => {
  const createDedupeHttp = () =>
    createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => '',
      dedupePolicy: { enabled: true },
    });

  const queueAbortAwareHandler = (options?: {
    onStart?: (config: any) => void;
    onAbort?: () => void;
    gate?: Promise<void>;
    data?: unknown;
  }) => {
    let requestCount = 0;
    let underlyingAborted = false;
    let lastConfig: any;

    queueCustomHandler(async (config) => {
      requestCount += 1;
      lastConfig = config;
      options?.onStart?.(config);

      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          underlyingAborted = true;
          options?.onAbort?.();
          reject(new axios.CanceledError('canceled'));
          return;
        }

        const onAbort = () => {
          underlyingAborted = true;
          options?.onAbort?.();
          reject(new axios.CanceledError('canceled'));
        };

        signal?.addEventListener?.('abort', onAbort, { once: true });

        if (options?.gate) {
          void options.gate.then(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          });
          return;
        }

        // 默认挂起直到 abort；测试自行保证会 abort 或提供 gate。
      });

      return {
        status: 200,
        data: options?.data ?? { ok: true, attempt: requestCount },
        config,
      };
    });

    return {
      get requestCount() {
        return requestCount;
      },
      get underlyingAborted() {
        return underlyingAborted;
      },
      get lastConfig() {
        return lastConfig;
      },
    };
  };

  it('signal + cancelToken 同时存在时，任一取消源都只取消当前消费者', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const controller = new AbortController();
    const source = axios.CancelToken.source();

    const dualCanceled = http.get('/profile', {
      signal: controller.signal,
      cancelToken: source.token,
    });
    await wait(20);
    const joined = http.get('/profile');
    await wait(20);

    // 先用 cancelToken 取消 dual 消费者，joiner 仍应存活。
    source.cancel('token cancel');
    await expect(dualCanceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    // 对已取消消费者再 abort signal，不应误伤 joiner。
    controller.abort();
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    release?.();
    await expect(joined).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(shared.requestCount).toBe(1);
  });

  it('已 abort 的 signal 与已 cancel 的 cancelToken 都不会创建 shared / 孤儿请求', async () => {
    const http = createDedupeHttp();
    let requestCount = 0;

    queueCustomHandler(async (config) => {
      requestCount += 1;
      return { status: 200, data: { ok: true, attempt: requestCount }, config };
    });

    const controller = new AbortController();
    controller.abort('pre-aborted');
    await expect(http.get('/profile', { signal: controller.signal })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });

    const source = axios.CancelToken.source();
    source.cancel('pre-canceled');
    await expect(http.get('/profile', { cancelToken: source.token })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });

    // 两次预取消都不应污染后续同 key 请求。
    await expect(http.get('/profile')).resolves.toMatchObject({
      data: { ok: true, attempt: 1 },
    });
    expect(requestCount).toBe(1);
  });

  it('同一 AbortSignal 绑定多个 in-flight 消费者时，一次 abort 应只取消这些消费者且在全员离开后 abort shared', async () => {
    const shared = queueAbortAwareHandler();
    const http = createDedupeHttp();
    const controller = new AbortController();

    const first = http.get('/profile', { signal: controller.signal });
    const second = http.get('/profile', { signal: controller.signal });
    await wait(20);

    controller.abort('shared-signal');
    await expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await expect(second).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);

    expect(shared.underlyingAborted).toBe(true);
    expect(shared.requestCount).toBe(1);
  });

  it('同一 CancelToken 绑定多个消费者时，source.cancel 后 shared 应被 abort', async () => {
    const shared = queueAbortAwareHandler();
    const http = createDedupeHttp();
    const source = axios.CancelToken.source();

    const first = http.get('/profile', { cancelToken: source.token });
    const second = http.get('/profile', { cancelToken: source.token });
    await wait(20);

    source.cancel('batch cancel');
    await expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await expect(second).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);

    expect(shared.underlyingAborted).toBe(true);
    expect(shared.requestCount).toBe(1);
  });

  it('leader 取消后 late joiner 仍可完成；随后全员取消才 abort shared', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const leaderController = new AbortController();
    const leader = http.get('/profile', { signal: leaderController.signal });
    await wait(20);

    const joinerController = new AbortController();
    const joiner = http.get('/profile', { signal: joinerController.signal });
    await wait(20);

    leaderController.abort();
    await expect(leader).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    // leader 已走，joiner 仍应能拿到结果
    release?.();
    await expect(joiner).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(shared.underlyingAborted).toBe(false);
    expect(shared.requestCount).toBe(1);
  });

  it('全员取消后立即同 key 重入，应新开 shared 而不是复用已关闭条目', async () => {
    const firstWave = queueAbortAwareHandler();
    const http = createDedupeHttp();

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = http.get('/profile', { signal: c1.signal });
    const p2 = http.get('/profile', { signal: c2.signal });
    await wait(20);

    c1.abort();
    c2.abort();
    await expect(Promise.allSettled([p1, p2])).resolves.toEqual([
      expect.objectContaining({ status: 'rejected' }),
      expect.objectContaining({ status: 'rejected' }),
    ]);
    await wait(20);
    expect(firstWave.underlyingAborted).toBe(true);
    expect(firstWave.requestCount).toBe(1);

    let secondCount = 0;
    queueCustomHandler(async (config) => {
      secondCount += 1;
      return { status: 200, data: { ok: true, wave: 2, attempt: secondCount }, config };
    });

    await expect(http.get('/profile')).resolves.toMatchObject({
      data: { ok: true, wave: 2, attempt: 1 },
    });
    expect(secondCount).toBe(1);
  });

  it('成功 settle 后再 abort 不应改写结果，也不应再触发 unhandled rejection', async () => {
    const http = createDedupeHttp();
    queueCustomHandler(async (config) => ({
      status: 200,
      data: { ok: true },
      config,
    }));

    const controller = new AbortController();
    const promise = http.get('/profile', { signal: controller.signal });
    const result = await promise;
    expect(result.data).toEqual({ ok: true });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    // 包 tsconfig 未引入 node types，避免直接引用 process 全局
    type ProcessLike = {
      on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
      off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
    };
    const nodeProcess = (globalThis as unknown as { process: ProcessLike }).process;
    nodeProcess.on('unhandledRejection', onUnhandled);
    try {
      controller.abort('after-success');
      await wait(30);
      // 再次 await 同一 promise 仍应是成功结果
      await expect(promise).resolves.toMatchObject({ data: { ok: true } });
      expect(unhandled).toEqual([]);
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandled);
    }
  });

  it('取消失败后再发起同 key 请求，应重新命中网络而不是卡在旧 pending', async () => {
    const shared = queueAbortAwareHandler();
    const http = createDedupeHttp();

    const controller = new AbortController();
    const canceled = http.get('/profile', { signal: controller.signal });
    await wait(20);
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(shared.underlyingAborted).toBe(true);

    let nextCount = 0;
    queueCustomHandler(async (config) => {
      nextCount += 1;
      return { status: 200, data: { ok: true, next: nextCount }, config };
    });

    await expect(
      Promise.race([
        http.get('/profile'),
        wait(200).then(() => {
          throw new Error('request hung after cancel');
        }),
      ])
    ).resolves.toMatchObject({ data: { ok: true, next: 1 } });
    expect(nextCount).toBe(1);
  });

  it('部分消费者取消后，剩余消费者失败错误应是取消无关的真实网络错误', async () => {
    let release: (() => void) | undefined;
    let rejectUnderlying: ((error: unknown) => void) | undefined;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      rejectUnderlying = reject;
    });

    const http = createDedupeHttp();
    let requestCount = 0;
    let underlyingAborted = false;

    queueCustomHandler(async (config) => {
      requestCount += 1;
      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          underlyingAborted = true;
          reject(new axios.CanceledError('canceled'));
          return;
        }
        const onAbort = () => {
          underlyingAborted = true;
          reject(new axios.CanceledError('canceled'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        void gate.then(
          () => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          },
          (error) => {
            signal?.removeEventListener?.('abort', onAbort);
            reject(error);
          }
        );
      });
      return { status: 200, data: { ok: true }, config };
    });

    const cancelController = new AbortController();
    const canceled = http.get('/profile', { signal: cancelController.signal });
    const kept = http.get('/profile');
    await wait(20);

    cancelController.abort();
    await expect(canceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(underlyingAborted).toBe(false);

    rejectUnderlying?.(
      new axios.AxiosError(
        'upstream 500',
        axios.AxiosError.ERR_BAD_RESPONSE,
        undefined,
        { mock: true },
        {
          data: { message: 'server boom' },
          status: 500,
          statusText: 'Error',
          headers: {},
          config: {} as any,
        }
      )
    );

    await expect(kept).rejects.toMatchObject({
      response: { status: 500, data: { message: 'server boom' } },
    });
    expect(requestCount).toBe(1);
    // 剩余消费者看到的是业务/网络失败，不是因为别人取消而 abort
    expect(underlyingAborted).toBe(false);
    release?.();
  });

  it('dedupe 关闭的请求取消不应影响同 URL 的 dedupe 合并组', async () => {
    let releaseShared: (() => void) | undefined;
    const sharedGate = new Promise<void>((resolve) => {
      releaseShared = resolve;
    });
    let releaseSolo: (() => void) | undefined;
    const soloGate = new Promise<void>((resolve) => {
      releaseSolo = resolve;
    });

    const http = createDedupeHttp();
    let sharedCount = 0;
    let soloCount = 0;
    let sharedAborted = false;
    let soloAborted = false;

    queueCustomHandler(async (config) => {
      sharedCount += 1;
      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          sharedAborted = true;
          reject(new axios.CanceledError('canceled'));
          return;
        }
        const onAbort = () => {
          sharedAborted = true;
          reject(new axios.CanceledError('canceled'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        void sharedGate.then(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        });
      });
      return { status: 200, data: { kind: 'shared', attempt: sharedCount }, config };
    });

    queueCustomHandler(async (config) => {
      soloCount += 1;
      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          soloAborted = true;
          reject(new axios.CanceledError('canceled'));
          return;
        }
        const onAbort = () => {
          soloAborted = true;
          reject(new axios.CanceledError('canceled'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        void soloGate.then(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        });
      });
      return { status: 200, data: { kind: 'solo', attempt: soloCount }, config };
    });

    const sharedA = http.get('/profile');
    const sharedB = http.get('/profile');
    await wait(20);

    const soloController = new AbortController();
    const solo = http.get('/profile', {
      signal: soloController.signal,
      dedupePolicy: { enabled: false },
    });
    await wait(20);

    soloController.abort();
    await expect(solo).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);

    expect(soloAborted).toBe(true);
    expect(sharedAborted).toBe(false);

    releaseShared?.();
    await expect(Promise.all([sharedA, sharedB])).resolves.toEqual([
      expect.objectContaining({ data: { kind: 'shared', attempt: 1 } }),
      expect.objectContaining({ data: { kind: 'shared', attempt: 1 } }),
    ]);
    expect(sharedCount).toBe(1);
    expect(soloCount).toBe(1);
    releaseSolo?.();
  });

  it('竞态：sole consumer 取消后 late join 必须新开 shared，且取消方永不成功', async () => {
    const http = createDedupeHttp();
    let wave1Count = 0;
    let wave2Count = 0;
    let wave1Aborted = false;

    // wave1: 仅服务首个 in-flight shared，等待 abort
    queueCustomHandler(async (config) => {
      wave1Count += 1;
      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          wave1Aborted = true;
          reject(new axios.CanceledError('canceled'));
          return;
        }
        signal?.addEventListener?.(
          'abort',
          () => {
            wave1Aborted = true;
            reject(new axios.CanceledError('canceled'));
          },
          { once: true }
        );
      });
      return { status: 200, data: { wave: 1 }, config };
    });

    // wave2: sole cancel 后的新请求
    queueCustomHandler(async (config) => {
      wave2Count += 1;
      return { status: 200, data: { wave: 2, attempt: wave2Count }, config };
    });

    const controller = new AbortController();
    const first = http.get('/profile', { signal: controller.signal });
    // 先挂上 rejection 处理，避免异步 handled warning 掩盖真问题
    const firstSettled = first.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason) => ({ status: 'rejected' as const, reason })
    );
    await wait(15);

    controller.abort();
    // 紧挨着 abort 发起同 key 新请求：文档要求 closed shared 不复用
    const second = http.get('/profile');
    const secondSettled = await Promise.race([
      second.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason })
      ),
      wait(200).then(() => {
        throw new Error('late joiner hung after sole cancel');
      }),
    ]);

    const firstResult = await firstSettled;
    expect(firstResult.status).toBe('rejected');
    expect((firstResult as any).reason).toMatchObject({ code: 'ERR_CANCELED' });

    expect(secondSettled.status).toBe('fulfilled');
    expect((secondSettled as any).value.data).toEqual({ wave: 2, attempt: 1 });
    expect(wave1Aborted).toBe(true);
    expect(wave1Count).toBe(1);
    expect(wave2Count).toBe(1);
  });

  it('竞态：abort 与 join 同一事件轮次交错时，已取消消费者不得 fulfilled', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requestCount = 0;
    let underlyingAborted = false;

    const http = createDedupeHttp();
    queueCustomHandler(async (config) => {
      requestCount += 1;
      const signal = config.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          underlyingAborted = true;
          reject(new axios.CanceledError('canceled'));
          return;
        }
        const onAbort = () => {
          underlyingAborted = true;
          reject(new axios.CanceledError('canceled'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        void gate.then(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        });
      });
      return { status: 200, data: { ok: true, attempt: requestCount }, config };
    });
    // 若 abort 先把 shared 关掉，late join 会新开请求
    queueCustomHandler(async (config) => {
      requestCount += 1;
      await gate;
      return { status: 200, data: { ok: true, attempt: requestCount }, config };
    });

    const controller = new AbortController();
    const first = http.get('/profile', { signal: controller.signal });
    const firstSettled = first.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason) => ({ status: 'rejected' as const, reason })
    );

    // 不 await microtask 间隙：abort 后立刻 join
    controller.abort();
    const second = http.get('/profile');
    const secondSettledPromise = second.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason) => ({ status: 'rejected' as const, reason })
    );

    await wait(0);
    release?.();

    const [firstResult, secondResult] = await Promise.all([
      firstSettled,
      Promise.race([
        secondSettledPromise,
        wait(200).then(() => {
          throw new Error('join after abort hung');
        }),
      ]),
    ]);

    expect(firstResult.status).toBe('rejected');
    expect((firstResult as any).reason).toMatchObject({ code: 'ERR_CANCELED' });
    expect(secondResult.status).toBe('fulfilled');
    expect((secondResult as any).value.data.ok).toBe(true);
    // 合法：join 赶上旧 shared 则为 1；没赶上则 2
    expect(requestCount).toBeGreaterThanOrEqual(1);
    expect(requestCount).toBeLessThanOrEqual(2);
    if (requestCount === 1) {
      expect(underlyingAborted).toBe(false);
    }
  });

  it('abort reason 不应污染其他消费者，且取消错误 code 保持 ERR_CANCELED', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const controller = new AbortController();
    const canceled = http.get('/profile', { signal: controller.signal });
    const kept = http.get('/profile');
    await wait(20);

    controller.abort(new Error('secret-reason'));
    await expect(canceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    release?.();
    await expect(kept).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
  });

  it('重复 abort / 重复 cancel 应幂等，不破坏剩余 joiner', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const controller = new AbortController();
    const source = axios.CancelToken.source();

    const signalConsumer = http.get('/profile', { signal: controller.signal });
    const tokenConsumer = http.get('/profile', { cancelToken: source.token });
    const immortal = http.get('/profile');
    await wait(20);

    controller.abort('once');
    controller.abort('twice');
    source.cancel('once');
    source.cancel('twice');

    await expect(signalConsumer).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await expect(tokenConsumer).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    release?.();
    await expect(immortal).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(shared.requestCount).toBe(1);
  });

  it('http() / http.get / http.request 混用入口时，取消仍按消费者隔离', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = http('/profile', { signal: c1.signal });
    const p2 = http.get('/profile', { signal: c2.signal });
    const p3 = http.request({ method: 'get', url: '/profile' });
    await wait(20);

    c1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(10);
    expect(shared.underlyingAborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(10);
    expect(shared.underlyingAborted).toBe(false);

    release?.();
    await expect(p3).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
    expect(shared.requestCount).toBe(1);
  });

  it('已 abort 的 signal 作为 late joiner 时，不得污染既有 shared 成功路径', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const healthy = http.get('/profile');
    await wait(20);

    const deadController = new AbortController();
    deadController.abort('late-dead');
    const deadJoin = http.get('/profile', { signal: deadController.signal });
    await expect(deadJoin).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);

    expect(shared.underlyingAborted).toBe(false);
    expect(shared.requestCount).toBe(1);

    release?.();
    await expect(healthy).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
  });

  it('已 cancel 的 CancelToken 作为 late joiner 时，不得 abort 既有 shared', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const healthy = http.get('/profile');
    await wait(20);

    const source = axios.CancelToken.source();
    source.cancel('late-token-dead');
    const deadJoin = http.get('/profile', { cancelToken: source.token });
    await expect(deadJoin).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);

    expect(shared.underlyingAborted).toBe(false);
    expect(shared.requestCount).toBe(1);

    release?.();
    await expect(healthy).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
  });

  it('高频 cancel-then-retry 循环不应挂死或串结果', async () => {
    const http = createDedupeHttp();
    let netCount = 0;

    for (let i = 0; i < 8; i += 1) {
      queueCustomHandler(async (config) => {
        netCount += 1;
        const signal = config.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new axios.CanceledError('canceled'));
            return;
          }
          const onAbort = () => reject(new axios.CanceledError('canceled'));
          signal?.addEventListener?.('abort', onAbort, { once: true });
          // 一半请求很快成功，一半靠 abort
          setTimeout(
            () => {
              signal?.removeEventListener?.('abort', onAbort);
              resolve();
            },
            i % 2 === 0 ? 5 : 40
          );
        });
        return { status: 200, data: { seq: netCount }, config };
      });
    }

    const results: Array<{ kind: 'ok' | 'cancel'; seq?: number }> = [];
    for (let i = 0; i < 8; i += 1) {
      const controller = new AbortController();
      const promise = http.get('/profile', { signal: controller.signal });
      if (i % 2 === 1) {
        await wait(1);
        controller.abort();
        await expect(promise).rejects.toMatchObject({ code: 'ERR_CANCELED' });
        results.push({ kind: 'cancel' });
      } else {
        const res = await promise;
        results.push({ kind: 'ok', seq: res.data.seq });
      }
    }

    const oks = results.filter((item) => item.kind === 'ok');
    const cancels = results.filter((item) => item.kind === 'cancel');
    expect(oks.length).toBe(4);
    expect(cancels.length).toBe(4);
    // 成功结果应来自真实网络波次，且单调递增
    const seqs = oks.map((item) => item.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(netCount).toBeGreaterThanOrEqual(4);
  });

  it('async headersProvider 期间预取消，不应发出底层 shared', async () => {
    let providerCalls = 0;
    let requestCount = 0;
    let releaseProvider: (() => void) | undefined;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });

    const http = createHttpClient({
      axiosConfig: { baseURL: '/api' },
      getAccessToken: async () => '',
      headersProvider: async () => {
        providerCalls += 1;
        await providerGate;
        return { 'x-tenant-id': 't1' };
      },
      dedupePolicy: { enabled: true },
    });

    queueCustomHandler(async (config) => {
      requestCount += 1;
      return { status: 200, data: { ok: true, attempt: requestCount }, config };
    });

    const controller = new AbortController();
    const promise = http.get('/profile', { signal: controller.signal });
    await wait(10);
    controller.abort();
    releaseProvider?.();

    await expect(promise).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await wait(20);
    // 文档：已取消请求不会创建 shared，避免孤儿请求
    expect(requestCount).toBe(0);
    expect(providerCalls).toBeGreaterThanOrEqual(1);

    // 取消后同 key 仍可正常请求
    await expect(http.get('/profile')).resolves.toMatchObject({
      data: { ok: true, attempt: 1 },
    });
    expect(requestCount).toBe(1);
  });

  it('取消后的消费者 promise 再被 abort 监听链路骚扰时，剩余消费者仍应稳定', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = queueAbortAwareHandler({ gate });
    const http = createDedupeHttp();

    const controller = new AbortController();
    const canceled = http.get('/profile', { signal: controller.signal });
    const kept = http.get('/profile');
    await wait(20);

    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: 'ERR_CANCELED' });

    // 成功后再折腾同一 controller（幂等 abort）
    controller.abort();
    controller.abort();
    await wait(20);
    expect(shared.underlyingAborted).toBe(false);

    release?.();
    await expect(kept).resolves.toMatchObject({ data: { ok: true, attempt: 1 } });
  });
});
