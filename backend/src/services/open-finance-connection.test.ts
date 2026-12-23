/* eslint-disable simple-import-sort/imports -- db-env must load before the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PluggyApiError,
  PluggyRequestCancelledError,
  type PluggySnapshot,
} from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';
import {
  setProviderPaused,
  shouldSkipProviderSync,
  syncProviderConnection,
} from '@/services/open-finance-connection';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('the one-hour sync window stays within the same Sao Paulo day', () => {
  const justAfterMidnight = new Date('2026-12-20T03:10:00.000Z');
  const beforeMidnight = new Date('2026-12-20T02:45:00.000Z');
  const earlierSameDay = new Date('2026-12-20T03:00:00.000Z');

  assert.equal(
    shouldSkipProviderSync(beforeMidnight, null, justAfterMidnight),
    false,
  );
  assert.equal(
    shouldSkipProviderSync(earlierSameDay, null, justAfterMidnight),
    true,
  );
});

test('a transient provider failure stays retryable when its status cannot be recorded', async () => {
  type Item = {
    userId: string;
    providerItemId: string;
    pausedAt: Date | null;
    connectionRevision: number;
    lastAttemptAt: Date | null;
    lastSyncedAt: Date | null;
    lastError: string | null;
    itemStatus: string | null;
    consentExpiresAt: Date | null;
    billsUnavailable: boolean;
    pendingCount: number;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };
  type Database = {
    $transaction: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
  };

  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  let item: Item = {
    userId,
    providerItemId: itemId,
    pausedAt: null,
    connectionRevision: 0,
    lastAttemptAt: null,
    lastSyncedAt: null,
    lastError: null,
    itemStatus: null,
    consentExpiresAt: null,
    billsUnavailable: false,
    pendingCount: 0,
  };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const database = prisma as unknown as Database;
  const originalFindUnique = delegate.findUnique;
  const originalUpdateMany = delegate.updateMany;
  const originalTransaction = database.$transaction;
  let failFailureRecord = false;
  let failedRecordAttempts = 0;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;

  delegate.findUnique = async () => item;
  delegate.updateMany = async ({ where, data }) => {
    if (failFailureRecord && data.lastError) {
      failFailureRecord = false;
      failedRecordAttempts += 1;
      throw new Error('Synthetic database failure while recording provider error');
    }
    const expectedAttemptAt = where.lastAttemptAt;
    const attemptMatches =
      expectedAttemptAt === null
        ? item.lastAttemptAt === null
        : expectedAttemptAt instanceof Date &&
          item.lastAttemptAt?.getTime() === expectedAttemptAt.getTime();
    if (
      where.providerItemId !== itemId ||
      where.userId !== userId ||
      where.pausedAt !== null ||
      where.connectionRevision !== item.connectionRevision ||
      !attemptMatches
    ) {
      return { count: 0 };
    }
    item = { ...item, ...data } as Item;
    return { count: 1 };
  };
  database.$transaction = async (run) =>
    run({
      openFinanceProviderItem: {
        upsert: async ({ update }: { update: Record<string, unknown> }) => {
          const { connectionRevision, ...fields } = update;
          const increment = connectionRevision as { increment: number };
          item = {
            ...item,
            ...fields,
            connectionRevision: item.connectionRevision + increment.increment,
          } as Item;
          return { userId: item.userId, pausedAt: item.pausedAt };
        },
      },
      openFinanceImportAudit: {
        create: async () => ({}),
      },
    });

  const firstReadStarted = deferred<void>();
  const pendingFirstRead = deferred<PluggySnapshot>();
  let providerCalls = 0;
  let firstShouldContinue: (() => boolean | Promise<boolean>) | undefined;
  const fetchSnapshot = async (
    _since?: string,
    shouldContinue?: () => boolean | Promise<boolean>,
  ) => {
    providerCalls += 1;
    if (providerCalls === 1) {
      firstShouldContinue = shouldContinue;
      firstReadStarted.resolve();
      const result = await pendingFirstRead.promise;
      if (!shouldContinue || !(await shouldContinue())) {
        throw new PluggyRequestCancelledError();
      }
      return result;
    }
    throw new PluggyApiError('Synthetic provider failure', 429);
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

  try {
    await firstReadStarted.promise;
    assert.equal(typeof firstShouldContinue, 'function');
    await setProviderPaused(userId, true);
    await setProviderPaused(userId, false);

    failFailureRecord = true;
    assert.deepEqual(await syncProviderConnection(userId, fetchSnapshot), {
      status: 'failed',
      reason: 'rate_limited',
    });
    assert.equal(item.lastError, null);
    assert.equal(failedRecordAttempts, 1);
    assert.equal(providerCalls, 2);
    assert.equal(firstSettled, false);
    pendingFirstRead.resolve({
      itemId,
      accounts: [],
      transactions: [],
      bills: [],
    });
    assert.deepEqual(await first, { status: 'fresh' });
    assert.equal(firstSettled, true);
  } finally {
    pendingFirstRead.resolve({
      itemId,
      accounts: [],
      transactions: [],
      bills: [],
    });
    await first;
    delegate.findUnique = originalFindUnique;
    delegate.updateMany = originalUpdateMany;
    database.$transaction = originalTransaction;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});
