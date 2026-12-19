import { AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import { createCredential } from '../../src/session';
import { queueCustomHandler } from '../test-utils/http-test-server';

function setup() {
  const refresh = vi.fn(() => 'new');
  const credential = createCredential({ store: { read: () => 'old' }, refresh });
  const recover = vi.spyOn(credential, 'recover');
  const shouldReplay = vi.fn(() => true);
  const client = createHttpClient({
    credential,
    accessTokenHeaderName: 'X-Session',
    dedupePolicy: { enabled: true },
    authReplayPolicy: { shouldReplay },
    shouldRefreshByResponse: (response) => response.data === 'expired',
    retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
  });
  return { client, recover, refresh, shouldReplay };
}

describe.each(['resolved 401', 'rejected 401', 'business rejection'])(
  'deduped GET auth replay / %s',
  (outcome) => {
    const denial =
      outcome === 'business rejection'
        ? { status: 200, data: 'expired' }
        : { status: 401, data: 'unauthorized' };

    it.each([
      ['method', { method: 'post' }],
      ['url', { url: '/other' }],
      ['baseURL', { baseURL: 'https://other.example' }],
      ['headers', { headers: new AxiosHeaders({ 'X-Session': 'Bearer other' }) }],
      ['data', { data: 'payload' }],
    ])('preserves both results when the adapter replaces %s', async (_field, replacement) => {
      const { client, recover, shouldReplay } = setup();
      queueCustomHandler(async (config) => {
        Object.assign(config, replacement);
        if (outcome === 'rejected 401') throw { ...denial, message: 'denied' };
        return denial;
      });

      const results = await Promise.allSettled([client.get('/profile'), client.get('/profile')]);

      expect(shouldReplay).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
      for (const result of results) {
        if (outcome === 'rejected 401') {
          expect(result).toMatchObject({
            status: 'rejected',
            reason: { message: 'denied', response: denial },
          });
        } else {
          expect(result).toMatchObject({ status: 'fulfilled', value: denial });
        }
      }
    });

    it('shares one refresh and one replay for an unchanged request', async () => {
      const { client, refresh, shouldReplay } = setup();
      queueCustomHandler(async () => {
        if (outcome === 'rejected 401') throw denial;
        return denial;
      });
      queueCustomHandler(async (config) => ({ data: config.headers.get('X-Session') }));

      const results = await Promise.all([client.get('/profile'), client.get('/profile')]);

      expect(results.map((response) => response.data)).toEqual(['Bearer new', 'Bearer new']);
      expect(shouldReplay).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenCalledOnce();
    });
  }
);

it('keeps ordinary retries available after the shared adapter changes the URL', async () => {
  const { client, recover, shouldReplay } = setup();
  queueCustomHandler(async (config) => {
    config.url = '/other';
    throw { status: 503 };
  });
  queueCustomHandler(async (config) => ({ data: config.url }));

  await expect(client.get('/profile')).resolves.toMatchObject({ data: '/profile' });
  expect(shouldReplay).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
});

it('sends GET requests with different bodies independently', async () => {
  const { client } = setup();
  const requests = ['first', 'second'].map((data) => {
    queueCustomHandler(async (config) => ({ data: config.data }));
    return client.get('/search', { data });
  });

  const results = await Promise.all(requests);
  expect(results.map((response) => response.data)).toEqual(['first', 'second']);
});

it('preserves bodyless GET coalescing without a replay policy', async () => {
  const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
  const client = createHttpClient({ credential, dedupePolicy: { enabled: true } });
  queueCustomHandler(async () => ({ data: 'shared' }));
  const results = await Promise.all([client.get('/search'), client.get('/search')]);
  expect(results.map((response) => response.data)).toEqual(['shared', 'shared']);
});

it('does not coalesce GET requests carrying data even without a replay policy', async () => {
  const client = createHttpClient({ dedupePolicy: { enabled: true } });
  queueCustomHandler(async (config) => ({ data: config.data }));
  queueCustomHandler(async (config) => ({ data: config.data }));
  const results = await Promise.all([
    client.get('/search', { data: 'first' }),
    client.get('/search', { data: 'second' }),
  ]);
  expect(results.map(({ data }) => data)).toEqual(['first', 'second']);
});

it('does not hang consumers when the shared adapter leaves unreadable headers', async () => {
  const { client, recover } = setup();
  queueCustomHandler(async (config) => {
    Object.defineProperty(config, 'headers', {
      get() {
        throw new Error('adapter disposed');
      },
    });
    return { status: 401, data: 'denied' };
  });
  const results = await Promise.all([client.get('/profile'), client.get('/profile')]);
  expect(results.map((response) => response.status)).toEqual([401, 401]);
  expect(recover).not.toHaveBeenCalled();
}, 1000);
