import { expect, it, vi } from 'vitest';
import { createCredential, createSession } from '../../src/session';

it('shares a refresh across consumers and reuses the result for late failures', async () => {
  const refresh = vi.fn(() => 'new');
  const a = createCredential({ getToken: () => 'old', refresh });
  const b = createCredential({ cookie: true, refresh: () => null });
  const session = createSession({ credentials: { orders: a, notices: a, reports: b } });
  const old = await a.getCredential();
  const [next, other] = await Promise.all([a.recover(old), session.credentials.notices.refresh()]);
  expect(next.token).toBe('new');
  expect(other).toEqual(next);
  expect(await a.recover(old)).toEqual(next);
  expect(await a.getCredential()).toEqual(next);
  expect(refresh).toHaveBeenCalledTimes(1);
  await session.logout();
  await expect(a.recover(old)).rejects.toThrow();
});

it('isolates credentials and notifies only on confirmed expiry', async () => {
  const onExpired = vi.fn();
  const a = createCredential({ cookie: true, refresh: async () => null });
  const b = createCredential({ getToken: () => 'reports', refresh: () => null, onExpired });
  const old = await a.getCredential();
  const rejected = await b.getCredential();
  await expect(a.recover(rejected)).rejects.toThrow();
  const results = await Promise.allSettled([b.recover(rejected), b.refresh()]);
  expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  await expect(b.recover(rejected)).rejects.toThrow();
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(await a.recover(old)).toEqual({ token: null, version: old.version + 1 });
});

it('leaves transient errors and permission failures retryable', async () => {
  const onExpired = vi.fn();
  const refresh = vi
    .fn()
    .mockRejectedValueOnce('offline')
    .mockRejectedValueOnce(403)
    .mockRejectedValue(401);
  const a = createCredential({ cookie: true, refresh, isExpired: (e) => e === 401, onExpired });
  await expect(a.refresh()).rejects.toBe('offline');
  await expect(a.refresh()).rejects.toBe(403);
  expect(onExpired).not.toHaveBeenCalled();
  await expect(a.refresh()).rejects.toBe(401);
  expect(onExpired).toHaveBeenCalledTimes(1);
});

it.each(['x.eyJleHAiOjF9.x', { token: 'opaque', expiresAt: 1 }])(
  'renews expired credentials on demand: %j',
  async (old) => {
    const refresh = vi.fn(async () => 'opaque');
    const a = createCredential({ getToken: async () => old, refresh });
    expect(refresh).not.toHaveBeenCalled();
    await Promise.all([a.getCredential(), a.getCredential()]);
    expect((await a.getCredential()).token).toBe('opaque');
    expect(refresh).toHaveBeenCalledTimes(1);
  }
);

it('discards a late refresh after logout and rejects previous account snapshots', async () => {
  let resolve!: (token: string) => void;
  const refresh = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const setToken = vi.fn();
  const clearToken = vi.fn();
  const options = { getToken: () => 'old', refresh, setToken, clearToken };
  const a = createCredential(options);
  const rejected = await a.getCredential();
  const pending = a.refresh();
  await vi.waitFor(() => expect(resolve).toBeDefined());
  await createSession({ credentials: { a, alias: a } }).logout();
  resolve('late');
  await expect(pending).rejects.toThrow();
  expect(setToken).not.toHaveBeenCalled();
  expect(clearToken).toHaveBeenCalledTimes(1);
  const b = createCredential(options);
  await expect(b.recover(rejected)).rejects.toThrow();
});

it('allows detached handlers and rejects direct recursion instead of waiting on the same refresh', async () => {
  const { getCredential, recover, refresh } = createCredential({
    cookie: true,
    refresh: () => null,
  });
  const first = await getCredential();
  const second = await refresh();
  expect(await recover(first)).toBe(second);
  const recursive = createCredential({
    cookie: true,
    refresh: async () => {
      await recursive.getCredential();
    },
  });
  await expect(recursive.refresh()).rejects.toThrow(/recursive/i);
});

it.each(['', { token: '', expiresAt: 0 }])(
  'treats empty stored token %j as absent',
  async (value) => {
    const credential = createCredential({ getToken: () => value, refresh: () => 'new' });
    expect(await credential.getCredential()).toEqual({ token: null, version: 0 });
  }
);

it.each([false, true])(
  'ignores a stale write failure while clearing (clear fails: %s)',
  async (fails) => {
    let rejectWrite!: (error: Error) => void;
    const clearToken = vi.fn(() => {
      if (fails) throw new Error('clear failed');
    });
    const credential = createCredential({
      getToken: () => 'old',
      refresh: () => 'new',
      setToken: () =>
        new Promise<void>((_, reject) => {
          rejectWrite = reject;
        }),
      clearToken,
    });
    const pending = credential.refresh();
    await vi.waitFor(() => expect(rejectWrite).toBeDefined());
    const clearing = credential.clear();
    rejectWrite(new Error('write failed'));
    await expect(pending).rejects.toThrow('write failed');
    if (fails) await expect(clearing).rejects.toThrow('clear failed');
    else await expect(clearing).resolves.toBeUndefined();
    expect(clearToken).toHaveBeenCalledTimes(1);
  }
);

it('waits for a pending storage write before clearing the credential', async () => {
  let finish!: () => void;
  const writes: (string | null)[] = [];
  const a = createCredential({
    getToken: () => 'old',
    refresh: () => 'new',
    async setToken(token) {
      if (token)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      writes.push(token);
    },
  });
  const pending = a.refresh();
  await vi.waitFor(() => expect(finish).toBeDefined());
  const clearing = a.clear();
  await expect(a.getCredential()).rejects.toThrow();
  finish();
  await expect(pending).rejects.toThrow();
  await clearing;
  expect(writes).toEqual(['new', null]);
});

it('does not treat storage errors as authentication failures', async () => {
  const onExpired = vi.fn();
  const a = createCredential({
    getToken: () => 'old',
    refresh: () => 'new',
    setToken: async () => {
      throw new Error('storage');
    },
    isExpired: () => true,
    onExpired,
  });
  await expect(a.refresh()).rejects.toThrow('storage');
  expect(onExpired).not.toHaveBeenCalled();
  expect((await a.getCredential()).token).toBe('old');
});

it('clears every service even if one custom credential throws synchronously', async () => {
  const clearToken = vi.fn();
  const other = createCredential({ cookie: true, refresh: () => null, clearToken });
  const broken = {
    ...other,
    clear() {
      throw new Error('clear failed');
    },
  };
  const session = createSession({ credentials: { broken, other } });
  await expect(session.logout()).rejects.toThrow('clear failed');
  expect(clearToken).toHaveBeenCalledOnce();
});
