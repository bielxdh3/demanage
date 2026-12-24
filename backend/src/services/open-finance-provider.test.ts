/* eslint-disable simple-import-sort/imports -- db-env must load before the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeProviderTransaction } from '@/lib/open-finance-import';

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
};

type Preview = (
  userId: string,
  snapshot: Snapshot,
  database?: unknown,
  syncedAt?: Date,
) => Promise<{
  syncedAt: string;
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

function fakeDatabase(
  rows: LedgerRow[],
  cardId: string | null | Record<string, string | null> = null,
) {
  const auditIds = new Set<string>();
  const events: string[] = [];
  let insertNumber = 0;
  let providerItem: {
    userId: string;
    providerItemId: string;
    lastSyncedAt: Date;
  } | null = null;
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
      upsert: async (args: {
        create: {
          userId: string;
          providerItemId: string;
          lastSyncedAt: Date;
        };
        update: { lastSyncedAt?: Date };
      }) => {
        providerItem ??= { ...args.create };
        Object.assign(providerItem, args.update);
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

test('rebuilding a preview from a held snapshot keeps its bank query time', async () => {
  const createPreview = await loadPreview();
  if (!createPreview) return;

  const fetchedAt = new Date('2026-12-20T12:00:00.000Z');
  const result = await createPreview(
    'synthetic-user',
    snapshot(['transaction-1']),
    fakeDatabase([]).database,
    fetchedAt,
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
