import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/http-client';
import { createCredential } from '../../src/session';
import { queueCustomHandler } from '../test-utils/http-test-server';

function setup() {
  const refresh = vi.fn(() => 'new');
  const credential = createCredential({ store: { read: () => 'old' }, refresh });
  const shouldReplay = vi.fn(() => true);
  const client = createHttpClient({
    credential,
    accessTokenHeaderName: 'X-Session',
    dedupePolicy: { enabled: true },
    authReplayPolicy: { shouldReplay },
    shouldRefreshByResponse: (response) => response.data === 'expired',
    retryPolicy: { maxRetries: 1, retryDelay: () => 0 },
  });
  return { client, refresh, shouldReplay };
}

describe.each(['resolved 401', 'rejected 401', 'business rejection'])(
  'deduped GET auth replay / %s',
  (outcome) => {
    const denial =
      outcome === 'business rejection'
        ? { status: 200, data: 'expired' }
        : { status: 401, data: 'unauthorized' };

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
