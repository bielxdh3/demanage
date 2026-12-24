/* eslint-disable simple-import-sort/imports -- db-env must load before the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPluggyClient,
  PluggyApiError,
  PluggyRequestCancelledError,
  type PluggySnapshot,
} from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';
import { providerSyncDisposition } from '@/services/open-finance-provider';
import {
  getProviderConnection,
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

test('a successful sync is reused after an app reopens later the same Sao Paulo day', () => {
  const successfulAt = new Date('2026-12-20T12:00:00.000Z');
  const reopenedAt = new Date('2026-12-20T14:15:00.000Z');

  assert.ok(reopenedAt.getTime() - successfulAt.getTime() > 60 * 60 * 1000);
  assert.equal(
    shouldSkipProviderSync(successfulAt, successfulAt, null, reopenedAt),
    true,
  );
});

test('a successful sync on the prior Sao Paulo day does not skip today', () => {
  const justAfterMidnight = new Date('2026-12-20T03:10:00.000Z');
  const beforeMidnight = new Date('2026-12-20T02:45:00.000Z');

  assert.equal(
    shouldSkipProviderSync(
      beforeMidnight,
      beforeMidnight,
      null,
      justAfterMidnight,
    ),
    false,
  );
});

test('a recent reservation still blocks a duplicate before it finishes', () => {
  const attemptAt = new Date('2026-12-20T12:00:00.000Z');
  const retriedAt = new Date('2026-12-20T12:30:00.000Z');

  assert.equal(shouldSkipProviderSync(attemptAt, null, null, retriedAt), true);
});

test('a completed consent check is fresh without a financial sync cursor', () => {
  const checkedAt = new Date('2026-12-20T12:00:00.000Z');
  const completedAt = new Date('2026-12-20T12:15:00.000Z');
  const retriedAt = new Date('2026-12-20T12:30:00.000Z');

  assert.equal(
    providerSyncDisposition(completedAt, null, null, retriedAt, completedAt),
    'fresh',
  );
  assert.equal(
    providerSyncDisposition(completedAt, null, null, retriedAt, checkedAt),
    'in_progress',
  );
});

test('an active reservation reports in progress without starting another read', async () => {
  type Item = {
    userId: string;
    providerItemId: string;
    pausedAt: Date | null;
    lastAttemptAt: Date;
    lastSyncedAt: Date | null;
    lastError: string | null;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item | null>;
  };

  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  const item: Item = {
    userId,
    providerItemId: itemId,
    pausedAt: null,
    lastAttemptAt: new Date(),
    lastSyncedAt: null,
    lastError: null,
  };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const originalFindUnique = delegate.findUnique;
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
  let providerCalls = 0;

  try {
    assert.deepEqual(
      await syncProviderConnection(userId, async () => {
        providerCalls += 1;
        throw new Error('the existing request still owns this reservation');
      }),
      { status: 'in_progress' },
    );
    assert.equal(providerCalls, 0);
  } finally {
    delegate.findUnique = originalFindUnique;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('the connection response exposes the last successful consent check', async () => {
  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  const consentCheckedAt = new Date('2026-12-20T12:00:00.000Z');
  const delegate = prisma.openFinanceProviderItem as unknown as {
    findUnique: (args: unknown) => Promise<unknown>;
  };
  const originalFindUnique = delegate.findUnique;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;
  delegate.findUnique = async () => ({
    userId,
    providerItemId: itemId,
    pausedAt: null,
    lastSyncedAt: null,
    lastAttemptAt: null,
    lastError: null,
    itemStatus: 'UPDATED',
    consentExpiresAt: new Date('2027-12-20T12:00:00.000Z'),
    consentCheckedAt,
    billsUnavailable: false,
    pendingCount: 0,
  });

  try {
    const state = await getProviderConnection(userId);
    assert.ok(state.available);
    assert.equal(state.consentCheckedAt, consentCheckedAt.toISOString());
  } finally {
    delegate.findUnique = originalFindUnique;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('a losing concurrent request returns the winner’s persisted transient failure', async () => {
  type Item = {
    userId: string;
    providerItemId: string;
    pausedAt: Date | null;
    connectionRevision: number;
    lastAttemptAt: Date | null;
    lastSyncedAt: Date | null;
    lastError: string | null;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };

  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  const initialItem: Item = {
    userId,
    providerItemId: itemId,
    pausedAt: null,
    connectionRevision: 0,
    lastAttemptAt: null,
    lastSyncedAt: null,
    lastError: null,
  };
  let item = { ...initialItem };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const originalFindUnique = delegate.findUnique;
  const originalUpdateMany = delegate.updateMany;
  const initialReadsDone = deferred<void>();
  const losingReservation = deferred<void>();
  const failureRecorded = deferred<void>();
  let initialReads = 0;
  let providerCalls = 0;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;

  delegate.findUnique = async (args) => {
    if ((args as { select?: unknown }).select) {
      await failureRecorded.promise;
      return { ...item };
    }
    const observed = { ...item };
    initialReads += 1;
    if (initialReads === 2) initialReadsDone.resolve();
    await initialReadsDone.promise;
    return observed;
  };
  delegate.updateMany = async ({ where, data }) => {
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
      if (expectedAttemptAt === null && data.lastError === null) {
        losingReservation.resolve();
      }
      return { count: 0 };
    }
    item = { ...item, ...data } as Item;
    if (data.lastError === 'rate_limited') failureRecorded.resolve();
    return { count: 1 };
  };

  const fetchSnapshot = async () => {
    providerCalls += 1;
    await losingReservation.promise;
    throw new PluggyApiError('Synthetic provider failure', 429);
  };
  const requests = [
    syncProviderConnection(userId, fetchSnapshot),
    syncProviderConnection(userId, fetchSnapshot),
  ];

  try {
    const results = await Promise.all(requests);
    assert.equal(providerCalls, 1);
    assert.deepEqual(results, [
      { status: 'failed', reason: 'rate_limited' },
      { status: 'failed', reason: 'rate_limited' },
    ]);
    assert.equal(item.lastError, 'rate_limited');
  } finally {
    delegate.findUnique = originalFindUnique;
    delegate.updateMany = originalUpdateMany;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('a losing request stays retryable when release precedes its reread', async () => {
  type Item = {
    userId: string;
    providerItemId: string;
    pausedAt: Date | null;
    connectionRevision: number;
    lastAttemptAt: Date | null;
    lastSyncedAt: Date | null;
    lastError: string | null;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item | null>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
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
  };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const originalFindUnique = delegate.findUnique;
  const originalUpdateMany = delegate.updateMany;
  const initialReadsDone = deferred<void>();
  const losingReservation = deferred<void>();
  const releasedReservation = deferred<void>();
  let initialReads = 0;
  let providerCalls = 0;
  const order: string[] = [];
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;

  delegate.findUnique = async (args) => {
    if ((args as { select?: unknown }).select) {
      await releasedReservation.promise;
      order.push('reread');
      return { ...item };
    }
    const observed = { ...item };
    initialReads += 1;
    if (initialReads === 2) initialReadsDone.resolve();
    await initialReadsDone.promise;
    return observed;
  };
  delegate.updateMany = async ({ where, data }) => {
    if (data.lastError === 'rate_limited') {
      throw new Error(
        'Synthetic database failure while recording provider error',
      );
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
      if (expectedAttemptAt === null && data.lastError === null) {
        losingReservation.resolve();
      }
      return { count: 0 };
    }
    item = { ...item, ...data } as Item;
    if (data.lastAttemptAt === null) {
      order.push('released');
      releasedReservation.resolve();
    }
    return { count: 1 };
  };

  const fetchSnapshot = async () => {
    providerCalls += 1;
    await losingReservation.promise;
    throw new PluggyApiError('Synthetic provider failure', 429);
  };
  const requests = [
    syncProviderConnection(userId, fetchSnapshot),
    syncProviderConnection(userId, fetchSnapshot),
  ];

  try {
    const results = await Promise.all(requests);
    assert.equal(providerCalls, 1);
    assert.deepEqual(
      results
        .filter((result) => result.status === 'failed')
        .map((result) => result.reason)
        .sort(),
      ['rate_limited', 'unavailable'],
    );
    assert.deepEqual(order, ['released', 'reread']);
    assert.equal(item.lastAttemptAt, null);
    assert.equal(item.lastError, null);
  } finally {
    delegate.findUnique = originalFindUnique;
    delegate.updateMany = originalUpdateMany;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('resume and a failure still allow another same-day sync', () => {
  const successfulAt = new Date('2026-12-20T12:00:00.000Z');
  const reopenedAt = new Date('2026-12-20T14:15:00.000Z');

  assert.equal(
    shouldSkipProviderSync(null, successfulAt, null, reopenedAt),
    false,
  );
  assert.equal(
    shouldSkipProviderSync(
      successfulAt,
      successfulAt,
      'rate_limited',
      reopenedAt,
    ),
    false,
  );
  assert.equal(
    shouldSkipProviderSync(
      new Date('2026-12-20T13:00:00.000Z'),
      successfulAt,
      null,
      reopenedAt,
    ),
    false,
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
      throw new Error(
        'Synthetic database failure while recording provider error',
      );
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
      $queryRaw: async () => [{ id: userId }],
      expense: { findMany: async () => [] },
      entry: { findMany: async () => [] },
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

    assert.deepEqual(await syncProviderConnection(userId, fetchSnapshot), {
      status: 'failed',
      reason: 'rate_limited',
    });
    assert.equal(providerCalls, 3);
    assert.equal(failedRecordAttempts, 1);
    assert.equal(item.lastError, 'rate_limited');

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

test('a cancelled provider read releases its reservation without moving the cursor', async () => {
  type Item = {
    userId: string;
    providerItemId: string;
    pausedAt: Date | null;
    connectionRevision: number;
    lastAttemptAt: Date | null;
    lastSyncedAt: Date | null;
    lastError: string | null;
    consentCheckCompletedAt: Date | null;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };

  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  const lastSyncedAt = new Date('2026-12-20T12:00:00.000Z');
  let item: Item = {
    userId,
    providerItemId: itemId,
    pausedAt: null,
    connectionRevision: 0,
    lastAttemptAt: lastSyncedAt,
    lastSyncedAt,
    lastError: null,
    consentCheckCompletedAt: null,
  };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const originalFindUnique = delegate.findUnique;
  const originalUpdateMany = delegate.updateMany;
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
    const expectedAttemptAt = where.lastAttemptAt;
    const attemptMatches =
      expectedAttemptAt instanceof Date &&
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

  try {
    assert.deepEqual(
      await syncProviderConnection(userId, async () => {
        throw new PluggyRequestCancelledError();
      }),
      { status: 'fresh' },
    );
    assert.equal(item.lastAttemptAt, null);
    assert.equal(item.lastSyncedAt?.getTime(), lastSyncedAt.getTime());
    assert.equal(item.lastError, null);
  } finally {
    delegate.findUnique = originalFindUnique;
    delegate.updateMany = originalUpdateMany;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('expired consent checks keep the original dateFrom through renewal', async () => {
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
    consentCheckedAt: Date | null;
    consentCheckCompletedAt: Date | null;
    billsUnavailable: boolean;
    pendingCount: number;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<Item | null>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };
  type Database = {
    expense: { findMany: (args: unknown) => Promise<unknown[]> };
    entry: { findMany: (args: unknown) => Promise<unknown[]> };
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
    consentCheckedAt: null,
    consentCheckCompletedAt: null,
    billsUnavailable: false,
    pendingCount: 0,
  };
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const database = prisma as unknown as Database;
  const originalFindUnique = delegate.findUnique;
  const originalUpdateMany = delegate.updateMany;
  const originalExpenseFindMany = database.expense.findMany;
  const originalEntryFindMany = database.entry.findMany;
  const originalTransaction = database.$transaction;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  const windows: Array<string | undefined> = [];
  const updateItem = async ({
    where,
    data,
  }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => {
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
  const snapshot = (
    checkedAt: Date,
    consentExpired: boolean,
  ): PluggySnapshot => ({
    itemId,
    accounts: consentExpired ? [] : [{ id: 'synthetic-account', type: 'BANK' }],
    transactions: consentExpired
      ? []
      : [
          {
            accountId: 'synthetic-account',
            records: [
              {
                id: 'synthetic-movement',
                type: 'DEBIT',
                amount: 12.5,
                date: '2026-12-10',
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
      lastUpdatedAt: null,
      consentExpiresAt: new Date(
        checkedAt.getTime() +
          (consentExpired ? -60_000 : 365 * 24 * 60 * 60 * 1000),
      ).toISOString(),
      checkedAt: checkedAt.toISOString(),
    },
    billsUnavailable: [],
  });

  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;
  delegate.findUnique = async () => item;
  delegate.updateMany = updateItem;
  database.expense.findMany = async () => [];
  database.entry.findMany = async () => [];
  database.$transaction = async (run) =>
    run({
      $queryRaw: async () => [{ id: userId }],
      expense: { findMany: async () => [] },
      entry: { findMany: async () => [] },
      openFinanceProviderItem: {
        updateMany: updateItem,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          item = { ...item, ...data } as Item;
          return item;
        },
      },
      openFinanceProviderAccount: {
        upsert: async () => ({
          userId,
          providerItemId: itemId,
          providerAccountId: 'synthetic-account',
          accountType: 'BANK',
          cardId: null,
        }),
      },
      openFinanceImportAudit: {
        createMany: async () => ({ count: 1 }),
      },
    });

  try {
    const lastRead = new Date('2026-12-10T12:00:00.000Z');
    const first = await syncProviderConnection(userId, async (since) => {
      windows.push(since);
      return snapshot(lastRead, false);
    });
    assert.deepEqual(first, { status: 'synced', pendingCount: 1 });
    assert.equal(windows[0], undefined);

    item = {
      ...item,
      lastAttemptAt: lastRead,
      lastSyncedAt: lastRead,
      pendingCount: 1,
    };
    for (
      let daysAfterLastRead = 1;
      daysAfterLastRead <= 9;
      daysAfterLastRead++
    ) {
      const checkedAt = new Date(
        lastRead.getTime() + daysAfterLastRead * 24 * 60 * 60 * 1000,
      );
      item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const storedConsentExpiresAt = item.consentExpiresAt?.toISOString();
      const expired = await syncProviderConnection(
        userId,
        async (since, _shouldContinue, knownConsentExpiresAt) => {
          if (
            storedConsentExpiresAt &&
            Date.parse(storedConsentExpiresAt) <= checkedAt.getTime()
          ) {
            assert.equal(knownConsentExpiresAt, storedConsentExpiresAt);
          }
          windows.push(since);
          return snapshot(checkedAt, true);
        },
      );
      assert.deepEqual(expired, { status: 'synced', pendingCount: 1 });
      assert.equal(item.lastSyncedAt?.getTime(), lastRead.getTime());
      assert.equal(item.pendingCount, 1);
      assert.equal(item.consentCheckedAt?.getTime(), checkedAt.getTime());
      assert.equal(
        item.consentCheckCompletedAt?.getTime(),
        item.lastAttemptAt?.getTime(),
      );

      let duplicateProviderCalls = 0;
      assert.deepEqual(
        await syncProviderConnection(userId, async () => {
          duplicateProviderCalls += 1;
          return snapshot(new Date(), false);
        }),
        { status: 'fresh' },
      );
      assert.equal(duplicateProviderCalls, 0);
    }

    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    let renewalConsentExpiresAt: string | undefined;
    const storedExpiredConsent = item.consentExpiresAt?.toISOString();
    const renewed = await syncProviderConnection(
      userId,
      async (since, _shouldContinue, knownConsentExpiresAt) => {
        windows.push(since);
        renewalConsentExpiresAt = knownConsentExpiresAt;
        return snapshot(new Date(), false);
      },
    );
    assert.deepEqual(renewed, { status: 'synced', pendingCount: 1 });
    assert.equal(windows.at(-1), '2026-12-03');
    assert.equal(renewalConsentExpiresAt, storedExpiredConsent);

    // Consent first reported by /items and expiring during a /accounts backoff.
    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    let clock = Date.now() - 10_000;
    const expiresAt = new Date(clock + 500).toISOString();
    const client = createPluggyClient({
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      itemId,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetcher: async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/auth') return Response.json({ apiKey: 'key' });
        if (pathname === '/accounts') {
          return new Response('{}', {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        return Response.json({
          status: 'UPDATED',
          consentExpiresAt: expiresAt,
        });
      },
    });
    const lapsed = await syncProviderConnection(
      userId,
      (since, shouldContinue) =>
        client.getSnapshot({ since, shouldContinue: shouldContinue! }),
    );
    assert.deepEqual(lapsed, { status: 'synced', pendingCount: 1 });
    assert.equal(item.consentExpiresAt?.toISOString(), expiresAt);
    assert.equal((await getProviderConnection(userId)).consentExpired, true);

    // Consent confirmed by /items must survive a failed financial read.
    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    item.consentExpiresAt = null;
    const cursor = item.lastSyncedAt?.getTime();
    clock = Date.now() - 10_000;
    const confirmedExpiry = new Date(clock + 5_000).toISOString();
    let itemsDown = false;
    let financialCalls = 0;
    let pendingFlag: boolean | undefined = true;
    const flaky = createPluggyClient({
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      itemId,
      now: () => clock,
      sleep: async () => {},
      fetcher: async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/auth') return Response.json({ apiKey: 'key' });
        if (pathname.startsWith('/items/') && !itemsDown) {
          return Response.json({
            status: 'UPDATED',
            consentExpiresAt: confirmedExpiry,
            hasResourcesPendingAuthorization: pendingFlag,
          });
        }
        if (!pathname.startsWith('/items/')) financialCalls += 1;
        return new Response('{}', { status: 503 });
      },
    });
    const readFlaky = () =>
      syncProviderConnection(userId, (since, shouldContinue, known) =>
        flaky.getSnapshot({
          since,
          shouldContinue: shouldContinue!,
          knownConsentExpiresAt: known!,
        }),
      );
    const failed = { status: 'failed', reason: 'unavailable' };
    assert.deepEqual(await readFlaky(), failed);
    assert.equal(
      (await getProviderConnection(userId)).consentExpiresAt,
      confirmedExpiry,
    );
    assert.equal(
      (await getProviderConnection(userId)).hasResourcesPendingAuthorization,
      true,
    );
    assert.equal(item.lastSyncedAt?.getTime(), cursor);
    assert.equal(item.pendingCount, 1);

    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    item.lastError = null;
    pendingFlag = undefined;
    assert.deepEqual(await readFlaky(), failed);
    assert.equal(
      (await getProviderConnection(userId)).hasResourcesPendingAuthorization,
      true,
    );

    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    item.lastError = null;
    pendingFlag = false;
    assert.deepEqual(await readFlaky(), failed);
    assert.equal(
      (await getProviderConnection(userId)).hasResourcesPendingAuthorization,
      false,
    );

    item.lastAttemptAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    item.lastError = null;
    itemsDown = true;
    clock = Date.parse(confirmedExpiry) + 1;
    financialCalls = 0;
    assert.deepEqual(await readFlaky(), failed);
    assert.equal(financialCalls, 0);
  } finally {
    delegate.findUnique = originalFindUnique;
    delegate.updateMany = originalUpdateMany;
    database.expense.findMany = originalExpenseFindMany;
    database.entry.findMany = originalEntryFindMany;
    database.$transaction = originalTransaction;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});
