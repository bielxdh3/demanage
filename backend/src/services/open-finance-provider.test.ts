/* eslint-disable simple-import-sort/imports -- db-env must load before the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeProviderTransaction } from '@/lib/open-finance-import';
import { createPluggyClient, PluggyApiError } from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';

type LedgerRow = {
  id: string;
  kind: 'expense' | 'entry';
  frequency: 'unica' | 'mensal' | 'semanal';
  archived: boolean;
  voided: boolean;
  amount: number;
  hasPaymentSplits: boolean;
};

type Snapshot = {
  itemId: string;
  accounts: Array<{ id: string; type: string }>;
  transactions: Array<{
    accountId: string;
    records: Array<Record<string, unknown> & { id: string }>;
  }>;
  bills: [];
  item?: {
    status: string | null;
    lastUpdatedAt: string | null;
    consentExpiresAt: string | null;
    checkedAt: string;
  } | null;
};

type Preview = (
  userId: string,
  snapshot: Snapshot,
  database?: unknown,
) => Promise<{
  transactions: Array<{
    id: string;
    amount: string;
    reconciliation: string;
    candidates: Array<{ id: string; kind: string }>;
  }>;
}>;

async function loadPreview() {
  const service =
    (await import('@/services/open-finance-provider')) as unknown as {
      createPluggyProviderPreview?: Preview;
    };
  assert.equal(typeof service.createPluggyProviderPreview, 'function');
  return service.createPluggyProviderPreview;
}

function importKey(id: string) {
  return normalizeProviderTransaction({
    provider: 'pluggy',
    itemId: 'synthetic-item',
    accountId: 'synthetic-account',
    transactionId: id,
    direction: 'debit',
    amountMagnitude: '10.00',
  }).providerImportKey;
}

function row(
  id: string,
  kind: LedgerRow['kind'],
  frequency: LedgerRow['frequency'],
  state?: 'archived' | 'voided',
  options: { amount?: number; hasPaymentSplits?: boolean } = {},
): LedgerRow {
  return {
    id,
    kind,
    frequency,
    archived: state === 'archived',
    voided: state === 'voided',
    amount: options.amount ?? 10,
    hasPaymentSplits: options.hasPaymentSplits ?? false,
  };
}

function snapshot(ids: string[]): Snapshot {
  return {
    itemId: 'synthetic-item',
    accounts: [{ id: 'synthetic-account', type: 'BANK' }],
    transactions: [
      {
        accountId: 'synthetic-account',
        records: ids.map((id) => ({
          id,
          type: 'DEBIT',
          amount: 10,
          date: '2026-12-10',
          currencyCode: 'BRL',
          status: 'POSTED',
          description: 'Compra sintética',
        })),
      },
    ],
    bills: [],
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function loadLivePreview() {
  const service =
    (await import('@/services/open-finance-provider')) as unknown as {
      getPluggyProviderPreview?: (userId: string) => Promise<unknown>;
    };
  assert.equal(typeof service.getPluggyProviderPreview, 'function');
  return service.getPluggyProviderPreview;
}

function fakeDatabase(
  rows: LedgerRow[],
  initialProviderItem: Record<string, unknown> | null = null,
) {
  const auditIds = new Set<string>();
  let insertNumber = 0;
  let providerItem = initialProviderItem ? { ...initialProviderItem } : null;
  const selected = (args: unknown, kind: LedgerRow['kind']) => {
    const where = (args as { where: Record<string, unknown> }).where;
    const includesImported = Array.isArray(where.OR)
      ? where.OR.some(
          (clause) =>
            (clause as { providerImportKey?: { not?: unknown } })
              .providerImportKey?.not === null,
        )
      : false;
    return rows
      .filter(
        (record) =>
          where.userId === 'synthetic-user' &&
          record.kind === kind &&
          ((record.frequency === 'unica' &&
            !record.archived &&
            !record.voided) ||
            (includesImported && Boolean(record.id))),
      )
      .map((record) => ({
        id: record.id,
        amount: record.amount,
        occurredAt: new Date('2026-12-10T12:00:00.000Z'),
        date: new Date('2026-12-10T12:00:00.000Z'),
        cardId: null,
        splits: record.hasPaymentSplits ? [{ id: `${record.id}-split` }] : [],
        frequency: record.frequency,
        archivedAt: record.archived
          ? new Date('2026-12-11T12:00:00.000Z')
          : null,
        voidedAt: record.voided ? new Date('2026-12-11T12:00:00.000Z') : null,
        providerImportKey: importKey(record.id),
        isInvoice: false,
      }));
  };
  const tx = {
    openFinanceProviderItem: {
      upsert: async ({
        create,
        update,
      }: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        providerItem = { ...(providerItem ?? create), ...update };
        return { userId: 'synthetic-user', pausedAt: null };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        providerItem = { ...(providerItem ?? {}), ...data };
        return providerItem;
      },
    },
    openFinanceProviderAccount: {
      upsert: async () => ({
        userId: 'synthetic-user',
        providerItemId: 'synthetic-item',
        providerAccountId: 'synthetic-account',
        accountType: 'BANK',
        cardId: null,
      }),
    },
    openFinanceImportAudit: {
      createMany: async (args: {
        data: Array<{ id?: string }>;
        skipDuplicates?: boolean;
      }) => {
        insertNumber += 1;
        args.data.forEach(({ id }, index) => {
          const key = id ?? `generated-${insertNumber}-${index}`;
          if (auditIds.has(key)) {
            if (!args.skipDuplicates) throw new Error('Duplicate audit id');
            return;
          }
          auditIds.add(key);
        });
        return { count: args.data.length };
      },
    },
  };
  return {
    auditIds,
    providerItem: () => providerItem,
    database: {
      expense: { findMany: (args: unknown) => selected(args, 'expense') },
      entry: { findMany: (args: unknown) => selected(args, 'entry') },
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    } as never,
  };
}

test('a successful preview records when the consent metadata was read', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([]);
  const consentSnapshot = snapshot(['consent-read']);
  consentSnapshot.item = {
    status: 'UPDATED',
    lastUpdatedAt: '2026-12-20T11:59:00.000Z',
    consentExpiresAt: '2027-12-20T11:59:00.000Z',
    checkedAt: '2026-12-20T12:00:00.000Z',
  };

  await createPreview('synthetic-user', consentSnapshot, fake.database);

  const state = fake.providerItem();
  assert.ok(state);
  assert.ok(state.consentCheckedAt instanceof Date);
  assert.equal(
    (state.consentCheckedAt as Date).toISOString(),
    '2026-12-20T12:00:00.000Z',
  );
});

test('a sync without consent metadata keeps the last verified time and movements', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const consentCheckedAt = new Date('2026-12-10T10:00:00.000Z');
  const consentExpiresAt = new Date('2027-12-10T10:00:00.000Z');
  const fake = fakeDatabase([], {
    userId: 'synthetic-user',
    providerItemId: 'synthetic-item',
    itemStatus: 'UPDATED',
    consentExpiresAt,
    consentCheckedAt,
  });
  const partialSnapshot = snapshot(['movement-after-metadata-outage']);
  partialSnapshot.item = null;

  const preview = await createPreview(
    'synthetic-user',
    partialSnapshot,
    fake.database,
  );

  const state = fake.providerItem();
  assert.ok(state);
  assert.equal(preview.transactions.length, 1);
  assert.ok(state.lastSyncedAt instanceof Date);
  assert.equal(state.itemStatus, 'UPDATED');
  assert.equal(state.consentExpiresAt, consentExpiresAt);
  assert.equal(state.consentCheckedAt, consentCheckedAt);
});

test('partial item metadata preserves the known expiry for a later check', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  let currentTime = Date.now();
  const consentExpiresAt = new Date(currentTime + 60_000);
  const fake = fakeDatabase([], {
    userId: 'synthetic-user',
    providerItemId: 'synthetic-item',
    consentExpiresAt,
  });
  const partialSnapshot = snapshot([]);
  partialSnapshot.item = {
    status: 'UPDATED',
    lastUpdatedAt: null,
    consentExpiresAt: null,
    checkedAt: new Date(currentTime).toISOString(),
  };

  await createPreview('synthetic-user', partialSnapshot, fake.database);

  const storedConsentExpiresAt = fake.providerItem()?.consentExpiresAt;
  assert.ok(storedConsentExpiresAt instanceof Date);
  assert.equal(storedConsentExpiresAt.getTime(), consentExpiresAt.getTime());

  const knownConsentExpiresAt = storedConsentExpiresAt.toISOString();
  for (const nextMetadata of ['partial', 'unavailable'] as const) {
    currentTime = consentExpiresAt.getTime() - 1;
    let metadataRequests = 0;
    let financialRequests = 0;
    const client = createPluggyClient({
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      itemId: 'synthetic-item',
      now: () => currentTime,
      sleep: async () => {},
      fetcher: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/auth') {
          return Response.json({ apiKey: 'synthetic-api-key' });
        }
        if (path === '/items/synthetic-item') {
          metadataRequests += 1;
          if (metadataRequests > 1 && nextMetadata === 'unavailable') {
            return new Response('{}', { status: 503 });
          }
          return Response.json({ status: 'UPDATED' });
        }
        if (path === '/accounts') {
          financialRequests += 1;
          return Response.json({ totalPages: 0, results: [] });
        }
        throw new Error(`Unexpected provider request: ${path}`);
      },
    });

    await client.getSnapshot({ knownConsentExpiresAt });
    currentTime = consentExpiresAt.getTime() + 1;

    await assert.rejects(
      client.getSnapshot({ knownConsentExpiresAt }),
      PluggyApiError,
    );
    assert.equal(financialRequests, 1);
  }
});

test('an expired consent check preserves the last financial sync and pending state', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const lastSyncedAt = new Date('2026-12-10T12:00:00.000Z');
  const previousConsentCheckedAt = new Date('2026-12-10T12:00:00.000Z');
  const fake = fakeDatabase([], {
    userId: 'synthetic-user',
    providerItemId: 'synthetic-item',
    lastSyncedAt,
    lastAttemptAt: lastSyncedAt,
    lastError: null,
    itemStatus: 'UPDATED',
    consentExpiresAt: new Date('2027-12-10T12:00:00.000Z'),
    consentCheckedAt: previousConsentCheckedAt,
    billsUnavailable: true,
    pendingCount: 4,
  });

  await createPreview(
    'synthetic-user',
    {
      itemId: 'synthetic-item',
      accounts: [],
      transactions: [],
      bills: [],
      item: {
        status: 'UPDATED',
        lastUpdatedAt: null,
        consentExpiresAt: '2026-12-20T11:59:00.000Z',
        checkedAt: '2026-12-20T12:00:00.000Z',
      },
    },
    fake.database,
  );

  const state = fake.providerItem();
  assert.ok(state);
  assert.equal((state.lastSyncedAt as Date).getTime(), lastSyncedAt.getTime());
  assert.ok((state.lastAttemptAt as Date).getTime() > lastSyncedAt.getTime());
  assert.equal(
    (state.consentCheckedAt as Date).getTime(),
    new Date('2026-12-20T12:00:00.000Z').getTime(),
  );
  assert.equal(
    (state.consentCheckCompletedAt as Date).getTime(),
    (state.lastAttemptAt as Date).getTime(),
  );
  assert.equal(state.pendingCount, 4);
  assert.equal(state.billsUnavailable, true);
  assert.equal(state.itemStatus, 'UPDATED');
  assert.equal(
    (state.consentExpiresAt as Date).toISOString(),
    '2026-12-20T11:59:00.000Z',
  );
});

test('a manual preview leaves an active daily sync reservation available', async () => {
  const getPreview = await loadLivePreview();
  if (!getPreview) return;

  const userId = 'synthetic-user';
  const itemId = 'synthetic-item';
  const reservedAt = new Date();
  const item = {
    userId,
    providerItemId: itemId,
    pausedAt: null,
    connectionRevision: 0,
    lastAttemptAt: reservedAt,
    lastSyncedAt: null,
    lastError: null,
  };
  const delegate = prisma.openFinanceProviderItem as unknown as {
    findUnique: (args: unknown) => Promise<unknown>;
  };
  const originalFindUnique = delegate.findUnique;
  const originalFetch = globalThis.fetch;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
    'PLUGGY_CLIENT_ID',
    'PLUGGY_CLIENT_SECRET',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  let providerCalls = 0;
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = userId;
  process.env.PLUGGY_ITEM_ID = itemId;
  process.env.PLUGGY_CLIENT_ID = 'synthetic-client';
  process.env.PLUGGY_CLIENT_SECRET = 'synthetic-secret';
  delegate.findUnique = async (args) => {
    const select = (args as { select: Record<string, boolean> }).select;
    assert.equal(select.lastSyncedAt, true);
    assert.equal(select.lastError, true);
    return item;
  };
  globalThis.fetch = async () => {
    providerCalls += 1;
    return new Response('{}', { status: 400 });
  };

  try {
    await assert.rejects(
      getPreview(userId),
      /sincronização diária está em andamento/,
    );
    assert.equal(providerCalls, 0);
    assert.equal(item.lastAttemptAt, reservedAt);
    assert.equal(item.lastError, null);
  } finally {
    delegate.findUnique = originalFindUnique;
    globalThis.fetch = originalFetch;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});

test('provider preview detects archived, voided, and recurring imported ledger rows as duplicates', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const ids = [
    'expense-archived',
    'expense-voided',
    'expense-recurring',
    'entry-archived',
    'entry-recurring',
  ];
  const fake = fakeDatabase([
    row(ids[0], 'expense', 'unica', 'archived'),
    row(ids[1], 'expense', 'unica', 'voided'),
    row(ids[2], 'expense', 'mensal'),
    row(ids[3], 'entry', 'unica', 'archived'),
    row(ids[4], 'entry', 'semanal'),
  ]);
  const result = await createPreview(
    'synthetic-user',
    snapshot(ids),
    fake.database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    ids.map((id) => [id, 'duplicate', [id]]),
  );
});

test('provider preview does not append duplicate audit rows for an unchanged snapshot', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([]);
  const unchangedSnapshot = snapshot(['transaction-1']);
  await createPreview('synthetic-user', unchangedSnapshot, fake.database);
  await createPreview('synthetic-user', unchangedSnapshot, fake.database);

  assert.equal(fake.auditIds.size, 1);
});

test('provider preview consolidates the same identity returned on overlapping pages', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([]);
  const overlappingSnapshot = snapshot(['transaction-1']);
  overlappingSnapshot.transactions.push({
    accountId: 'synthetic-account',
    records: [{ ...overlappingSnapshot.transactions[0].records[0] }],
  });

  const result = await createPreview(
    'synthetic-user',
    overlappingSnapshot,
    fake.database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates,
    ]),
    [['transaction-1', 'new', []]],
  );
  assert.equal(fake.auditIds.size, 1);
});

test('provider preview does not suggest split expense totals or parts as exact bank matches', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([
    row('split-expense', 'expense', 'unica', undefined, {
      amount: 100,
      hasPaymentSplits: true,
    }),
  ]);
  const splitSnapshot = snapshot(['full-expense-debit', 'cash-part-debit']);
  splitSnapshot.transactions[0].records[0].amount = 100;
  splitSnapshot.transactions[0].records[1].amount = 30;

  const result = await createPreview(
    'synthetic-user',
    splitSnapshot,
    fake.database,
  );

  assert.deepEqual(
    result.transactions.map(({ amount, reconciliation, candidates }) => [
      amount,
      reconciliation,
      candidates,
    ]),
    [
      ['-100.00', 'new', []],
      ['-30.00', 'new', []],
    ],
  );
});

test('provider preview marks conflicting copies of one identity for review deterministically', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([]);
  const conflictingSnapshot = snapshot(['transaction-1']);
  conflictingSnapshot.transactions[0].records[0].amount = 20;
  conflictingSnapshot.transactions.push({
    accountId: 'synthetic-account',
    records: [
      { ...conflictingSnapshot.transactions[0].records[0], amount: 10 },
    ],
  });

  const result = await createPreview(
    'synthetic-user',
    conflictingSnapshot,
    fake.database,
  );

  assert.deepEqual(
    result.transactions.map(({ amount, reconciliation, candidates }) => [
      amount,
      reconciliation,
      candidates,
    ]),
    [['-10.00', 'review', []]],
  );
});

test('late previews do not overwrite a newer sync or connection revision', async () => {
  const getPreview = await loadLivePreview();
  if (!getPreview) return;

  type ItemState = {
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
    billsUnavailable: boolean;
    pendingCount: number;
  };
  type ItemDelegate = {
    findUnique: (args: unknown) => Promise<unknown>;
    createMany: (args: {
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
    updateMany: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };
  type TransactionItemDelegate = Pick<
    ItemDelegate,
    'createMany' | 'updateMany'
  > & {
    upsert: (args: {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => Promise<{ userId: string; pausedAt: Date | null }>;
    update: (args: { data: Record<string, unknown> }) => Promise<unknown>;
  };
  type TestDatabase = {
    expense: { findMany: (...args: unknown[]) => Promise<unknown[]> };
    entry: { findMany: (...args: unknown[]) => Promise<unknown[]> };
    $transaction: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
  };

  const itemId = 'synthetic-item';
  const observedAttemptAt = new Date(0);
  const initialItem: ItemState = {
    userId: 'synthetic-user',
    providerItemId: itemId,
    pausedAt: null,
    connectionRevision: 0,
    lastAttemptAt: observedAttemptAt,
    lastSyncedAt: null,
    lastError: null,
    itemStatus: null,
    consentExpiresAt: null,
    consentCheckedAt: null,
    billsUnavailable: false,
    pendingCount: 0,
  };
  let item: ItemState | null = initialItem;
  const delegate = prisma.openFinanceProviderItem as unknown as ItemDelegate;
  const database = prisma as unknown as TestDatabase;
  const originalFindUnique = delegate.findUnique;
  const originalCreateMany = delegate.createMany;
  const originalUpdateMany = delegate.updateMany;
  const originalExpenseFindMany = database.expense.findMany;
  const originalEntryFindMany = database.entry.findMany;
  const originalTransaction = database.$transaction;
  const originalFetch = globalThis.fetch;
  const envNames = [
    'OPEN_FINANCE_ENABLED',
    'OPEN_FINANCE_USER_ID',
    'PLUGGY_ITEM_ID',
    'PLUGGY_CLIENT_ID',
    'PLUGGY_CLIENT_SECRET',
  ];
  const previousEnv = envNames.map((name) => process.env[name]);
  process.env.OPEN_FINANCE_ENABLED = 'true';
  process.env.OPEN_FINANCE_USER_ID = item.userId;
  process.env.PLUGGY_ITEM_ID = itemId;
  process.env.PLUGGY_CLIENT_ID = 'synthetic-client';
  process.env.PLUGGY_CLIENT_SECRET = 'synthetic-secret';

  const makeGate = () => ({ started: deferred(), release: deferred() });
  let gate = makeGate();
  let transactionGate: ReturnType<typeof makeGate> | null = null;
  let accountStatus = 403;
  let accountResults: Array<{ id: string; type: string }> = [];
  const providerRequests: string[] = [];
  delegate.findUnique = async () => item;
  delegate.createMany = async ({ data }) => {
    if (item) return { count: 0 };
    item = data as unknown as ItemState;
    return { count: 1 };
  };
  delegate.updateMany = async ({ where, data }) => {
    if (
      !item ||
      where.providerItemId !== itemId ||
      where.userId !== item.userId ||
      where.pausedAt !== null ||
      (where.connectionRevision !== undefined &&
        where.connectionRevision !== item.connectionRevision) ||
      (where.lastAttemptAt === null && item.lastAttemptAt !== null) ||
      (where.lastAttemptAt instanceof Date &&
        item.lastAttemptAt?.getTime() !== where.lastAttemptAt.getTime())
    ) {
      return { count: 0 };
    }
    item = { ...item, ...data } as ItemState;
    return { count: 1 };
  };
  database.expense.findMany = async () => [];
  database.entry.findMany = async () => [];
  const transactionItem = {
    createMany: delegate.createMany,
    updateMany: delegate.updateMany,
    upsert: async ({
      create,
      update,
    }: {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      item = { ...(item ?? create), ...update } as ItemState;
      return { userId: item.userId, pausedAt: item.pausedAt };
    },
    update: async ({ data }: { data: Record<string, unknown> }) => {
      if (!item) throw new Error('Missing synthetic provider item');
      item = { ...item, ...data } as ItemState;
      return item;
    },
  } satisfies TransactionItemDelegate;
  database.$transaction = async (run) =>
    run({ openFinanceProviderItem: transactionItem });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/auth') {
      return Response.json({ apiKey: 'synthetic-api-key' });
    }
    providerRequests.push(`${url.pathname}${url.search}`);
    if (url.pathname === `/items/${itemId}`) {
      return Response.json({
        status: 'UPDATED',
        consentExpiresAt: '2027-01-01T00:00:00.000Z',
      });
    }
    if (url.pathname === '/accounts') {
      const currentGate = gate;
      const currentStatus = accountStatus;
      currentGate.started.resolve();
      await currentGate.release.promise;
      return currentStatus === 200
        ? Response.json({ totalPages: 1, results: accountResults })
        : new Response('{}', { status: currentStatus });
    }
    if (url.pathname === '/v2/transactions') {
      if (transactionGate) {
        const currentGate = transactionGate;
        currentGate.started.resolve();
        await currentGate.release.promise;
      }
      return Response.json({ next: null, results: [] });
    }
    throw new Error(`Unexpected provider request: ${url.pathname}`);
  };

  const previews: Promise<unknown>[] = [];
  try {
    const failedPreview = getPreview(initialItem.userId);
    previews.push(failedPreview);
    await gate.started.promise;

    const newerFailureState: ItemState = {
      ...initialItem,
      lastAttemptAt: new Date(Date.now() + 10_000),
      lastSyncedAt: new Date(Date.now() + 10_000),
      lastError: null,
    };
    item = newerFailureState;

    gate.release.resolve();
    await assert.rejects(
      failedPreview,
      /Não foi possível consultar o provedor/,
    );
    assert.deepEqual(item, newerFailureState);

    accountStatus = 200;
    gate = makeGate();
    item = { ...initialItem, lastAttemptAt: new Date(0) };
    const lateSuccess = getPreview(initialItem.userId);
    previews.push(lateSuccess);
    await gate.started.promise;

    const newerSuccessState: ItemState = {
      ...initialItem,
      lastAttemptAt: new Date(Date.now() + 10_000),
      lastSyncedAt: new Date(Date.now() + 10_000),
      itemStatus: 'UPDATED',
      consentExpiresAt: new Date('2040-01-01T00:00:00.000Z'),
      billsUnavailable: true,
      pendingCount: 9,
    };
    item = newerSuccessState;
    gate.release.resolve();
    const lateSuccessOutcome = await lateSuccess.then(
      () => 'fulfilled' as const,
      () => 'rejected' as const,
    );
    const itemAfterLateSuccess = item;

    gate = makeGate();
    item = null;
    const lateFirstSuccess = getPreview(initialItem.userId);
    previews.push(lateFirstSuccess);
    await gate.started.promise;

    const newerFirstSyncState: ItemState = {
      ...newerSuccessState,
      lastAttemptAt: new Date(Date.now() + 20_000),
      lastSyncedAt: new Date(Date.now() + 20_000),
    };
    item = newerFirstSyncState;
    gate.release.resolve();
    const lateFirstSuccessOutcome = await lateFirstSuccess.then(
      () => 'fulfilled' as const,
      () => 'rejected' as const,
    );
    const itemAfterLateFirstSuccess = item;

    assert.equal(lateSuccessOutcome, 'rejected');
    assert.deepEqual(itemAfterLateSuccess, newerSuccessState);
    assert.equal(lateFirstSuccessOutcome, 'rejected');
    assert.deepEqual(itemAfterLateFirstSuccess, newerFirstSyncState);

    accountStatus = 403;
    gate = makeGate();
    const stateBeforePauseFailure: ItemState = {
      ...initialItem,
      connectionRevision: 0,
    };
    item = stateBeforePauseFailure;
    const pauseFailure = getPreview(initialItem.userId);
    previews.push(pauseFailure);
    await gate.started.promise;

    const stateAfterPauseFailure: ItemState = {
      ...stateBeforePauseFailure,
      connectionRevision: 2,
    };
    item = stateAfterPauseFailure;
    gate.release.resolve();
    await assert.rejects(pauseFailure, /Não foi possível consultar o provedor/);
    assert.deepEqual(item, stateAfterPauseFailure);

    accountStatus = 200;
    gate = makeGate();
    const stateBeforePauseSuccess: ItemState = {
      ...initialItem,
      connectionRevision: 0,
    };
    item = stateBeforePauseSuccess;
    const pauseSuccess = getPreview(initialItem.userId);
    previews.push(pauseSuccess);
    await gate.started.promise;

    const stateAfterPauseSuccess: ItemState = {
      ...stateBeforePauseSuccess,
      connectionRevision: 2,
    };
    item = stateAfterPauseSuccess;
    gate.release.resolve();
    await assert.rejects(
      pauseSuccess,
      /A conexão foi alterada ou a autorização venceu durante a prévia/,
    );
    assert.deepEqual(item, stateAfterPauseSuccess);

    accountStatus = 200;
    accountResults = [
      { id: 'first-account', type: 'BANK' },
      { id: 'second-account', type: 'BANK' },
    ];
    providerRequests.length = 0;
    gate = makeGate();
    gate.release.resolve();
    transactionGate = makeGate();
    const stateBeforeRead: ItemState = {
      ...initialItem,
      lastAttemptAt: new Date(0),
    };
    item = stateBeforeRead;
    const stoppedPreview = getPreview(initialItem.userId);
    previews.push(stoppedPreview);
    await transactionGate.started.promise;

    const pausedState: ItemState = {
      ...stateBeforeRead,
      pausedAt: new Date(),
      connectionRevision: 1,
    };
    item = pausedState;
    transactionGate.release.resolve();

    await assert.rejects(
      stoppedPreview,
      /A conexão foi alterada ou a autorização venceu durante a prévia/,
    );
    assert.deepEqual(
      providerRequests.filter((path) => path.startsWith('/v2/transactions')),
      ['/v2/transactions?accountId=first-account'],
    );
    assert.deepEqual(item, pausedState);
  } finally {
    gate.release.resolve();
    transactionGate?.release.resolve();
    await Promise.allSettled(previews);
    delegate.findUnique = originalFindUnique;
    delegate.createMany = originalCreateMany;
    delegate.updateMany = originalUpdateMany;
    database.expense.findMany = originalExpenseFindMany;
    database.entry.findMany = originalEntryFindMany;
    database.$transaction = originalTransaction;
    globalThis.fetch = originalFetch;
    envNames.forEach((name, index) => {
      if (previousEnv[index] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[index];
    });
  }
});
