import '@/test-support/require-disposable-database';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { PluggyApiError, type PluggySnapshot } from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';
import {
  getProviderConnection,
  removeProviderConnection,
  setProviderPaused,
  syncProviderConnection,
} from '@/services/open-finance-connection';
import {
  createPluggyProviderPreview,
  getPluggyProviderPreview,
} from '@/services/open-finance-provider';

function snapshot(itemId: string): PluggySnapshot {
  return {
    itemId,
    accounts: [{ id: 'bank', type: 'BANK' }],
    transactions: [
      {
        accountId: 'bank',
        records: [
          {
            id: 'tx-1',
            type: 'DEBIT',
            amount: -12.5,
            date: '2026-12-20',
            currencyCode: 'BRL',
            status: 'POSTED',
            description: 'Synthetic market',
          },
        ],
      },
    ],
    bills: [],
    item: {
      status: 'UPDATED',
      lastUpdatedAt: '2026-12-21T10:00:00.000Z',
      consentExpiresAt: '2030-01-01T00:00:00.000Z',
      checkedAt: '2026-12-21T10:00:00.000Z',
    },
    billsUnavailable: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function withOwner(
  run: (userId: string, itemId: string) => Promise<void>,
) {
  const user = await prisma.user.create({
    data: {
      name: 'Synthetic connection owner',
      email: `open-finance-connection-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  });
  const itemId = `item-${randomUUID()}`;
  const names = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previous = names.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = user.id;
  process.env.PLUGGY_ITEM_ID = itemId;
  try {
    await run(user.id, itemId);
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
    await prisma.user.delete({ where: { id: user.id } });
  }
}

test('other users and a disabled flag see no connection and sync nothing', async () => {
  await withOwner(async (userId) => {
    const never = async () => assert.fail('the provider must not be called');
    assert.deepEqual(await getProviderConnection('someone-else'), {
      available: false,
    });
    assert.deepEqual(await syncProviderConnection('someone-else', never), {
      status: 'unavailable',
    });
    process.env.OPEN_FINANCE_ENABLED = 'false';
    assert.deepEqual(await syncProviderConnection(userId, never), {
      status: 'unavailable',
    });
  });
});

test('the daily sync records expired consent without adding bank data', async () => {
  await withOwner(async (userId, itemId) => {
    const windows: Array<string | undefined> = [];
    let providerCalls = 0;
    const fetchSnapshot = async (since?: string) => {
      providerCalls += 1;
      windows.push(since);
      const expired = snapshot(itemId);
      expired.item = {
        ...expired.item!,
        consentExpiresAt: '2000-01-01T00:00:00.000Z',
      };
      expired.accounts = [];
      expired.transactions = [];
      expired.bills = [];
      return expired;
    };
    const first = await syncProviderConnection(userId, fetchSnapshot);
    assert.deepEqual(first, { status: 'synced', pendingCount: 0 });
    assert.equal(providerCalls, 1);

    // Within the minimum interval nothing is requested again.
    assert.deepEqual(await syncProviderConnection(userId, fetchSnapshot), {
      status: 'fresh',
    });
    assert.equal(providerCalls, 1);

    const originalFetch = globalThis.fetch;
    const clientId = process.env.PLUGGY_CLIENT_ID;
    const clientSecret = process.env.PLUGGY_CLIENT_SECRET;
    const previewRequests: string[] = [];
    process.env.PLUGGY_CLIENT_ID = 'synthetic-client';
    process.env.PLUGGY_CLIENT_SECRET = 'synthetic-secret';
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      previewRequests.push(`${method} ${url.pathname}${url.search}`);
      if (url.pathname === '/auth') {
        return Response.json({ apiKey: 'synthetic-api-key' });
      }
      if (url.pathname === `/items/${itemId}`) {
        return Response.json({
          status: 'UPDATED',
          consentExpiresAt: '2030-01-01T00:00:00.000Z',
        });
      }
      if (url.pathname === '/accounts') {
        return Response.json({ totalPages: 0, results: [] });
      }
      throw new Error(`Unexpected provider request: ${url.pathname}`);
    };
    try {
      const preview = await getPluggyProviderPreview(userId);
      assert.equal(preview.transactions.length, 0);
      assert.ok(previewRequests.includes(`GET /items/${itemId}`));
      assert.ok(
        previewRequests.some((request) => request.startsWith('GET /accounts?')),
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (clientId === undefined) delete process.env.PLUGGY_CLIENT_ID;
      else process.env.PLUGGY_CLIENT_ID = clientId;
      if (clientSecret === undefined) delete process.env.PLUGGY_CLIENT_SECRET;
      else process.env.PLUGGY_CLIENT_SECRET = clientSecret;
    }

    await prisma.openFinanceProviderItem.update({
      where: { providerItemId: itemId },
      data: {
        lastAttemptAt: new Date('2026-12-20T12:00:00.000Z'),
        lastSyncedAt: new Date('2026-12-20T12:00:00.000Z'),
      },
    });
    await syncProviderConnection(userId, fetchSnapshot);
    assert.deepEqual(windows, [undefined, '2026-12-13']);

    const state = await getProviderConnection(userId);
    assert.ok(state.available);
    assert.equal(state.pendingCount, 0);
    assert.ok(state.lastAttemptAt);
    assert.equal(state.consentCheckedAt, '2026-12-21T10:00:00.000Z');
    const completedItem = await prisma.openFinanceProviderItem.findUnique({
      where: { providerItemId: itemId },
      select: { consentCheckCompletedAt: true },
    });
    assert.equal(
      completedItem?.consentCheckCompletedAt?.getTime(),
      new Date(state.lastAttemptAt).getTime(),
    );
    assert.equal(state.consentExpired, true);
    assert.equal(state.lastError, null);
    assert.equal(await prisma.expense.count({ where: { userId } }), 0);
  });
});

test('a retry sees in progress until the timed-out sync completes', async () => {
  await withOwner(async (userId, itemId) => {
    const providerStarted = deferred<void>();
    const pendingSnapshot = deferred<PluggySnapshot>();
    let providerCalls = 0;
    const originalSync = syncProviderConnection(userId, async () => {
      providerCalls += 1;
      providerStarted.resolve();
      return pendingSnapshot.promise;
    });

    try {
      await providerStarted.promise;
      assert.deepEqual(
        await syncProviderConnection(userId, async () => {
          providerCalls += 1;
          return snapshot(itemId);
        }),
        { status: 'in_progress' },
      );
      assert.equal(
        providerCalls,
        1,
        'the active reservation deduplicates retry',
      );

      pendingSnapshot.resolve(snapshot(itemId));
      assert.deepEqual(await originalSync, {
        status: 'synced',
        pendingCount: 1,
      });
      assert.deepEqual(
        await syncProviderConnection(userId, async () => {
          providerCalls += 1;
          return snapshot(itemId);
        }),
        { status: 'fresh' },
      );
      assert.equal(providerCalls, 1, 'the completed result is reused');
    } finally {
      pendingSnapshot.resolve(snapshot(itemId));
      await Promise.allSettled([originalSync]);
    }
  });
});

test('a provider failure is recorded without erasing the last good sync', async () => {
  await withOwner(async (userId, itemId) => {
    await syncProviderConnection(userId, async () => snapshot(itemId));
    const before = await getProviderConnection(userId);
    await prisma.openFinanceProviderItem.update({
      where: { providerItemId: itemId },
      data: { lastAttemptAt: new Date(0) },
    });

    const result = await syncProviderConnection(userId, async () => {
      throw new PluggyApiError('Pluggy request failed', 429);
    });
    assert.deepEqual(result, { status: 'failed', reason: 'rate_limited' });

    const after = await getProviderConnection(userId);
    assert.ok(before.available && after.available);
    assert.equal(after.lastError, 'rate_limited');
    assert.equal(after.lastSyncedAt, before.lastSyncedAt);
  });
});

test('simultaneous syncs cannot let a late failure replace a successful read', async () => {
  await withOwner(async (userId, itemId) => {
    await prisma.openFinanceProviderItem.create({
      data: { userId, providerItemId: itemId, lastAttemptAt: new Date(0) },
    });

    let releaseInitialReads!: () => void;
    const initialReads = new Promise<void>((resolve) => {
      releaseInitialReads = resolve;
    });
    let initialReadCount = 0;
    const findUnique = prisma.openFinanceProviderItem.findUnique.bind(
      prisma.openFinanceProviderItem,
    );
    prisma.openFinanceProviderItem.findUnique = (async (
      ...args: Parameters<typeof findUnique>
    ) => {
      const item = await findUnique(...args);
      initialReadCount += 1;
      if (initialReadCount === 2) releaseInitialReads();
      await initialReads;
      return item;
    }) as unknown as typeof prisma.openFinanceProviderItem.findUnique;

    let providerCalls = 0;
    let releaseLateFailure!: (error: unknown) => void;
    let releaseSecondProviderCall!: () => void;
    const secondProviderCall = new Promise<void>((resolve) => {
      releaseSecondProviderCall = resolve;
    });
    const fetchSnapshot = async () => {
      providerCalls += 1;
      if (providerCalls === 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (providerCalls > 1) {
          return new Promise<PluggySnapshot>((_resolve, reject) => {
            releaseLateFailure = reject;
          });
        }
        return snapshot(itemId);
      }
      releaseSecondProviderCall();
      return snapshot(itemId);
    };

    const first = syncProviderConnection(userId, fetchSnapshot);
    const second = syncProviderConnection(userId, fetchSnapshot);
    try {
      await initialReads;

      const never = new Promise<never>(() => {});
      const deduplicatedResult = Promise.race([
        first.then((result) =>
          result.status === 'fresh' || result.status === 'in_progress'
            ? ('deduplicated' as const)
            : never,
        ),
        second.then((result) =>
          result.status === 'fresh' || result.status === 'in_progress'
            ? ('deduplicated' as const)
            : never,
        ),
      ]);
      const outcome = await Promise.race([
        secondProviderCall.then(() => 'two-provider-calls' as const),
        deduplicatedResult,
      ]);

      if (outcome === 'two-provider-calls') {
        await Promise.race([
          first.then((result) => (result.status === 'synced' ? result : never)),
          second.then((result) =>
            result.status === 'synced' ? result : never,
          ),
        ]);
        releaseLateFailure(new PluggyApiError('Pluggy request failed', 429));
      }

      await Promise.all([first, second]);
      const state = await getProviderConnection(userId);
      assert.ok(state.available);
      assert.equal(providerCalls, 1);
      assert.equal(state.lastError, null);
      assert.notEqual(state.lastSyncedAt, null);
    } finally {
      prisma.openFinanceProviderItem.findUnique =
        findUnique as typeof prisma.openFinanceProviderItem.findUnique;
      if (releaseLateFailure) {
        releaseLateFailure(new Error('release pending provider read'));
      }
      await Promise.allSettled([first, second]);
    }
  });
});

test('pausing blocks every read of the provider, removal keeps the ledger', async () => {
  await withOwner(async (userId, itemId) => {
    await syncProviderConnection(userId, async () => snapshot(itemId));
    await prisma.expense.create({
      data: {
        userId,
        name: 'Imported earlier',
        amount: 12.5,
        category: 'outro',
        frequency: 'unica',
        providerImportKey: 'pluggy:synthetic',
      },
    });

    await setProviderPaused(userId, true);
    const never = async () => assert.fail('the provider must not be called');
    assert.deepEqual(await syncProviderConnection(userId, never), {
      status: 'paused',
    });
    await assert.rejects(getPluggyProviderPreview(userId), /pausada/);
    // A snapshot already held by the server is refused too.
    await assert.rejects(
      createPluggyProviderPreview(userId, snapshot(itemId)),
      /pausada/,
    );

    await removeProviderConnection(userId);
    const removed = await getProviderConnection(userId);
    assert.ok(removed.available);
    assert.equal(removed.paused, true);
    assert.equal(removed.lastSyncedAt, null);
    assert.equal(
      await prisma.openFinanceProviderAccount.count({ where: { userId } }),
      0,
    );
    assert.equal(await prisma.expense.count({ where: { userId } }), 1);

    await setProviderPaused(userId, false);
    await createPluggyProviderPreview(userId, snapshot(itemId));
  });
});

test('a disconnect that lands right after the sync commits keeps the count cleared', async () => {
  await withOwner(async (userId, itemId) => {
    const transaction = prisma.$transaction.bind(prisma);
    let disconnected = false;
    prisma.$transaction = (async (...args: Parameters<typeof transaction>) => {
      const result = await transaction(...args);
      if (!disconnected) {
        disconnected = true;
        await removeProviderConnection(userId);
      }
      return result;
    }) as typeof prisma.$transaction;
    try {
      await syncProviderConnection(userId, async () => snapshot(itemId));
    } finally {
      prisma.$transaction = transaction as typeof prisma.$transaction;
    }

    const state = await getProviderConnection(userId);
    assert.ok(state.available);
    assert.equal(state.paused, true);
    assert.equal(state.lastSyncedAt, null);
    assert.equal(state.pendingCount, 0);
  });
});

test('a sync overtaken by a disconnect records no failure on the removed connection', async () => {
  for (const fetchFails of [false, true]) {
    await withOwner(async (userId, itemId) => {
      await syncProviderConnection(userId, async () => snapshot(itemId));
      await prisma.openFinanceProviderItem.update({
        where: { providerItemId: itemId },
        data: { lastAttemptAt: new Date(0) },
      });

      await syncProviderConnection(userId, async () => {
        await removeProviderConnection(userId);
        if (fetchFails) throw new PluggyApiError('Pluggy request failed', 500);
        return snapshot(itemId);
      });

      const state = await getProviderConnection(userId);
      assert.ok(state.available);
      assert.equal(state.lastError, null);
      assert.equal(state.lastAttemptAt, null);
      assert.equal(state.pendingCount, 0);
      assert.equal(
        await prisma.openFinanceProviderAccount.count({ where: { userId } }),
        0,
      );
    });
  }
});

test('a pause still uncommitted when the sync writes is not overwritten', async () => {
  await withOwner(async (userId, itemId) => {
    await syncProviderConnection(userId, async () => snapshot(itemId));
    const before = await getProviderConnection(userId);

    let write: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.openFinanceProviderItem.update({
        where: { providerItemId: itemId },
        data: { pausedAt: new Date() },
      });
      // The sync reads and writes while this row is still locked.
      write = assert.rejects(
        createPluggyProviderPreview(userId, snapshot(itemId)),
        /pausada/,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await write;

    const after = await getProviderConnection(userId);
    assert.ok(before.available && after.available);
    assert.equal(after.lastSyncedAt, before.lastSyncedAt);
  });
});

test('a pause and resume invalidate a successful sync already in flight', async () => {
  await withOwner(async (userId, itemId) => {
    const providerStarted = deferred<void>();
    const pendingSnapshot = deferred<PluggySnapshot>();
    const sync = syncProviderConnection(userId, async () => {
      providerStarted.resolve();
      return pendingSnapshot.promise;
    });

    await providerStarted.promise;
    await setProviderPaused(userId, true);
    await setProviderPaused(userId, false);
    pendingSnapshot.resolve(snapshot(itemId));

    assert.deepEqual(await sync, { status: 'fresh' });
    const state = await getProviderConnection(userId);
    assert.ok(state.available);
    assert.equal(state.paused, false);
    assert.equal(state.lastSyncedAt, null);
    assert.equal(state.pendingCount, 0);
    assert.equal(
      await prisma.openFinanceProviderAccount.count({ where: { userId } }),
      0,
    );
  });
});

test('a pause and resume invalidate a failure from a sync already in flight', async () => {
  await withOwner(async (userId) => {
    const providerStarted = deferred<void>();
    const pendingFailure = deferred<PluggySnapshot>();
    const sync = syncProviderConnection(userId, async () => {
      providerStarted.resolve();
      return pendingFailure.promise;
    });

    await providerStarted.promise;
    await setProviderPaused(userId, true);
    await setProviderPaused(userId, false);
    pendingFailure.reject(
      new PluggyApiError('Synthetic provider failure', 429),
    );

    assert.deepEqual(await sync, { status: 'fresh' });
    const state = await getProviderConnection(userId);
    assert.ok(state.available);
    assert.equal(state.paused, false);
    assert.equal(state.lastError, null);
    assert.equal(state.lastSyncedAt, null);
    assert.equal(state.pendingCount, 0);
  });
});

test('a fresh sync starts after pause and resume before the old read completes', async () => {
  await withOwner(async (userId, itemId) => {
    const firstReadStarted = deferred<void>();
    const pendingFirstRead = deferred<PluggySnapshot>();
    let providerCalls = 0;
    const fetchSnapshot = async () => {
      providerCalls += 1;
      if (providerCalls === 1) {
        firstReadStarted.resolve();
        return pendingFirstRead.promise;
      }
      return snapshot(itemId);
    };

    let firstSettled = false;
    const first = syncProviderConnection(userId, fetchSnapshot);
    void first.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      },
    );

    await firstReadStarted.promise;
    await setProviderPaused(userId, true);
    await setProviderPaused(userId, false);

    try {
      assert.deepEqual(await syncProviderConnection(userId, fetchSnapshot), {
        status: 'synced',
        pendingCount: 1,
      });
      assert.equal(providerCalls, 2);
      assert.equal(firstSettled, false);
      const state = await getProviderConnection(userId);
      assert.ok(state.available);
      assert.notEqual(state.lastSyncedAt, null);
      assert.equal(state.pendingCount, 1);
    } finally {
      pendingFirstRead.resolve(snapshot(itemId));
      await first;
    }
  });
});

test('a failed preview cannot replace an active daily sync reservation', async () => {
  await withOwner(async (userId, itemId) => {
    const envNames = ['PLUGGY_CLIENT_ID', 'PLUGGY_CLIENT_SECRET'];
    const previousEnv = envNames.map((name) => process.env[name]);
    const originalFetch = globalThis.fetch;
    let providerCalls = 0;
    process.env.PLUGGY_CLIENT_ID = 'synthetic-client';
    process.env.PLUGGY_CLIENT_SECRET = 'synthetic-secret';
    globalThis.fetch = async (input) => {
      providerCalls += 1;
      const url = new URL(String(input));
      if (url.pathname === '/auth') {
        return Response.json({ apiKey: 'synthetic-api-key' });
      }
      if (url.pathname === `/items/${itemId}`) {
        return Response.json({
          status: 'UPDATED',
          consentExpiresAt: '2030-01-01T00:00:00.000Z',
        });
      }
      if (url.pathname === '/accounts') {
        return new Response('{}', { status: 400 });
      }
      throw new Error(`Unexpected provider request: ${url.pathname}`);
    };

    const providerStarted = deferred<void>();
    const pendingSnapshot = deferred<PluggySnapshot>();
    const dailySnapshot = snapshot(itemId);
    dailySnapshot.item = {
      ...dailySnapshot.item!,
      consentExpiresAt: '2030-01-01T00:00:00.000Z',
    };
    const dailySync = syncProviderConnection(userId, async () => {
      providerStarted.resolve();
      return pendingSnapshot.promise;
    });

    try {
      await providerStarted.promise;
      const previewFailure = await getPluggyProviderPreview(userId).then(
        () => null,
        (error: unknown) => error,
      );
      assert.ok(previewFailure instanceof Error);

      pendingSnapshot.resolve(dailySnapshot);
      assert.deepEqual(await dailySync, {
        status: 'synced',
        pendingCount: 1,
      });
      assert.equal(providerCalls, 0);
      const state = await getProviderConnection(userId);
      assert.ok(state.available);
      assert.notEqual(state.lastSyncedAt, null);
      assert.equal(state.lastError, null);
      assert.equal(state.pendingCount, 1);
    } finally {
      pendingSnapshot.resolve(dailySnapshot);
      await Promise.allSettled([dailySync]);
      globalThis.fetch = originalFetch;
      envNames.forEach((name, index) => {
        if (previousEnv[index] === undefined) delete process.env[name];
        else process.env[name] = previousEnv[index];
      });
    }
  });
});
