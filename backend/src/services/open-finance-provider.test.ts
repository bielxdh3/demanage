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
  dueDay?: number | null;
  startsAt?: string | null;
  endsAt?: string | null;
  createdAt?: string;
  splitParts?: Array<{ amountCents: number; cardId: string | null }>;
  splitVersions?: Array<{
    cardId?: string;
    effectiveMonth: string;
    sequence: number;
    amount?: number;
    splitParts: Array<{ amountCents: number; cardId: string | null }>;
  }>;
  payments?: Array<{ month: string; amount: number; paidAt: string }>;
  providerImportKey?: string | null;
  receipt?: { amount: number; receivedAt: string };
  receiptsByMonth?: Array<{
    month: string;
    amount: number;
    receivedAt: string;
  }>;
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
  expectedVersion?: undefined,
  held?: { syncedAt: Date; rebuild?: boolean },
) => Promise<{
  syncedAt: string;
  transactions: Array<{
    id: string;
    amount: string;
    reconciliation: string;
    candidates: Array<{ id: string; kind: string }>;
  }>;
}>;

type ProviderItemRow = Record<string, unknown> & { lastSyncedAt?: Date };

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
  options: {
    amount?: number;
    hasPaymentSplits?: boolean;
    dueDay?: number | null;
    startsAt?: string | null;
    endsAt?: string | null;
    createdAt?: string;
    splitParts?: LedgerRow['splitParts'];
    splitVersions?: LedgerRow['splitVersions'];
    payments?: LedgerRow['payments'];
    providerImportKey?: string | null;
    receipt?: { amount: number; receivedAt: string };
    receiptsByMonth?: LedgerRow['receiptsByMonth'];
  } = {},
): LedgerRow {
  return {
    id,
    kind,
    frequency,
    archived: state === 'archived',
    voided: state === 'voided',
    amount: options.amount ?? 10,
    hasPaymentSplits: options.hasPaymentSplits ?? false,
    dueDay: options.dueDay,
    startsAt: options.startsAt,
    endsAt: options.endsAt,
    createdAt: options.createdAt,
    splitParts: options.splitParts,
    splitVersions: options.splitVersions,
    payments: options.payments,
    providerImportKey: options.providerImportKey,
    receipt: options.receipt,
    receiptsByMonth: options.receiptsByMonth,
  };
}

function snapshot(ids: string[], accountType = 'BANK'): Snapshot {
  return {
    itemId: 'synthetic-item',
    accounts: [{ id: 'synthetic-account', type: accountType }],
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
      getPluggyProviderPreview?: (
        userId: string,
        refresh?: boolean,
      ) => Promise<unknown>;
    };
  assert.equal(typeof service.getPluggyProviderPreview, 'function');
  return service.getPluggyProviderPreview;
}

function fakeDatabase(
  rows: LedgerRow[],
  cardId: string | null | Record<string, string | null> = null,
  initialProviderItem: Record<string, unknown> | null = null,
) {
  const auditIds = new Set<string>();
  const events: string[] = [];
  let insertNumber = 0;
  let providerItem: ProviderItemRow | null = initialProviderItem
    ? { ...initialProviderItem }
    : null;
  const providerAccounts = new Map<
    string,
    {
      userId: string;
      providerItemId: string;
      providerAccountId: string;
      accountType: string;
      cardId: string | null;
    }
  >();
  const findProviderItem = async () => providerItem;
  const selected = (args: unknown, kind: LedgerRow['kind']) => {
    const where = (args as { where: Record<string, unknown> }).where;
    const clauses = Array.isArray(where.OR) ? where.OR : [];
    const includesImported = clauses.some(
      (clause) =>
        (clause as { providerImportKey?: { not?: unknown } }).providerImportKey
          ?.not === null,
    );
    const includesRecurring = clauses.some(
      (clause) =>
        (clause as { frequency?: { not?: unknown } }).frequency?.not ===
        'unica',
    );
    return rows
      .filter(
        (record) =>
          where.userId === 'synthetic-user' &&
          record.kind === kind &&
          ((record.frequency === 'unica' &&
            !record.archived &&
            !record.voided) ||
            (includesImported && Boolean(record.id)) ||
            (includesRecurring && record.frequency !== 'unica')),
      )
      .map((record) => ({
        id: record.id,
        amount: record.amount,
        occurredAt:
          record.kind === 'expense' && record.frequency !== 'unica'
            ? null
            : new Date('2026-12-10T12:00:00.000Z'),
        date:
          record.kind === 'entry' && record.frequency !== 'unica'
            ? null
            : new Date('2026-12-10T12:00:00.000Z'),
        cardId: null,
        dueDay: record.dueDay ?? null,
        startsAt: record.startsAt ? new Date(record.startsAt) : null,
        endsAt: record.endsAt ? new Date(record.endsAt) : null,
        createdAt: new Date(record.createdAt ?? '2026-12-01T12:00:00.000Z'),
        splits: record.splitParts
          ? record.splitParts.map(({ amountCents, cardId }, index) => ({
              id: `${record.id}-split-${index}`,
              amount: amountCents / 100,
              cardId,
            }))
          : record.hasPaymentSplits
            ? [
                {
                  id: `${record.id}-split`,
                  amount: record.amount,
                  cardId: null,
                },
              ]
            : [],
        obligationVersions: (record.splitVersions ?? []).map((version) => ({
          id: `${record.id}-version-${version.sequence}`,
          expenseId: record.id,
          sequence: version.sequence,
          effectiveMonth: version.effectiveMonth,
          amount: version.amount ?? record.amount,
          cardId: version.cardId ?? null,
          splits: version.splitParts.map(({ amountCents, cardId }) => ({
            kind: cardId === null ? 'pix' : 'card',
            cardId,
            amount: (amountCents / 100).toFixed(2),
            percent: String(
              (amountCents / ((version.amount ?? record.amount) * 100)) * 100,
            ),
          })),
          createdAt: new Date('2026-12-01T12:00:00.000Z'),
        })),
        payments: (record.payments ?? []).map((payment) => ({
          month: payment.month,
          amount: payment.amount,
          paidAt: new Date(payment.paidAt),
        })),
        receipts: [
          ...(record.receipt
            ? [
                {
                  id: `${record.id}-receipt`,
                  month: '2026-12',
                  amount: record.receipt.amount,
                  receivedAt: new Date(record.receipt.receivedAt),
                },
              ]
            : []),
          ...(record.receiptsByMonth ?? []).map((receipt) => ({
            id: `${record.id}-receipt-${receipt.month}`,
            month: receipt.month,
            amount: receipt.amount,
            receivedAt: new Date(receipt.receivedAt),
          })),
        ],
        frequency: record.frequency,
        archivedAt: record.archived
          ? new Date('2026-12-11T12:00:00.000Z')
          : null,
        voidedAt: record.voided ? new Date('2026-12-11T12:00:00.000Z') : null,
        providerImportKey:
          record.providerImportKey === undefined
            ? importKey(record.id)
            : record.providerImportKey,
        isInvoice: false,
      }));
  };
  const tx = {
    $queryRaw: async () => {
      events.push('user-lock');
      return [{ id: 'synthetic-user' }];
    },
    expense: { findMany: (args: unknown) => selected(args, 'expense') },
    entry: { findMany: (args: unknown) => selected(args, 'entry') },
    openFinanceProviderItem: {
      findUnique: findProviderItem,
      createMany: async ({ data }: { data: Record<string, unknown> }) => {
        if (providerItem) return { count: 0 };
        providerItem = { pausedAt: null, ...data };
        return { count: 1 };
      },
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        providerItem = { ...providerItem, ...data };
        return { count: 1 };
      },
      upsert: async ({
        create,
        update,
      }: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        providerItem = { ...(providerItem ?? create), ...update };
        return { pausedAt: null, connectionRevision: 0, ...providerItem };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        providerItem = { ...providerItem, ...data };
        return providerItem;
      },
    },
    openFinanceProviderAccount: {
      upsert: async (args: {
        create: {
          accountType: string;
          providerAccountId: string;
          providerItemId: string;
          userId: string;
        };
        update: { accountType?: string };
      }) => {
        events.push('provider-account-write');
        const accountId = args.create.providerAccountId;
        const mapping = providerAccounts.get(accountId) ?? {
          ...args.create,
          cardId:
            cardId !== null && typeof cardId === 'object'
              ? (cardId[accountId] ?? null)
              : cardId,
        };
        Object.assign(mapping, args.update);
        providerAccounts.set(accountId, mapping);
        return mapping;
      },
    },
    openFinanceImportAudit: {
      createMany: async (args: {
        data: Array<{ id?: string }>;
        skipDuplicates?: boolean;
      }) => {
        events.push('audit-write');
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
    events,
    get providerItem() {
      return providerItem;
    },
    providerAccounts,
    database: {
      expense: { findMany: (args: unknown) => selected(args, 'expense') },
      entry: { findMany: (args: unknown) => selected(args, 'entry') },
      openFinanceProviderItem: { findUnique: findProviderItem },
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

  const state = fake.providerItem;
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
  const fake = fakeDatabase([], null, {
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

  const state = fake.providerItem;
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
  const fake = fakeDatabase([], null, {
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

  const storedConsentExpiresAt = fake.providerItem?.consentExpiresAt;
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
  const fake = fakeDatabase([], null, {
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

  const preview = await createPreview(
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

  assert.equal(
    (preview as { consentExpired?: boolean }).consentExpired,
    true,
    'an empty result must not look like a bank without movements',
  );
  const state = fake.providerItem;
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

test('provider preview reconciles one-off credits with effective receipt amount and date', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([
    row('received-income', 'entry', 'unica', undefined, {
      amount: 56.78,
      providerImportKey: null,
      receipt: {
        amount: 100,
        receivedAt: '2026-12-12T18:00:00.000Z',
      },
    }),
  ]);
  const credits = snapshot(['scheduled-credit', 'received-credit']);
  credits.transactions[0].records[0].type = 'CREDIT';
  credits.transactions[0].records[0].amount = 56.78;
  credits.transactions[0].records[1].type = 'CREDIT';
  credits.transactions[0].records[1].amount = 100;
  credits.transactions[0].records[1].date = '2026-12-12';

  const result = await createPreview('synthetic-user', credits, fake.database);

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    [
      ['scheduled-credit', 'new', []],
      ['received-credit', 'review_match', ['received-income']],
    ],
  );
});

test('monthly recurring income uses a confirmed receipt only for its competence', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const credits = snapshot([
    'historical-credit',
    'current-credit',
    'other-month-credit',
  ]);
  const [historical, current, otherMonth] = credits.transactions[0].records;
  historical.type = 'CREDIT';
  historical.amount = 3000;
  historical.date = '2026-11-08';
  current.type = 'CREDIT';
  current.amount = 4000;
  current.date = '2026-12-10';
  otherMonth.type = 'CREDIT';
  otherMonth.amount = 3000;
  otherMonth.date = '2026-10-08';

  const result = await createPreview(
    'synthetic-user',
    credits,
    fakeDatabase([
      row('monthly-salary', 'entry', 'mensal', undefined, {
        amount: 4000,
        providerImportKey: null,
        receiptsByMonth: [
          {
            month: '2026-11',
            amount: 3000,
            receivedAt: '2026-12-24T18:00:00.000Z',
          },
        ],
      }),
    ]).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    [
      ['historical-credit', 'review_recurring', ['monthly-salary']],
      ['current-credit', 'review_recurring', ['monthly-salary']],
      ['other-month-credit', 'new', []],
    ],
  );
});

test('monthly salary receipts retain only a same-date credit outside competence', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const credits = snapshot(['late-historical-credit', 'same-value-other-date']);
  const [received, otherDate] = credits.transactions[0].records;
  received.type = 'CREDIT';
  received.amount = 3000;
  received.date = '2026-12-05';
  otherDate.type = 'CREDIT';
  otherDate.amount = 3000;
  otherDate.date = '2026-12-06';

  const result = await createPreview(
    'synthetic-user',
    credits,
    fakeDatabase([
      row('monthly-salary', 'entry', 'mensal', undefined, {
        amount: 4000,
        providerImportKey: null,
        receiptsByMonth: [
          {
            month: '2026-11',
            amount: 3000,
            receivedAt: '2026-12-05T15:00:00.000Z',
          },
        ],
      }),
    ]).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    [
      ['late-historical-credit', 'review_recurring', ['monthly-salary']],
      ['same-value-other-date', 'new', []],
    ],
  );
});

test('provider preview takes the user write lock before account and audit writes', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fake = fakeDatabase([]);
  await createPreview(
    'synthetic-user',
    snapshot(['transaction-1']),
    fake.database,
  );

  const lockIndex = fake.events.indexOf('user-lock');
  const accountWriteIndex = fake.events.indexOf('provider-account-write');
  const auditWriteIndex = fake.events.indexOf('audit-write');
  assert.ok(lockIndex >= 0, 'the user row must be locked');
  assert.ok(
    lockIndex < accountWriteIndex,
    'account rows must be written after the user lock',
  );
  assert.ok(
    lockIndex < auditWriteIndex,
    'audit rows must be written after the user lock',
  );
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
      providerImportKey: null,
      splitParts: [
        { amountCents: 3000, cardId: null },
        { amountCents: 7000, cardId: 'card-1' },
      ],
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
      [
        '-30.00',
        'review_recurring',
        [{ id: 'split-expense', kind: 'expense' }],
      ],
    ],
  );
});

test('provider preview uses the recurring split version effective on the movement date', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const splitSnapshot = snapshot([
    'historical-pix-part',
    'wrong-historical-part',
    'current-pix-part',
    'off-schedule-pix-part',
  ]);
  const [historical, wrongHistorical, current, offSchedule] =
    splitSnapshot.transactions[0].records;
  historical.amount = 20;
  historical.date = '2026-11-10';
  wrongHistorical.amount = 30;
  wrongHistorical.date = '2026-11-10';
  current.amount = 30;
  current.date = '2026-12-10';
  offSchedule.amount = 30;
  offSchedule.date = '2026-12-09';

  const result = await createPreview(
    'synthetic-user',
    splitSnapshot,
    fakeDatabase([
      row('monthly-split', 'expense', 'mensal', undefined, {
        amount: 100,
        hasPaymentSplits: true,
        providerImportKey: null,
        dueDay: 10,
        startsAt: '2026-10-01T12:00:00.000Z',
        createdAt: '2026-10-01T12:00:00.000Z',
        splitParts: [
          { amountCents: 3000, cardId: null },
          { amountCents: 7000, cardId: 'card-1' },
        ],
        splitVersions: [
          {
            effectiveMonth: '2026-10',
            sequence: 1,
            splitParts: [
              { amountCents: 2000, cardId: null },
              { amountCents: 8000, cardId: 'card-1' },
            ],
          },
          {
            effectiveMonth: '2026-12',
            sequence: 2,
            splitParts: [
              { amountCents: 3000, cardId: null },
              { amountCents: 7000, cardId: 'card-1' },
            ],
          },
        ],
      }),
    ]).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    [
      ['historical-pix-part', 'review_recurring', ['monthly-split']],
      ['wrong-historical-part', 'new', []],
      ['current-pix-part', 'review_recurring', ['monthly-split']],
      ['off-schedule-pix-part', 'new', []],
    ],
  );
});

test('provider preview holds a recurring PIX split paid after its due date', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const paidAtSnapshot = snapshot([
    'paid-after-due',
    'same-value-other-date',
    'other-value-same-date',
  ]);
  const [paidAfterDue, otherDate, otherAmount] =
    paidAtSnapshot.transactions[0].records;
  paidAfterDue.amount = 30;
  paidAfterDue.date = '2026-12-12';
  otherDate.amount = 30;
  otherDate.date = '2026-12-13';
  otherAmount.amount = 31;
  otherAmount.date = '2026-12-12';

  const result = await createPreview(
    'synthetic-user',
    paidAtSnapshot,
    fakeDatabase([
      row('monthly-split', 'expense', 'mensal', undefined, {
        amount: 100,
        hasPaymentSplits: true,
        providerImportKey: null,
        dueDay: 10,
        startsAt: '2026-10-01T12:00:00.000Z',
        createdAt: '2026-10-01T12:00:00.000Z',
        splitParts: [
          { amountCents: 3000, cardId: null },
          { amountCents: 7000, cardId: 'card-1' },
        ],
        splitVersions: [
          {
            effectiveMonth: '2026-10',
            sequence: 1,
            splitParts: [
              { amountCents: 2000, cardId: null },
              { amountCents: 8000, cardId: 'card-1' },
            ],
          },
          {
            effectiveMonth: '2026-12',
            sequence: 2,
            splitParts: [
              { amountCents: 3000, cardId: null },
              { amountCents: 7000, cardId: 'card-1' },
            ],
          },
        ],
        payments: [
          {
            month: '2026-12',
            amount: 30,
            paidAt: '2026-12-13T02:30:00.000Z',
          },
        ],
      }),
    ]).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation, candidates }) => [
      id,
      reconciliation,
      candidates.map(({ id: candidateId }) => candidateId),
    ]),
    [
      ['paid-after-due', 'review_recurring', ['monthly-split']],
      ['same-value-other-date', 'new', []],
      ['other-value-same-date', 'new', []],
    ],
  );
});

test('provider preview retains a historical full card allocation on its card', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const cardSnapshot = snapshot(
    ['historical-card-charge', 'same-amount-on-another-card'],
    'CREDIT',
  );
  for (const record of cardSnapshot.transactions[0].records) {
    record.amount = 100;
    record.date = '2026-11-10';
  }
  cardSnapshot.accounts.push({ id: 'synthetic-other-account', type: 'CREDIT' });
  const [historicalCardCharge, sameAmountOnAnotherCard] =
    cardSnapshot.transactions[0].records;
  cardSnapshot.transactions = [
    { accountId: 'synthetic-account', records: [historicalCardCharge] },
    {
      accountId: 'synthetic-other-account',
      records: [sameAmountOnAnotherCard],
    },
  ];

  const result = await createPreview(
    'synthetic-user',
    cardSnapshot,
    fakeDatabase(
      [
        row('monthly-subscription', 'expense', 'mensal', undefined, {
          amount: 120,
          hasPaymentSplits: true,
          providerImportKey: null,
          dueDay: 10,
          startsAt: '2026-10-01T12:00:00.000Z',
          createdAt: '2026-10-01T12:00:00.000Z',
          splitParts: [{ amountCents: 12_000, cardId: 'card-1' }],
          splitVersions: [
            {
              effectiveMonth: '2026-10',
              sequence: 1,
              amount: 100,
              splitParts: [{ amountCents: 10_000, cardId: 'card-1' }],
            },
            {
              effectiveMonth: '2026-12',
              sequence: 2,
              amount: 120,
              splitParts: [{ amountCents: 12_000, cardId: 'card-1' }],
            },
          ],
        }),
      ],
      {
        'synthetic-account': 'card-1',
        'synthetic-other-account': 'card-2',
      },
    ).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation }) => [id, reconciliation]),
    [
      ['historical-card-charge', 'review_recurring'],
      ['same-amount-on-another-card', 'new'],
    ],
  );
});

test('provider preview retains a historical legacy card version without split rows', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const cardSnapshot = snapshot(
    ['historical-card-charge', 'same-amount-on-another-card'],
    'CREDIT',
  );
  for (const record of cardSnapshot.transactions[0].records) {
    record.amount = 100;
    record.date = '2026-11-10';
  }
  cardSnapshot.accounts.push({ id: 'synthetic-other-account', type: 'CREDIT' });
  const [historicalCardCharge, sameAmountOnAnotherCard] =
    cardSnapshot.transactions[0].records;
  cardSnapshot.transactions = [
    { accountId: 'synthetic-account', records: [historicalCardCharge] },
    {
      accountId: 'synthetic-other-account',
      records: [sameAmountOnAnotherCard],
    },
  ];

  const result = await createPreview(
    'synthetic-user',
    cardSnapshot,
    fakeDatabase(
      [
        row('monthly-subscription', 'expense', 'mensal', undefined, {
          amount: 120,
          hasPaymentSplits: true,
          providerImportKey: null,
          dueDay: 10,
          startsAt: '2026-10-01T12:00:00.000Z',
          createdAt: '2026-10-01T12:00:00.000Z',
          splitParts: [{ amountCents: 12_000, cardId: 'card-1' }],
          splitVersions: [
            {
              effectiveMonth: '2026-10',
              sequence: 1,
              amount: 100,
              cardId: 'card-1',
              splitParts: [],
            },
            {
              effectiveMonth: '2026-12',
              sequence: 2,
              amount: 120,
              splitParts: [{ amountCents: 12_000, cardId: 'card-1' }],
            },
          ],
        }),
      ],
      {
        'synthetic-account': 'card-1',
        'synthetic-other-account': 'card-2',
      },
    ).database,
  );

  assert.deepEqual(
    result.transactions.map(({ id, reconciliation }) => [id, reconciliation]),
    [
      ['historical-card-charge', 'review_recurring'],
      ['same-amount-on-another-card', 'new'],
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

test('a held snapshot is refused after a later read was recorded', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const heldAt = new Date(Date.now() - 60_000);
  const fake = fakeDatabase([]);
  // The daily sync records its read without touching the held snapshot.
  await createPreview(
    'synthetic-user',
    snapshot(['transaction-1']),
    fake.database,
  );

  await assert.rejects(
    createPreview(
      'synthetic-user',
      snapshot(['transaction-1']),
      fake.database,
      undefined,
      { syncedAt: heldAt, rebuild: true },
    ),
    /leitura mais recente/,
  );
});

test(
  'a newer refresh still succeeds when an older one records around it',
  { timeout: 5000 },
  async () => {
    const service =
      (await import('@/services/open-finance-provider')) as unknown as {
        getPluggyProviderPreview: (
          userId: string,
          refresh?: boolean,
          database?: unknown,
        ) => Promise<{ transactions: Array<{ amount: string }> }>;
      };
    const previousEnv = { ...process.env };
    const previousFetch = globalThis.fetch;
    const userId = 'synthetic-refresh-user';
    let amount = 12.34;
    const fake = fakeDatabase([]);
    const base = fake.database as unknown as {
      $transaction: (run: unknown) => Promise<unknown>;
    };
    const olderDone: { resolve?: () => void } = {};
    const olderFinished = new Promise<void>((resolve) => {
      olderDone.resolve = resolve;
    });
    const newerStarted: { resolve?: () => void } = {};
    const newerInLock = new Promise<void>((resolve) => {
      newerStarted.resolve = resolve;
    });
    let calls = 0;
    let newer: Promise<{ transactions: Array<{ amount: string }> }> | undefined;
    // Older takes the lock, then the newer refresh takes it before the older
    // one does anything else.
    const database = {
      ...(fake.database as object),
      $transaction: async (run: unknown) => {
        calls += 1;
        const call = calls;
        const result = await base.$transaction(run);
        if (call === 1) {
          amount = 15.99;
          newer = service.getPluggyProviderPreview(userId, true, database);
          newer.catch(() => {});
          await newerInLock;
        }
        if (call === 2) {
          // The newer refresh resumes only after the older one has finished.
          newerStarted.resolve?.();
          await olderFinished;
        }
        return result;
      },
    };

    try {
      Object.assign(process.env, {
        OPEN_FINANCE_ENABLED: 'true',
        OPEN_FINANCE_USER_ID: userId,
        PLUGGY_CLIENT_ID: 'synthetic-client',
        PLUGGY_CLIENT_SECRET: 'synthetic-secret',
        PLUGGY_ITEM_ID: 'synthetic-item',
      });
      globalThis.fetch = async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/auth')
          return Response.json({ apiKey: 'synthetic-key' });
        if (pathname.startsWith('/items/'))
          return Response.json({ status: 'UPDATED' });
        if (pathname === '/accounts')
          return Response.json({
            results: [{ id: 'synthetic-account', type: 'BANK' }],
            totalPages: 1,
          });
        if (pathname === '/bills')
          return Response.json({ results: [], totalPages: 1 });
        return Response.json({
          results: [
            {
              id: 'debit',
              type: 'DEBIT',
              amount,
              date: '2026-12-10',
              currencyCode: 'BRL',
              status: 'POSTED',
              description: 'Movimento sintético',
            },
          ],
          next: null,
        });
      };

      // The older one may win or lose; the newer one must not.
      await service
        .getPluggyProviderPreview(userId, true, database)
        .catch(() => {});
      olderDone.resolve?.();
      assert.ok(newer);
      assert.equal((await newer).transactions[0]?.amount, '-15.99');
    } finally {
      olderDone.resolve?.();
      await Promise.allSettled([newer]);
      globalThis.fetch = previousFetch;
      process.env = previousEnv;
    }
  },
);

test('rebuilding a preview from a held snapshot keeps its bank query time', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fetchedAt = new Date('2026-12-20T12:00:00.000Z');
  const result = await createPreview(
    'synthetic-user',
    snapshot(['transaction-1']),
    fakeDatabase([]).database,
    undefined,
    { syncedAt: fetchedAt, rebuild: true },
  );

  assert.equal(result.syncedAt, fetchedAt.toISOString());
});

test(
  'provider snapshots stay in query order and remain hidden until the user lock',
  { timeout: 5000 },
  async () => {
    const service =
      (await import('@/services/open-finance-provider')) as unknown as {
        getPluggyProviderPreview?: (
          userId: string,
          refresh?: boolean,
          database?: unknown,
        ) => Promise<{
          syncedAt: string;
          transactions: Array<{ id: string; amount: string }>;
        }>;
      };
    assert.ok(service.getPluggyProviderPreview);
    const getPreview = service.getPluggyProviderPreview;
    const previousEnv = { ...process.env };
    const previousFetch = globalThis.fetch;
    const userId = 'synthetic-user';
    const itemId = 'synthetic-item';
    let amount = 12.34;
    let accountTypes: string[] = [];
    let holdTransactions = false;
    let blockedTransactions = 0;
    const deferred = () => {
      let resolve = () => {};
      const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    };
    let transactionGates: Array<ReturnType<typeof deferred>> = [];
    let firstBlockedTransaction = deferred();
    let secondBlockedTransaction = deferred();
    let responseAmounts: number[] = [];
    const fake = fakeDatabase([]);
    const baseDatabase = fake.database as unknown as {
      $transaction: (
        run: (client: unknown) => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const database = {
      ...(fake.database as object),
      $transaction: async (run: (client: unknown) => Promise<unknown>) => {
        if (holdTransactions) {
          blockedTransactions += 1;
          if (blockedTransactions === 1) firstBlockedTransaction.resolve();
          if (blockedTransactions === 2) secondBlockedTransaction.resolve();
          await transactionGates[blockedTransactions - 1]?.promise;
        }
        return baseDatabase.$transaction(run);
      },
    };
    let refreshRequest:
      | Promise<{
          syncedAt: string;
          transactions: Array<{ id: string; amount: string }>;
        }>
      | undefined;
    let previewDuringRefresh:
      | Promise<{ transactions: Array<{ id: string; amount: string }> }>
      | undefined;
    let olderRefreshRequest:
      | Promise<{ transactions: Array<{ id: string; amount: string }> }>
      | undefined;

    try {
      Object.assign(process.env, {
        OPEN_FINANCE_ENABLED: 'true',
        OPEN_FINANCE_USER_ID: userId,
        PLUGGY_CLIENT_ID: 'synthetic-client',
        PLUGGY_CLIENT_SECRET: 'synthetic-secret',
        PLUGGY_ITEM_ID: itemId,
      });
      globalThis.fetch = async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/auth')
          return Response.json({ apiKey: 'synthetic-key' });
        if (pathname === '/accounts') {
          return Response.json({
            results: [
              {
                id: 'synthetic-account',
                type: accountTypes.shift() ?? 'BANK',
              },
            ],
            totalPages: 1,
          });
        }
        if (pathname.startsWith('/items/')) {
          return Response.json({ status: 'UPDATED' });
        }
        if (pathname === '/bills') {
          return Response.json({ results: [], totalPages: 1 });
        }
        const snapshotAmount = responseAmounts.shift() ?? amount;
        return Response.json({
          results: [
            {
              id: 'debit',
              type: 'DEBIT',
              amount: snapshotAmount,
              date: '2026-12-10',
              currencyCode: 'BRL',
              status: 'POSTED',
              description: 'Movimento sintético',
            },
          ],
          next: null,
        });
      };

      const initial = await getPreview(userId, false, database);
      assert.equal(initial.transactions[0]?.amount, '-12.34');

      const initialSyncedAt = fake.providerItem?.lastSyncedAt;
      assert.ok(initialSyncedAt);
      await new Promise((resolve) => setTimeout(resolve, 5));
      amount = 15.99;
      accountTypes = ['CREDIT'];
      holdTransactions = true;
      const refreshCacheGate = deferred();
      const cachedPreviewGate = deferred();
      transactionGates = [refreshCacheGate, cachedPreviewGate];
      refreshRequest = getPreview(userId, true, database);
      await firstBlockedTransaction.promise;

      previewDuringRefresh = getPreview(userId, false, database);
      await secondBlockedTransaction.promise;

      holdTransactions = false;
      refreshCacheGate.resolve();
      const refreshed = await refreshRequest;
      assert.ok(fake.providerItem?.lastSyncedAt);
      assert.ok(fake.providerItem.lastSyncedAt > initialSyncedAt);
      assert.equal(
        fake.providerItem.lastSyncedAt.toISOString(),
        refreshed.syncedAt,
      );
      assert.equal(
        fake.providerAccounts.get('synthetic-account')?.accountType,
        'CREDIT',
      );

      cachedPreviewGate.resolve();
      assert.ok(previewDuringRefresh);
      const duringRefresh = await previewDuringRefresh;
      assert.equal(
        duringRefresh.transactions[0]?.amount,
        '-12.34',
        'a provider response waiting for the user lock is not yet the reviewed snapshot',
      );
      assert.equal(refreshed.transactions[0]?.amount, '-15.99');
      assert.equal(
        fake.providerItem.lastSyncedAt.toISOString(),
        refreshed.syncedAt,
      );
      assert.equal(
        fake.providerAccounts.get('synthetic-account')?.accountType,
        'CREDIT',
      );

      responseAmounts = [12.34, 18.76];
      accountTypes = [];
      blockedTransactions = 0;
      transactionGates = [deferred()];
      firstBlockedTransaction = deferred();
      secondBlockedTransaction = deferred();
      holdTransactions = true;
      olderRefreshRequest = getPreview(userId, true, database);
      await firstBlockedTransaction.promise;

      holdTransactions = false;
      const newerRefresh = await getPreview(userId, true, database);
      assert.equal(newerRefresh.transactions[0]?.amount, '-18.76');
      transactionGates[0]?.resolve();
      assert.ok(olderRefreshRequest);
      await assert.rejects(olderRefreshRequest, /consulta mais recente/);

      const latestPreview = await getPreview(userId, false, database);
      assert.equal(
        latestPreview.transactions[0]?.amount,
        '-18.76',
        'the slower earlier query cannot replace the newer reviewed snapshot',
      );
    } finally {
      holdTransactions = false;
      transactionGates.forEach(({ resolve }) => resolve());
      await Promise.allSettled(
        [refreshRequest, previewDuringRefresh, olderRefreshRequest].filter(
          (request): request is NonNullable<typeof request> => Boolean(request),
        ),
      );
      globalThis.fetch = previousFetch;
      process.env = previousEnv;
    }
  },
);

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
    run({
      // The ledger is read under the user lock, inside the same transaction.
      $queryRaw: async () => [{ id: initialItem.userId }],
      expense: database.expense,
      entry: database.entry,
      openFinanceProviderItem: transactionItem,
    });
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
    const failedPreview = getPreview(initialItem.userId, true);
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
    const lateSuccess = getPreview(initialItem.userId, true);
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
    const lateFirstSuccess = getPreview(initialItem.userId, true);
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
    const pauseFailure = getPreview(initialItem.userId, true);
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
    const pauseSuccess = getPreview(initialItem.userId, true);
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
    const stoppedPreview = getPreview(initialItem.userId, true);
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

test('provider preview collects the snapshot keys once, however many movements it has', async (t) => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const keys = Map.prototype.keys;
  let collected = 0;
  t.mock.method(Map.prototype, 'keys', function (this: Map<unknown, unknown>) {
    if (String(this.entries().next().value?.[0]).startsWith('pluggy:')) {
      collected += 1;
    }
    return keys.call(this);
  });

  await createPreview(
    'synthetic-user',
    snapshot(['one', 'two', 'three']),
    fakeDatabase([]).database,
  );

  assert.equal(collected, 1);
});

test('a possible duplicate is confirmed only for the exact candidates that were shown', async () => {
  const service = await import('@/services/open-finance-provider');
  const check = Reflect.get(service, 'sameCandidatesAsShown');
  assert.equal(typeof check, 'function');
  const current = [{ id: 'a' }, { id: 'b' }];

  assert.equal(check(current, ['a', 'b']), true);
  assert.equal(check(current, ['b', 'a']), true);
  // One added or removed since the screen was drawn, even keeping the first.
  assert.equal(check(current, ['a']), false);
  assert.equal(check(current, ['a', 'b', 'c']), false);
  assert.equal(check(current, ['a', 'c']), false);
  assert.equal(check(current, undefined), false);
});

test('a tab opened before candidateIds existed still confirms what candidateId determines', async () => {
  const { sameCandidatesAsShown } =
    await import('@/services/open-finance-provider');
  const one = [{ id: 'a' }];

  assert.equal(sameCandidatesAsShown([], undefined, 'new'), true);
  assert.equal(sameCandidatesAsShown(one, undefined, 'review_match'), true);
  assert.equal(
    sameCandidatesAsShown(one, undefined, 'review_possible_duplicate'),
    false,
  );
  assert.equal(
    sameCandidatesAsShown([...one, { id: 'b' }], undefined, 'review_match'),
    false,
  );
});
