import assert from 'node:assert/strict';
import test from 'node:test';

import { createPluggyClient, PluggyApiError } from '@/lib/pluggy-adapter';

type Reply = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

/** Synthetic provider: each path answers its queued replies, repeating the last. */
function fakeProvider(
  routes: Record<string, Reply[]>,
  afterRequest?: (path: string) => void,
  now: () => number = Date.now,
  advanceNow?: (ms: number) => void,
) {
  const calls: string[] = [];
  const waits: number[] = [];
  let logins = 0;
  const client = createPluggyClient({
    clientId: 'synthetic-client',
    clientSecret: 'synthetic-secret',
    itemId: 'synthetic-item',
    now,
    sleep: async (ms) => {
      waits.push(ms);
      advanceNow?.(ms);
    },
    fetcher: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/auth') {
        logins += 1;
        return Response.json({ apiKey: `key-${logins}` });
      }
      calls.push(`${url.pathname}${url.search}`);
      const queue = routes[url.pathname] ?? [{ status: 404 }];
      const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
      afterRequest?.(url.pathname);
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: reply.headers,
      });
    },
  });
  return { client, calls, waits, logins: () => logins };
}

const accounts = {
  body: {
    totalPages: 1,
    results: [
      { id: 'bank', type: 'BANK' },
      { id: 'card', type: 'CREDIT' },
    ],
  },
};
const noTransactions = { body: { next: null, results: [] } };

test('a rate limited or failing provider is retried with backoff', async () => {
  const provider = fakeProvider({
    '/accounts': [
      { status: 429, headers: { 'retry-after': '3' } },
      { status: 503 },
      accounts,
    ],
  });
  assert.equal((await provider.client.getAccounts()).length, 2);
  assert.deepEqual(provider.waits, [3000, 2000]);
});

test('Retry-After uses the fixed clock and stays under the ceiling', async () => {
  const now = Date.parse('2026-12-24T12:00:00.000Z');
  const cases = [
    ['0', 0],
    ['Thu, 24 Dec 2026 12:00:05 GMT', 5000],
    ['Thu, 24 Dec 2026 12:00:30 GMT', 10_000],
    ['Thu, 24 Dec 2026 11:59:55 GMT', 0],
  ] as const;

  for (const [retryAfter, expectedDelay] of cases) {
    const provider = fakeProvider(
      {
        '/accounts': [
          { status: 429, headers: { 'retry-after': retryAfter } },
          accounts,
        ],
      },
      undefined,
      () => now,
    );
    assert.equal((await provider.client.getAccounts()).length, 2);
    assert.deepEqual(provider.waits, [expectedDelay], retryAfter);
  }
});

test('retries are bounded and a long Retry-After is capped', async () => {
  const provider = fakeProvider({
    '/accounts': [{ status: 429, headers: { 'retry-after': '3600' } }],
  });
  await assert.rejects(provider.client.getAccounts(), (error: unknown) => {
    assert.ok(error instanceof PluggyApiError);
    assert.equal(error.status, 429);
    return true;
  });
  assert.deepEqual(provider.waits, [10_000, 10_000]);
  assert.equal(provider.calls.length, 3);
});

test('a revoked API key is renewed once, a client error is not retried', async () => {
  const renewed = fakeProvider({ '/accounts': [{ status: 401 }, accounts] });
  assert.equal((await renewed.client.getAccounts()).length, 2);
  assert.equal(renewed.logins(), 2);

  const broken = fakeProvider({ '/accounts': [{ status: 400 }] });
  await assert.rejects(broken.client.getAccounts(), PluggyApiError);
  assert.equal(broken.calls.length, 1);
});

test('the snapshot reports the item consent and an incremental window', async () => {
  const checkedAt = Date.parse('2026-12-21T12:00:00.000Z');
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [
        {
          body: {
            status: 'UPDATED',
            lastUpdatedAt: '2026-12-20T10:00:00.000Z',
            consentExpiresAt: '2027-12-20T10:00:00.000Z',
            clientUserId: 'never exposed',
          },
        },
      ],
      '/accounts': [accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    undefined,
    () => checkedAt,
  );
  const snapshot = await provider.client.getSnapshot({ since: '2026-12-13' });
  assert.deepEqual(snapshot.item, {
    status: 'UPDATED',
    lastUpdatedAt: '2026-12-20T10:00:00.000Z',
    consentExpiresAt: '2027-12-20T10:00:00.000Z',
    checkedAt: '2026-12-21T12:00:00.000Z',
    hasResourcesPendingAuthorization: null,
  });
  assert.deepEqual(snapshot.billsUnavailable, []);
  assert.ok(
    provider.calls.includes(
      '/v2/transactions?accountId=bank&dateFrom=2026-12-13',
    ),
  );
});

test('an expired consent stops financial reads and is checked again for renewal', async () => {
  const checkedAt = Date.parse('2026-12-24T12:00:00.000Z');
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [
        {
          body: {
            status: 'UPDATED',
            consentExpiresAt: '2026-12-24T11:59:00.000Z',
          },
        },
        {
          body: {
            status: 'UPDATED',
            consentExpiresAt: '2026-12-24T12:01:00.000Z',
          },
        },
      ],
      '/accounts': [accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    undefined,
    () => checkedAt,
  );

  const expired = await provider.client.getSnapshot();
  assert.deepEqual(expired.accounts, []);
  assert.deepEqual(expired.transactions, []);
  assert.deepEqual(expired.bills, []);
  assert.deepEqual(provider.calls, ['/items/synthetic-item']);

  const renewed = await provider.client.getSnapshot();
  assert.equal(renewed.accounts.length, 2);
  assert.ok(provider.calls.some((path) => path.startsWith('/accounts?')));
});

test('a stored expired consent blocks financial reads until renewal is confirmed', async () => {
  const checkedAt = Date.parse('2026-12-24T12:00:00.000Z');
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [
        {
          body: {
            status: 'UPDATED',
            consentExpiresAt: '2026-12-24T11:59:00.000Z',
          },
        },
        { status: 400 },
        {
          body: {
            status: 'UPDATED',
            consentExpiresAt: '2026-12-24T12:01:00.000Z',
          },
        },
      ],
      '/accounts': [accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    undefined,
    () => checkedAt,
  );

  const expired = await provider.client.getSnapshot();
  const knownOptions = {
    knownConsentExpiresAt: expired.item!.consentExpiresAt!,
  };
  await assert.rejects(
    provider.client.getSnapshot(knownOptions),
    PluggyApiError,
  );
  assert.deepEqual(provider.calls, [
    '/items/synthetic-item',
    '/items/synthetic-item',
  ]);

  const renewed = await provider.client.getSnapshot(knownOptions);
  assert.equal(renewed.accounts.length, 2);
  assert.ok(provider.calls.some((path) => path.startsWith('/accounts?')));
});

test('a consent expiring during metadata retries blocks the financial fallback', async () => {
  let currentTime = Date.parse('2026-12-24T11:59:59.000Z');
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [{ status: 503 }],
      '/accounts': [accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    undefined,
    () => currentTime,
    (ms) => {
      currentTime += ms;
    },
  );

  await assert.rejects(
    provider.client.getSnapshot({
      knownConsentExpiresAt: '2026-12-24T12:00:00.000Z',
    }),
    PluggyApiError,
  );
  assert.deepEqual(provider.waits, [1000, 2000]);
  assert.deepEqual(provider.calls, [
    '/items/synthetic-item',
    '/items/synthetic-item',
    '/items/synthetic-item',
  ]);
});

test('a financial retry stops when consent expires during provider backoff', async () => {
  let currentTime = Date.parse('2026-12-24T11:59:59.000Z');
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [
        {
          body: {
            status: 'UPDATED',
            consentExpiresAt: '2026-12-24T12:00:00.000Z',
          },
        },
      ],
      '/accounts': [{ status: 429, headers: { 'retry-after': '1' } }, accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    undefined,
    () => currentTime,
    (ms) => {
      currentTime += ms;
    },
  );

  const snapshot = await provider.client.getSnapshot({
    shouldContinue: () => true,
  });
  assert.deepEqual(snapshot.accounts, []);
  assert.deepEqual(snapshot.transactions, []);
  assert.equal(snapshot.item?.consentExpiresAt, '2026-12-24T12:00:00.000Z');
  assert.equal(snapshot.item?.checkedAt, '2026-12-24T12:00:00.000Z');
  assert.deepEqual(provider.waits, [1000]);
  assert.deepEqual(provider.calls, [
    '/items/synthetic-item',
    '/accounts?itemId=synthetic-item&page=1&pageSize=500',
  ]);
});

test('a response body is released before a retry and on failure', async () => {
  let released = 0;
  const client = createPluggyClient({
    clientId: 'synthetic-client',
    clientSecret: 'synthetic-secret',
    itemId: 'synthetic-item',
    sleep: async () => {},
    fetcher: async (input) => {
      if (new URL(String(input)).pathname === '/auth') {
        return Response.json({ apiKey: 'key' });
      }
      const body = new ReadableStream({
        cancel() {
          released += 1;
          throw new Error('release failed');
        },
      });
      return new Response(body, { status: 503 });
    },
  });
  await assert.rejects(client.getAccounts(), { status: 503 });
  assert.equal(released, 3);
});

test('the pending authorization flag of the item is kept', async () => {
  const { client } = fakeProvider({
    '/items/synthetic-item': [
      {
        body: { status: 'UPDATED', hasResourcesPendingAuthorization: true },
      },
    ],
    '/accounts': [{ body: { totalPages: 0, results: [] } }],
  });
  const snapshot = await client.getSnapshot();
  assert.equal(snapshot.item?.hasResourcesPendingAuthorization, true);
});

test('a connector without bills keeps balances and transactions', async () => {
  const provider = fakeProvider({
    '/accounts': [accounts],
    '/v2/transactions': [noTransactions],
    '/bills': [{ status: 404 }],
  });
  const snapshot = await provider.client.getSnapshot();
  assert.equal(snapshot.accounts.length, 2);
  assert.deepEqual(snapshot.bills, []);
  assert.deepEqual(snapshot.billsUnavailable, ['card']);
  assert.equal(snapshot.item, null);
});

test('a bill outage fails the snapshot instead of hiding invoices', async () => {
  const provider = fakeProvider({
    '/accounts': [accounts],
    '/v2/transactions': [noTransactions],
    '/bills': [{ status: 503 }],
  });
  await assert.rejects(provider.client.getSnapshot(), PluggyApiError);
});

test('an unreadable consent date is dropped instead of failing the sync', async () => {
  const { client } = fakeProvider({
    '/items/synthetic-item': [
      { body: { status: 'UPDATED', consentExpiresAt: 'soon' } },
    ],
    '/accounts': [{ body: { totalPages: 0, results: [] } }],
  });
  const snapshot = await client.getSnapshot();
  assert.equal(snapshot.item?.consentExpiresAt, null);
});

test('a snapshot stops before the next account read after its connection changes', async () => {
  let current = true;
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [{ body: { status: 'UPDATED' } }],
      '/accounts': [accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    (path) => {
      if (path === '/v2/transactions') current = false;
    },
  );
  await assert.rejects(
    provider.client.getSnapshot({ shouldContinue: () => current }),
    (error: unknown) =>
      error instanceof Error && error.name === 'PluggyRequestCancelledError',
  );
  assert.deepEqual(provider.calls, [
    '/items/synthetic-item',
    '/accounts?itemId=synthetic-item&page=1&pageSize=500',
    '/v2/transactions?accountId=bank',
  ]);
});

test('a retry stops after the connection changes during provider backoff', async () => {
  let current = true;
  const provider = fakeProvider(
    {
      '/items/synthetic-item': [{ body: { status: 'UPDATED' } }],
      '/accounts': [{ status: 429, headers: { 'retry-after': '1' } }, accounts],
      '/v2/transactions': [noTransactions],
      '/bills': [{ body: { totalPages: 0, results: [] } }],
    },
    (path) => {
      if (path === '/accounts') current = false;
    },
  );
  await assert.rejects(
    provider.client.getSnapshot({ shouldContinue: () => current }),
    (error: unknown) =>
      error instanceof Error && error.name === 'PluggyRequestCancelledError',
  );
  assert.deepEqual(provider.calls, [
    '/items/synthetic-item',
    '/accounts?itemId=synthetic-item&page=1&pageSize=500',
  ]);
  assert.deepEqual(provider.waits, [1000]);
});
