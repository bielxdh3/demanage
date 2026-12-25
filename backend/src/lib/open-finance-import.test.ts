import assert from 'node:assert/strict';
import test from 'node:test';

import * as openFinanceImport from '@/lib/open-finance-import';
import {
  type ExistingLedgerRecord,
  normalizePluggyTransaction,
  normalizeProviderTransaction,
  reconcileProviderTransaction,
} from '@/lib/open-finance-import';

const syntheticProviderPages = [
  [
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-001',
      direction: 'debit',
      amountMagnitude: '25.40',
      billId: 'synthetic-bill-001',
    },
  ],
  [
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-002',
      direction: 'credit',
      amountMagnitude: '130.00',
    },
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-001',
      direction: 'debit',
      amountMagnitude: '25.40',
    },
  ],
] as const;

const normalizedDeliveries = syntheticProviderPages
  .flatMap((page) => page)
  .map(normalizeProviderTransaction);

const reorderedNormalizedDeliveries = [...syntheticProviderPages]
  .reverse()
  .flatMap((page) => [...page])
  .map(normalizeProviderTransaction);

test('provider record identity is stable across pages and duplicate delivery', () => {
  assert.equal(
    normalizedDeliveries[0].recordIdentity,
    normalizedDeliveries[2].recordIdentity,
  );
  assert.notEqual(
    normalizedDeliveries[0].recordIdentity,
    normalizedDeliveries[1].recordIdentity,
  );
  assert.equal(
    new Set(normalizedDeliveries.map((record) => record.recordIdentity)).size,
    2,
  );

  assert.notEqual(
    normalizeProviderTransaction({
      ...syntheticProviderPages[0][0],
      accountId: 'synthetic-account-002',
    }).recordIdentity,
    normalizedDeliveries[0].recordIdentity,
  );
  assert.notEqual(
    normalizeProviderTransaction({
      ...syntheticProviderPages[0][0],
      provider: 'synthetic-other-bank',
    }).recordIdentity,
    normalizedDeliveries[0].recordIdentity,
  );
});

test('overlapping pages retain identity when optional bill data differs and order changes', () => {
  const normalizedRecordMultiset = (records: typeof normalizedDeliveries) =>
    records
      .map(({ recordIdentity, signedAmount, billId }) => [
        recordIdentity,
        signedAmount,
        billId,
      ])
      .map((record) => JSON.stringify(record))
      .sort();

  assert.deepEqual(
    normalizedRecordMultiset(reorderedNormalizedDeliveries),
    normalizedRecordMultiset(normalizedDeliveries),
  );
  assert.equal(
    normalizedDeliveries[0].recordIdentity,
    normalizedDeliveries[2].recordIdentity,
  );
  assert.equal(normalizedDeliveries[0].billId, 'synthetic-bill-001');
  assert.equal(normalizedDeliveries[2].billId, null);
  assert.equal(
    new Set(normalizedDeliveries.map((record) => record.recordIdentity)).size,
    2,
  );
});

test('provider direction determines the signed amount exactly', () => {
  assert.equal(normalizedDeliveries[0].signedAmount, '-25.40');
  assert.equal(normalizedDeliveries[1].signedAmount, '130.00');
});

test('missing provider bill data is represented explicitly', () => {
  assert.equal(normalizedDeliveries[0].billId, 'synthetic-bill-001');
  assert.equal(normalizedDeliveries[1].billId, null);
});

test('Pluggy import identity and content fingerprint are stable and separate', () => {
  const transaction = normalizeProviderTransaction({
    provider: 'pluggy',
    itemId: 'sandbox-item-001',
    accountId: 'sandbox-account-001',
    transactionId: 'sandbox-transaction-001',
    direction: 'debit',
    amountMagnitude: '25.40',
    date: '2026-12-10',
    currency: 'BRL',
    status: 'POSTED',
    description: '  Padaria   de Teste ',
  });

  assert.equal(
    transaction.providerImportKey,
    'pluggy:147b03eb8f484978591898eff929a0a85e861343ea0a95aad91983745d6cf45a',
  );
  assert.equal(
    transaction.fingerprint,
    '1bbe3c8680cf1de588884b6544e03707eaa1549d6e010957a00a64a1b9c91cc7',
  );
  assert.equal(transaction.signedAmount, '-25.40');
});

test('server-side Pluggy adapter follows every page with one synthetic API key', async () => {
  const exports = openFinanceImport as unknown as {
    createPluggyClient?: (config: {
      clientId: string;
      clientSecret: string;
      itemId: string;
      baseUrl: string;
      fetcher: typeof fetch;
      now: () => number;
    }) => {
      getSnapshot: () => Promise<{
        accounts: Array<{ id: string; type: string }>;
        transactions: Array<{
          accountId: string;
          records: Array<{ id: string }>;
        }>;
        bills: Array<{ accountId: string; records: Array<{ id: string }> }>;
      }>;
    };
  };
  assert.equal(typeof exports.createPluggyClient, 'function');
  if (!exports.createPluggyClient) return;

  const requests: Array<{ path: string; apiKey: string | null }> = [];
  let authRequests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const apiKey = new Headers(init?.headers).get('X-API-KEY');
    requests.push({ path, apiKey });

    if (url.pathname === '/auth') {
      authRequests += 1;
      return Response.json({ apiKey: 'synthetic-pluggy-api-key' });
    }
    if (url.pathname === '/accounts' && url.searchParams.get('page') === '1') {
      return Response.json({
        page: 1,
        totalPages: 2,
        results: [{ id: 'synthetic-bank-account', type: 'BANK' }],
      });
    }
    if (url.pathname === '/accounts') {
      return Response.json({
        page: 2,
        totalPages: 2,
        results: [{ id: 'synthetic-card-account', type: 'CREDIT' }],
      });
    }
    if (url.pathname === '/v2/transactions' && !url.searchParams.has('after')) {
      return Response.json({
        results: [{ id: 'synthetic-bank-transaction-1' }],
        next: '?accountId=synthetic-bank-account&after=synthetic-cursor',
      });
    }
    if (url.pathname === '/v2/transactions') {
      return Response.json({
        results: [{ id: 'synthetic-bank-transaction-2' }],
        next: null,
      });
    }
    if (url.pathname === '/bills' && url.searchParams.get('page') === '1') {
      return Response.json({
        page: 1,
        totalPages: 2,
        results: [{ id: 'synthetic-bill-1' }],
      });
    }
    if (url.pathname === '/bills') {
      return Response.json({
        page: 2,
        totalPages: 2,
        results: [{ id: 'synthetic-bill-2' }],
      });
    }
    throw new Error(`Unexpected synthetic request: ${path}`);
  };

  const client = exports.createPluggyClient({
    clientId: 'synthetic-client-id',
    clientSecret: 'synthetic-client-secret',
    itemId: 'synthetic-item-id',
    baseUrl: 'https://pluggy.synthetic.invalid',
    fetcher,
    now: () => 1_000,
  });
  const snapshot = await client.getSnapshot();

  assert.equal(snapshot.accounts.length, 2);
  assert.equal(snapshot.transactions[0].records.length, 2);
  assert.equal(snapshot.bills[0].records.length, 2);
  assert.equal(authRequests, 1);
  assert.ok(
    requests.some(
      ({ path }) =>
        path === '/accounts?itemId=synthetic-item-id&page=1&pageSize=500',
    ),
  );
  assert.ok(
    requests.some(
      ({ path }) =>
        path === '/accounts?itemId=synthetic-item-id&page=2&pageSize=500',
    ),
  );
  assert.ok(
    requests.some(
      ({ path }) =>
        path === '/v2/transactions?accountId=synthetic-bank-account',
    ),
  );
  assert.ok(
    requests.some(
      ({ path }) =>
        path ===
        '/v2/transactions?accountId=synthetic-bank-account&after=synthetic-cursor',
    ),
  );
  assert.ok(
    requests.some(
      ({ path }) =>
        path === '/bills?accountId=synthetic-card-account&page=2&pageSize=500',
    ),
  );
  assert.ok(
    requests.filter(({ apiKey }) => apiKey === 'synthetic-pluggy-api-key')
      .length >= 6,
  );
});

test('Pluggy API failures do not expose response bodies or server credentials', async () => {
  const exports = openFinanceImport as unknown as {
    createPluggyClient?: (config: {
      clientId: string;
      clientSecret: string;
      itemId: string;
      fetcher: typeof fetch;
    }) => { getAccounts: () => Promise<unknown> };
  };
  assert.equal(typeof exports.createPluggyClient, 'function');
  if (!exports.createPluggyClient) return;

  const client = exports.createPluggyClient({
    clientId: 'synthetic-client-id',
    clientSecret: 'synthetic-client-secret',
    itemId: 'synthetic-item-id',
    fetcher: async (input) => {
      const url = new URL(String(input));
      return url.pathname === '/auth'
        ? Response.json({ apiKey: 'synthetic-api-key' })
        : Response.json(
            { message: 'synthetic-client-secret' },
            { status: 401 },
          );
    },
  });

  await assert.rejects(client.getAccounts(), (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.equal(String(error).includes('synthetic-client-secret'), false);
    assert.equal(String(error).includes('synthetic-api-key'), false);
    return true;
  });
});

test('empty Pluggy account pages are valid and do not trigger a fake page failure', async () => {
  const exports = openFinanceImport as unknown as {
    createPluggyClient?: (config: {
      clientId: string;
      clientSecret: string;
      itemId: string;
      fetcher: typeof fetch;
    }) => { getAccounts: () => Promise<unknown> };
  };
  assert.equal(typeof exports.createPluggyClient, 'function');
  if (!exports.createPluggyClient) return;

  const client = exports.createPluggyClient({
    clientId: 'synthetic-client-id',
    clientSecret: 'synthetic-client-secret',
    itemId: 'synthetic-item-id',
    fetcher: async (input) => {
      const url = new URL(String(input));
      return url.pathname === '/auth'
        ? Response.json({ apiKey: 'synthetic-api-key' })
        : Response.json({ page: 1, totalPages: 0, results: [] });
    },
  });

  assert.deepEqual(await client.getAccounts(), []);
});

test('reconciliation only suggests exact one-off matches and holds pending or ambiguous rows', () => {
  const exports = openFinanceImport as unknown as {
    reconcileProviderTransaction?: (
      transaction: ReturnType<typeof normalizeProviderTransaction> & {
        direction: 'credit' | 'debit';
        date: string;
        status: string;
      },
      context: {
        accountType: 'BANK' | 'CREDIT';
        cardId: string | null;
        existing: Array<{
          id: string;
          kind: 'expense' | 'entry';
          amountCents: number;
          date: string;
          frequency: 'unica' | 'mensal';
          cardId: string | null;
          providerImportKey?: string | null;
          isInvoice?: boolean;
          archivedAt?: string | null;
          voidedAt?: string | null;
        }>;
      },
    ) => { status: string; candidates: Array<{ id: string }> };
  };
  assert.equal(typeof exports.reconcileProviderTransaction, 'function');
  if (!exports.reconcileProviderTransaction) return;

  const expense = {
    id: 'synthetic-expense-1',
    kind: 'expense' as const,
    amountCents: 2540,
    date: '2026-12-10',
    frequency: 'unica' as const,
    cardId: null,
  };
  const bankDebit = {
    ...normalizeProviderTransaction({
      provider: 'pluggy',
      itemId: 'sandbox-item-001',
      accountId: 'sandbox-bank-account',
      transactionId: 'sandbox-bank-transaction',
      direction: 'debit' as const,
      amountMagnitude: '25.40',
      date: '2026-12-10',
      currency: 'BRL',
      status: 'POSTED',
      description: 'Padaria de Teste',
    }),
    direction: 'debit' as const,
    date: '2026-12-10',
    status: 'POSTED',
  };
  const reconcile = exports.reconcileProviderTransaction;

  assert.deepEqual(
    reconcile(bankDebit, {
      accountType: 'BANK',
      cardId: null,
      existing: [expense],
    }),
    {
      status: 'review_match',
      candidates: [{ id: 'synthetic-expense-1', kind: 'expense' }],
    },
  );
  assert.deepEqual(
    reconcile(
      { ...bankDebit, status: 'PENDING' },
      { accountType: 'BANK', cardId: null, existing: [expense] },
    ),
    { status: 'pending', candidates: [] },
  );
  assert.deepEqual(
    reconcile(bankDebit, {
      accountType: 'BANK',
      cardId: null,
      existing: [expense, { ...expense, id: 'synthetic-expense-2' }],
    }),
    {
      status: 'ambiguous',
      candidates: [
        { id: 'synthetic-expense-1', kind: 'expense' },
        { id: 'synthetic-expense-2', kind: 'expense' },
      ],
    },
  );
  assert.deepEqual(
    reconcile(bankDebit, {
      accountType: 'BANK',
      cardId: null,
      existing: [
        { ...expense, providerImportKey: bankDebit.providerImportKey },
      ],
    }),
    {
      status: 'duplicate',
      candidates: [{ id: 'synthetic-expense-1', kind: 'expense' }],
    },
  );
  assert.deepEqual(
    reconcile(bankDebit, {
      accountType: 'BANK',
      cardId: null,
      existing: [
        {
          ...expense,
          id: 'synthetic-card-invoice',
          cardId: 'synthetic-card-1',
          isInvoice: true,
        },
      ],
    }),
    {
      status: 'review_invoice_payment',
      candidates: [{ id: 'synthetic-card-invoice', kind: 'expense' }],
    },
  );
  assert.deepEqual(
    reconcile(
      { ...bankDebit, description: 'Pagamento da fatura do Cartão' },
      {
        accountType: 'BANK',
        cardId: null,
        existing: [],
      },
    ),
    { status: 'review_invoice_payment', candidates: [] },
  );
});

test('invoice payment description retains exact matching invoice candidates', () => {
  const exports = openFinanceImport as unknown as {
    reconcileProviderTransaction?: (
      transaction: ReturnType<typeof normalizeProviderTransaction> & {
        direction: 'credit' | 'debit';
        date: string;
        status: string;
        description: string;
      },
      context: {
        accountType: 'BANK' | 'CREDIT';
        cardId: string | null;
        existing: Array<{
          id: string;
          kind: 'expense' | 'entry';
          amountCents: number;
          date: string;
          frequency: 'unica' | 'mensal';
          cardId: string | null;
          isInvoice?: boolean;
        }>;
      },
    ) => { status: string; candidates: Array<{ id: string }> };
  };
  assert.equal(typeof exports.reconcileProviderTransaction, 'function');
  if (!exports.reconcileProviderTransaction) return;

  const transaction = {
    ...normalizeProviderTransaction({
      provider: 'pluggy',
      itemId: 'sandbox-item-001',
      accountId: 'sandbox-bank-account',
      transactionId: 'sandbox-invoice-payment',
      direction: 'debit',
      amountMagnitude: '254.00',
      date: '2026-12-10',
      currency: 'BRL',
      status: 'POSTED',
      description: 'Pagamento da fatura do Cartão',
    }),
    direction: 'debit' as const,
    date: '2026-12-10',
    status: 'POSTED',
    description: 'Pagamento da fatura do Cartão',
  };

  assert.deepEqual(
    exports.reconcileProviderTransaction(transaction, {
      accountType: 'BANK',
      cardId: null,
      existing: [
        {
          id: 'synthetic-invoice-expense',
          kind: 'expense',
          amountCents: 25400,
          date: '2026-12-10',
          frequency: 'unica',
          cardId: 'synthetic-card-1',
          isInvoice: true,
        },
      ],
    }),
    {
      status: 'review_invoice_payment',
      candidates: [{ id: 'synthetic-invoice-expense', kind: 'expense' }],
    },
  );
});

test('Pluggy provider access is disabled unless OPEN_FINANCE_ENABLED is true', () => {
  const exports = openFinanceImport as unknown as {
    isOpenFinanceProviderEnabled?: (
      env: Record<string, string | undefined>,
    ) => boolean;
  };
  assert.equal(typeof exports.isOpenFinanceProviderEnabled, 'function');
  if (!exports.isOpenFinanceProviderEnabled) return;

  assert.equal(exports.isOpenFinanceProviderEnabled({}), false);
  assert.equal(
    exports.isOpenFinanceProviderEnabled({ OPEN_FINANCE_ENABLED: 'false' }),
    false,
  );
  assert.equal(
    exports.isOpenFinanceProviderEnabled({ OPEN_FINANCE_ENABLED: 'true' }),
    true,
  );
});

test('Pluggy transaction normalization uses provider direction and São Paulo civil date', () => {
  const exports = openFinanceImport as unknown as {
    normalizePluggyTransaction?: (
      itemId: string,
      accountId: string,
      record: Record<string, unknown>,
    ) => ReturnType<typeof normalizeProviderTransaction>;
  };
  assert.equal(typeof exports.normalizePluggyTransaction, 'function');
  if (!exports.normalizePluggyTransaction) return;

  const transaction = exports.normalizePluggyTransaction(
    'sandbox-item-001',
    'sandbox-credit-account-001',
    {
      id: 'sandbox-credit-transaction-001',
      type: 'DEBIT',
      amount: 25.4,
      date: '2026-12-10T02:30:00.000Z',
      currencyCode: 'BRL',
      status: 'POSTED',
      description: 'Compra sintética',
      creditCardMetadata: { billId: 'sandbox-bill-001' },
    },
  );

  assert.equal(transaction.direction, 'debit');
  assert.equal(transaction.signedAmount, '-25.40');
  assert.equal(transaction.date, '2026-12-09');
  assert.equal(transaction.billId, 'sandbox-bill-001');
});

test('provider item access is scoped to the server-configured user', () => {
  const exports = openFinanceImport as unknown as {
    isOpenFinanceProviderOwner?: (
      userId: string,
      env: Record<string, string | undefined>,
    ) => boolean;
  };
  assert.equal(typeof exports.isOpenFinanceProviderOwner, 'function');
  if (!exports.isOpenFinanceProviderOwner) return;

  assert.equal(
    exports.isOpenFinanceProviderOwner('synthetic-owner', {}),
    false,
  );
  assert.equal(
    exports.isOpenFinanceProviderOwner('synthetic-other-user', {
      OPEN_FINANCE_USER_ID: 'synthetic-owner',
    }),
    false,
  );
  assert.equal(
    exports.isOpenFinanceProviderOwner('synthetic-owner', {
      OPEN_FINANCE_USER_ID: 'synthetic-owner',
    }),
    true,
  );
});

function posted(
  direction: 'credit' | 'debit',
  amountMagnitude = '100.00',
  transactionId = 'tx-1',
  date = '2026-12-10',
) {
  return normalizeProviderTransaction({
    provider: 'pluggy',
    accountId: 'account-1',
    transactionId,
    direction,
    amountMagnitude,
    date,
    currency: 'BRL',
    status: 'POSTED',
  });
}

function ledger(
  overrides: Partial<ExistingLedgerRecord> = {},
): ExistingLedgerRecord {
  return {
    id: 'record-1',
    kind: 'expense',
    amountCents: 10_000,
    date: '2026-12-10',
    frequency: 'unica',
    cardId: null,
    ...overrides,
  };
}

const bank = { accountType: 'BANK' as const, cardId: null };

test('a record already linked to another provider movement is never suggested for linking', () => {
  const result = reconcileProviderTransaction(posted('debit'), {
    ...bank,
    existing: [ledger({ providerImportKey: 'pluggy:other' })],
    // The bank still returns the imported movement, so this is another one.
    providerKeys: new Set(['pluggy:other']),
  });
  assert.deepEqual(result, { status: 'new', candidates: [] });
});

test('a single 100% card allocation does not hold an independent equal purchase', () => {
  const secondPurchase = posted('debit', '100.00', 'tx-second');
  const firstPurchase = ledger({
    cardId: 'card-1',
    providerImportKey: 'pluggy:tx-first',
    hasPaymentSplits: true,
    splitParts: [{ amountCents: 10_000, cardId: 'card-1' }],
  });

  for (const cardId of ['card-1', 'card-2']) {
    const result = reconcileProviderTransaction(secondPurchase, {
      accountType: 'CREDIT',
      cardId,
      existing: [firstPurchase],
      providerKeys: new Set(['pluggy:tx-first']),
    });
    assert.equal(result.status, 'new', `card ${cardId}`);
  }
});

test('full card allocations link while real split parts stay held only by their payment account', () => {
  const allocation = ledger({
    cardId: 'card-1',
    hasPaymentSplits: true,
    splitParts: [{ amountCents: 10_000, cardId: 'card-1' }],
  });
  const realSplit = ledger({
    hasPaymentSplits: true,
    splitParts: [
      { amountCents: 7000, cardId: 'card-1' },
      { amountCents: 3000, cardId: null },
    ],
  });
  const cases = [
    {
      name: 'one 100% card allocation matches the same card and amount',
      amount: '100.00',
      accountType: 'CREDIT',
      cardId: 'card-1',
      existing: [allocation],
      expectedStatus: 'review_match',
      expectedCandidateIds: ['record-1'],
    },
    {
      name: 'one 100% allocation on another card cannot consume an equal purchase',
      amount: '100.00',
      accountType: 'CREDIT',
      cardId: 'card-2',
      existing: [
        {
          ...allocation,
          providerImportKey: 'pluggy:tx-first',
        },
      ],
      expectedStatus: 'new',
      expectedCandidateIds: [],
    },
    {
      name: 'a card split part is retained on its card',
      amount: '70.00',
      accountType: 'CREDIT',
      cardId: 'card-1',
      existing: [realSplit],
      expectedStatus: 'review_recurring',
      expectedCandidateIds: ['record-1'],
    },
    {
      name: 'a PIX split part is retained on a bank account',
      amount: '30.00',
      accountType: 'BANK',
      cardId: null,
      existing: [realSplit],
      expectedStatus: 'review_recurring',
      expectedCandidateIds: ['record-1'],
    },
    {
      name: 'a card split part is not retained on another card',
      amount: '70.00',
      accountType: 'CREDIT',
      cardId: 'card-2',
      existing: [realSplit],
      expectedStatus: 'new',
      expectedCandidateIds: [],
    },
    {
      name: 'a card split part is not retained on a bank account',
      amount: '70.00',
      accountType: 'BANK',
      cardId: null,
      existing: [realSplit],
      expectedStatus: 'new',
      expectedCandidateIds: [],
    },
    {
      name: 'a PIX split part is not retained on a card account',
      amount: '30.00',
      accountType: 'CREDIT',
      cardId: 'card-1',
      existing: [realSplit],
      expectedStatus: 'new',
      expectedCandidateIds: [],
    },
  ] as const;

  for (const [index, testCase] of cases.entries()) {
    const result = reconcileProviderTransaction(
      posted('debit', testCase.amount, `tx-matrix-${index}`),
      {
        accountType: testCase.accountType,
        cardId: testCase.cardId,
        existing: [...testCase.existing],
        // The imported movement is still returned by the bank.
        providerKeys: new Set(['pluggy:tx-first']),
      },
    );

    assert.equal(result.status, testCase.expectedStatus, testCase.name);
    assert.deepEqual(
      result.candidates.map(({ id }) => id),
      testCase.expectedCandidateIds,
      testCase.name,
    );
  }
});

test('a movement the bank changed after import goes back to review', () => {
  const transaction = posted('debit');
  const result = reconcileProviderTransaction(transaction, {
    ...bank,
    existing: [
      ledger({
        providerImportKey: transaction.providerImportKey,
        providerFingerprint: 'f'.repeat(64),
      }),
    ],
  });
  assert.equal(result.status, 'review_changed');
});

test('a posted credit stays held while its matching one-off entry awaits receipt confirmation', () => {
  const waitingEntry = {
    ...ledger({ kind: 'entry' }),
    receiptRecorded: false,
  };
  const result = reconcileProviderTransaction(posted('credit'), {
    ...bank,
    existing: [waitingEntry],
  });

  assert.deepEqual(result, {
    status: 'review_pending_receipt',
    candidates: [{ id: 'record-1', kind: 'entry' }],
  });
  assert.equal(
    reconcileProviderTransaction(posted('credit'), {
      ...bank,
      existing: [{ ...waitingEntry, receiptRecorded: true }],
    }).status,
    'review_match',
    'manual receipt confirmation makes the existing entry linkable',
  );
});

test('a value that matches a recurring record or a split part is not importable as new', () => {
  const salary = reconcileProviderTransaction(posted('credit'), {
    ...bank,
    existing: [ledger({ kind: 'entry', frequency: 'mensal', date: '' })],
  });
  assert.equal(salary.status, 'review_recurring');
  const pixPart = reconcileProviderTransaction(posted('debit', '30.00'), {
    ...bank,
    existing: [
      ledger({
        hasPaymentSplits: true,
        splitParts: [
          { amountCents: 3000, cardId: null },
          { amountCents: 7000, cardId: 'card-1' },
        ],
      }),
    ],
  });
  assert.equal(pixPart.status, 'review_recurring');
});

test('a monthly salary receipt is retained by its actual date across competence months', () => {
  const salary = ledger({
    kind: 'entry',
    amountCents: 400_000,
    frequency: 'mensal',
    date: '',
    receiptAmountsByMonth: [
      {
        month: '2026-11',
        amountCents: 300_000,
        receivedAt: new Date('2026-12-05T15:00:00.000Z'),
      },
    ],
  });
  const result = reconcileProviderTransaction(
    posted('credit', '3000.00', 'late-salary', '2026-12-05'),
    { ...bank, existing: [salary] },
  );

  assert.deepEqual(result, {
    status: 'review_recurring',
    candidates: [{ id: 'record-1', kind: 'entry' }],
  });
  assert.equal(
    reconcileProviderTransaction(
      posted('credit', '3000.00', 'different-date', '2026-12-06'),
      { ...bank, existing: [salary] },
    ).status,
    'new',
    'the receipt amount alone does not retain another date',
  );
});

test('a real split is retained only for the payment account that owns its part', () => {
  const splitExpense = ledger({
    hasPaymentSplits: true,
    splitParts: [
      { amountCents: 7000, cardId: 'card-1' },
      { amountCents: 3000, cardId: null },
    ],
  });
  const status = (
    amount: string,
    accountType: 'BANK' | 'CREDIT',
    cardId: string | null,
  ) =>
    reconcileProviderTransaction(posted('debit', amount, `tx-${amount}`), {
      accountType,
      cardId,
      existing: [splitExpense],
    }).status;

  assert.equal(status('70.00', 'CREDIT', 'card-1'), 'review_recurring');
  assert.equal(status('30.00', 'BANK', null), 'review_recurring');
  assert.equal(status('70.00', 'CREDIT', 'card-2'), 'new');
  assert.equal(status('70.00', 'BANK', null), 'new');
});

test('a recurring single-card allocation remains held on its scheduled date', () => {
  const recurringCardCharge = ledger({
    date: '',
    frequency: 'mensal',
    cardId: 'card-1',
    dueDay: 10,
    startsAt: new Date('2026-10-01T12:00:00.000Z'),
    createdAt: new Date('2026-10-01T12:00:00.000Z'),
    hasPaymentSplits: true,
    splitParts: [{ amountCents: 10_000, cardId: 'card-1' }],
  });

  const result = reconcileProviderTransaction(
    posted('debit', '100.00', 'monthly-card-charge', '2026-12-10'),
    {
      accountType: 'CREDIT',
      cardId: 'card-1',
      existing: [recurringCardCharge],
    },
  );

  assert.deepEqual(result, {
    status: 'review_recurring',
    candidates: [{ id: 'record-1', kind: 'expense' }],
  });
});

test('a recurring split uses the occurrence and allocation effective on the movement date', () => {
  const monthlySplit = Object.assign(
    ledger({
      amountCents: 10_000,
      date: '',
      frequency: 'mensal',
      hasPaymentSplits: true,
      splitParts: [
        { amountCents: 3000, cardId: null },
        { amountCents: 7000, cardId: 'card-1' },
      ],
    }),
    {
      createdAt: new Date('2026-10-01T12:00:00.000Z'),
      startsAt: new Date('2026-10-01T12:00:00.000Z'),
      endsAt: null,
      dueDay: 10,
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
    },
  );
  const status = (
    date: string,
    amount: string,
    accountType: 'BANK' | 'CREDIT',
    cardId: string | null,
  ) =>
    reconcileProviderTransaction(
      posted('debit', amount, `tx-${date}-${amount}`, date),
      { accountType, cardId, existing: [monthlySplit] },
    ).status;

  assert.equal(status('2026-11-10', '20.00', 'BANK', null), 'review_recurring');
  assert.equal(status('2026-11-10', '30.00', 'BANK', null), 'new');
  assert.equal(
    status('2026-11-10', '80.00', 'CREDIT', 'card-1'),
    'review_recurring',
  );
  assert.equal(status('2026-11-10', '80.00', 'CREDIT', 'card-2'), 'new');
  assert.equal(status('2026-12-10', '30.00', 'BANK', null), 'review_recurring');
  assert.equal(status('2026-12-09', '30.00', 'BANK', null), 'new');
});

test('a full recurring cash payment is retained by its paid amount and date after a raise', () => {
  const recurringExpense = ledger({
    amountCents: 12_000,
    date: '',
    frequency: 'mensal',
    payments: [
      {
        month: '2026-12',
        amountCents: 10_000,
        paidAt: new Date('2026-12-13T02:30:00.000Z'),
      },
    ],
  });
  const result = reconcileProviderTransaction(
    posted('debit', '100.00', 'paid-full-recurring', '2026-12-12'),
    { ...bank, existing: [recurringExpense] },
  );

  assert.deepEqual(result, {
    status: 'review_recurring',
    candidates: [{ id: 'record-1', kind: 'expense' }],
  });
  assert.equal(
    reconcileProviderTransaction(
      posted('debit', '100.00', 'same-amount-other-date', '2026-12-13'),
      { ...bank, existing: [recurringExpense] },
    ).status,
    'new',
  );
  assert.equal(
    reconcileProviderTransaction(
      posted('debit', '110.00', 'other-amount-same-date', '2026-12-12'),
      { ...bank, existing: [recurringExpense] },
    ).status,
    'new',
  );
});

test('a bank debit equal to a provider bill is held for confirmation', () => {
  const result = reconcileProviderTransaction(posted('debit'), {
    ...bank,
    existing: [],
    billAmountsCents: [10_000],
  });
  assert.equal(result.status, 'review_possible_bill');
});

test('a match candidate identifies the ledger record shown to the user', async () => {
  const { normalizeProviderTransaction, reconcileProviderTransaction } =
    await import('@/lib/open-finance-import');
  const debit = normalizeProviderTransaction({
    provider: 'pluggy',
    accountId: 'synthetic-account',
    transactionId: 'synthetic-debit',
    direction: 'debit',
    amountMagnitude: '10.00',
    date: '2026-12-10',
    currency: 'BRL',
    status: 'POSTED',
  });

  const { candidates } = reconcileProviderTransaction(debit, {
    accountType: 'BANK',
    cardId: null,
    existing: [
      {
        id: 'synthetic-expense',
        kind: 'expense',
        name: 'Farmácia sintética',
        amountCents: 1000,
        date: '2026-12-10',
        frequency: 'unica',
        cardId: null,
      },
    ],
  });

  assert.deepEqual(candidates, [
    {
      id: 'synthetic-expense',
      kind: 'expense',
      name: 'Farmácia sintética',
      date: '2026-12-10',
    },
  ]);
});

test('a lone invoice hint stays importable after review, a named invoice payment does not', async () => {
  const { normalizeProviderTransaction, reconcileProviderTransaction } =
    await import('@/lib/open-finance-import');
  const status = (description: string, billAmountsCents: number[] = []) =>
    reconcileProviderTransaction(
      normalizeProviderTransaction({
        provider: 'pluggy',
        accountId: 'synthetic-account',
        transactionId: 'synthetic-debit',
        direction: 'debit',
        amountMagnitude: '100.00',
        date: '2026-12-10',
        currency: 'BRL',
        status: 'POSTED',
        description,
      }),
      { accountType: 'BANK', cardId: null, existing: [], billAmountsCents },
    ).status;

  assert.equal(status('Supermercado', [10_000]), 'review_possible_bill');
  assert.equal(status('Compra cartão débito'), 'review_possible_bill');
  assert.equal(status('Fatura de energia'), 'review_possible_bill');
  assert.equal(
    status('Pagamento de fatura do cartão'),
    'review_invoice_payment',
  );
  assert.equal(status('Supermercado'), 'new');
});

test('a subscription edited before its start is matched at the price billing charges', () => {
  // Created to start in February, edited in December and again in March: the
  // first version has the later month but the lower sequence.
  const version = (
    effectiveMonth: string,
    sequence: number,
    amountCents: number,
  ) => ({
    effectiveMonth,
    sequence,
    splitParts: [{ amountCents, cardId: 'card-1' }],
  });
  const subscription = Object.assign(
    ledger({
      amountCents: 12_000,
      date: '',
      frequency: 'mensal',
      cardId: 'card-1',
      splitParts: [{ amountCents: 12_000, cardId: 'card-1' }],
    }),
    {
      createdAt: new Date('2026-11-01T12:00:00.000Z'),
      startsAt: new Date('2027-02-01T12:00:00.000Z'),
      endsAt: null,
      dueDay: 10,
      splitVersions: [
        version('2027-02', 1, 10_000),
        version('2026-12', 2, 11_000),
        version('2027-03', 3, 12_000),
      ],
    },
  );
  const status = (amount: string) =>
    reconcileProviderTransaction(
      {
        ...normalizeProviderTransaction({
          provider: 'pluggy',
          accountId: 'synthetic-account',
          transactionId: 'future-start-charge',
          direction: 'debit',
          amountMagnitude: amount,
          date: '2027-02-10',
          status: 'POSTED',
          currency: 'BRL',
        }),
      },
      { accountType: 'CREDIT', cardId: 'card-1', existing: [subscription] },
    ).status;

  assert.equal(status('110.00'), 'review_recurring');
  assert.equal(status('100.00'), 'new');
});

test('a midnight UTC provider date keeps its calendar day; real instants convert to São Paulo', () => {
  const dateOf = (date: string) =>
    normalizePluggyTransaction('item-1', 'account-1', {
      id: 'tx-1',
      type: 'DEBIT',
      amount: -10,
      currencyCode: 'BRL',
      status: 'POSTED',
      description: 'Compra',
      date,
    }).date;

  assert.equal(dateOf('2026-12-10T00:00:00.000Z'), '2026-12-10');
  assert.equal(dateOf('2026-12-10T00:00:00Z'), '2026-12-10');
  assert.equal(dateOf('2026-12-10'), '2026-12-10');
  assert.equal(dateOf('2026-12-10T00:00:00.001Z'), '2026-12-09');
  assert.equal(dateOf('2026-12-10T02:30:00.000Z'), '2026-12-09');
  assert.equal(dateOf('2026-12-10T18:00:00.000Z'), '2026-12-10');
});

test('a movement whose provider ids changed is held as a possible duplicate, not new', () => {
  const imported = ledger({ providerImportKey: 'pluggy:old-item' });
  assert.deepEqual(
    reconcileProviderTransaction(posted('debit'), {
      ...bank,
      existing: [imported],
    }),
    {
      status: 'review_possible_duplicate',
      candidates: [{ id: 'record-1', kind: 'expense' }],
    },
  );

  // Still returned by the bank: a second real purchase stays importable.
  assert.equal(
    reconcileProviderTransaction(posted('debit'), {
      ...bank,
      existing: [imported],
      providerKeys: new Set(['pluggy:old-item']),
    }).status,
    'new',
  );

  // Value, date and kind must match.
  for (const other of [
    { amountCents: 9_999 },
    { date: '2026-12-11' },
    { kind: 'entry' as const },
    { cardId: 'card-1' }, // a bank movement never matches a card purchase
  ]) {
    const result = reconcileProviderTransaction(posted('debit'), {
      ...bank,
      existing: [{ ...imported, ...other }],
    });
    assert.equal(result.status, 'new', JSON.stringify(other));
  }
});

test('records imported under the previous date of a midnight movement are still recognised', () => {
  const read = (id: string, date: string) =>
    normalizePluggyTransaction('item-1', 'account-1', {
      id,
      type: 'DEBIT',
      amount: -100,
      currencyCode: 'BRL',
      status: 'POSTED',
      description: 'Compra',
      date,
    });
  // What the old code stored: the São Paulo day before, unversioned.
  const before = normalizeProviderTransaction({
    provider: 'pluggy',
    itemId: 'item-1',
    accountId: 'account-1',
    transactionId: 'tx-1',
    direction: 'debit',
    amountMagnitude: '100.00',
    date: '2026-12-09',
    currency: 'BRL',
    status: 'POSTED',
    description: 'Compra',
  });
  const imported = ledger({
    date: '2026-12-09',
    providerImportKey: before.providerImportKey,
    providerFingerprint: before.fingerprint,
  });
  const statusOf = (
    transaction: ReturnType<typeof read>,
    record = imported,
  ) =>
    reconcileProviderTransaction(transaction, {
      ...bank,
      existing: [record],
    }).status;
  const midnight = '2026-12-10T00:00:00.000Z';

  assert.equal(statusOf(read('tx-1', midnight)), 'duplicate');
  assert.equal(
    statusOf(read('tx-reissued', midnight)),
    'review_possible_duplicate',
  );
  // A real change at the bank still goes back to review.
  assert.equal(
    statusOf(read('tx-1', '2026-12-11T00:00:00.000Z')),
    'review_changed',
  );
  // Only date-only movements ever had the earlier day.
  assert.equal(
    statusOf(read('tx-reissued', '2026-12-10T15:00:00.000Z')),
    'new',
  );
});

test('a reissued card movement is held even if the account now points to another card', () => {
  const imported = ledger({
    cardId: 'card-1',
    providerImportKey: 'pluggy:old-item',
  });
  for (const cardId of ['card-1', 'card-2']) {
    assert.equal(
      reconcileProviderTransaction(posted('debit'), {
        accountType: 'CREDIT',
        cardId,
        existing: [imported],
      }).status,
      'review_possible_duplicate',
      cardId,
    );
  }
});

test('possible duplicates match the origin of the imported record, in every state', () => {
  const imported = ledger({ providerImportKey: 'pluggy:old-item' });
  const statusOf = (
    accountType: 'BANK' | 'CREDIT',
    overrides: Partial<ExistingLedgerRecord>,
  ) =>
    reconcileProviderTransaction(posted('debit'), {
      accountType,
      cardId: accountType === 'CREDIT' ? 'card-2' : null,
      existing: [{ ...imported, ...overrides }],
    }).status;
  const mixed = {
    hasPaymentSplits: true,
    splitParts: [
      { amountCents: 7000, cardId: 'card-1' },
      { amountCents: 3000, cardId: null },
    ],
  };

  // A bank expense from another read is not a card purchase.
  assert.equal(statusOf('CREDIT', {}), 'new');
  assert.equal(statusOf('CREDIT', { cardId: 'card-1' }), 'review_possible_duplicate');
  assert.equal(statusOf('BANK', {}), 'review_possible_duplicate');
  // Split by the user after the import: either origin is possible.
  assert.equal(statusOf('CREDIT', mixed), 'review_possible_duplicate');
  assert.equal(statusOf('BANK', mixed), 'review_possible_duplicate');
  // Archiving or voiding does not make the movement new again, as with the same id.
  for (const state of ['archivedAt', 'voidedAt'] as const) {
    assert.equal(
      statusOf('BANK', { [state]: '2026-12-11T00:00:00.000Z' }),
      'review_possible_duplicate',
      state,
    );
  }
});

test('an expense split only between cards is not a bank expense', () => {
  const statusOf = (splitCards: Array<string | null>) =>
    reconcileProviderTransaction(posted('debit'), {
      ...bank,
      existing: [
        ledger({
          providerImportKey: 'pluggy:old-item',
          // The aggregated card is empty whenever there is more than one.
          cardId: null,
          hasPaymentSplits: true,
          splitParts: splitCards.map((cardId) => ({
            amountCents: 5_000,
            cardId,
          })),
        }),
      ],
    }).status;

  assert.equal(statusOf(['card-1', 'card-2']), 'new');
  assert.equal(statusOf(['card-1', null]), 'review_possible_duplicate');
});

test('a manual record is never offered for linking while an imported duplicate also matches', () => {
  for (const [accountType, cardId] of [
    ['BANK', null],
    ['CREDIT', 'card-1'],
  ] as const) {
    const manual = ledger({ id: 'manual', cardId });
    const imported = ledger({
      id: 'imported',
      cardId,
      providerImportKey: 'pluggy:old-item',
    });
    const result = reconcileProviderTransaction(posted('debit'), {
      accountType,
      cardId,
      existing: [manual, imported],
    });
    assert.equal(result.status, 'ambiguous', accountType);
    assert.deepEqual(
      result.candidates.map(({ id }) => id),
      ['imported', 'manual'],
    );
    // The screen needs to tell which of the two came from the bank.
    assert.deepEqual(
      result.candidates.map(({ imported: fromBank }) => fromBank ?? false),
      [true, false],
    );
    // The bank still returns the imported one: only the manual record matches.
    assert.equal(
      reconcileProviderTransaction(posted('debit'), {
        accountType,
        cardId,
        existing: [manual, imported],
        providerKeys: new Set(['pluggy:old-item']),
      }).status,
      'review_match',
      accountType,
    );
  }
});

test('a one day correction after an import by the current code goes back to review', () => {
  const read = (date: string) =>
    normalizePluggyTransaction('item-1', 'account-1', {
      id: 'tx-1',
      type: 'DEBIT',
      amount: -100,
      currencyCode: 'BRL',
      status: 'POSTED',
      description: 'Compra',
      date,
    });
  for (const [first, corrected] of [
    ['2026-11-30T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
    ['2026-11-30T15:00:00.000Z', '2026-12-01T00:00:00.000Z'],
  ]) {
    const imported = read(first);
    const statusOf = (date: string) =>
      reconcileProviderTransaction(read(date), {
        ...bank,
        existing: [
          ledger({
            date: imported.date ?? '',
            providerImportKey: imported.providerImportKey,
            providerFingerprint: imported.fingerprint,
          }),
        ],
      }).status;
    assert.equal(statusOf(first), 'duplicate', first);
    assert.equal(statusOf(corrected), 'review_changed', first);
  }
});

test('a recent import of the previous day does not block the right manual match', () => {
  const read = (id: string, date: string) =>
    normalizePluggyTransaction('item-1', 'account-1', {
      id,
      type: 'DEBIT',
      amount: -100,
      currencyCode: 'BRL',
      status: 'POSTED',
      description: 'Compra',
      date,
    });
  // Imported by the current code, so its fingerprint is versioned.
  const yesterday = read('tx-old', '2026-12-09T00:00:00.000Z');
  const result = reconcileProviderTransaction(
    read('tx-today', '2026-12-10T00:00:00.000Z'),
    {
      ...bank,
      existing: [
        ledger({
          id: 'imported',
          date: '2026-12-09',
          providerImportKey: yesterday.providerImportKey,
          providerFingerprint: yesterday.fingerprint,
        }),
        ledger({ id: 'manual' }),
      ],
    },
  );
  assert.equal(result.status, 'review_match');
  assert.deepEqual(
    result.candidates.map(({ id }) => id),
    ['manual'],
  );
});
