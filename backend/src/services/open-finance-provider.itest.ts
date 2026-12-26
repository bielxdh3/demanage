import '@/test-support/require-disposable-database';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { addDaysToKey, dayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';
import { setReceiptState } from '@/services/entries';
import { parseCreateExpense } from '@/services/expense-input';
import { createExpense, payExpense } from '@/services/expenses';
import { syncProviderConnection } from '@/services/open-finance-connection';
import {
  getPluggyProviderPreview,
  importPluggyTransaction,
  mapPluggyAccountToCard,
} from '@/services/open-finance-provider';
import { updateProfile } from '@/services/profile';

function movement(
  id: string,
  type: 'DEBIT' | 'CREDIT',
  amount: number,
  date = '2026-12-10',
) {
  return {
    id,
    type,
    amount,
    date,
    currencyCode: 'BRL',
    status: 'POSTED',
    description: `Movimento sintético ${id}`,
  };
}

const records = [
  movement('debit', 'DEBIT', 12.34),
  movement('credit', 'CREDIT', 56.78),
  movement('manual', 'DEBIT', 90),
];

let providerSnapshotQueries = 0;
type SyntheticProviderAccount = {
  id: string;
  type: 'BANK' | 'CREDIT';
  records: ReturnType<typeof movement>[];
};
let activeProviderAccounts: SyntheticProviderAccount[] = [];

function syntheticProvider(): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    const { pathname } = url;
    if (pathname === '/auth') return Response.json({ apiKey: 'synthetic-key' });
    providerSnapshotQueries += 1;
    if (pathname === '/accounts') {
      return Response.json({
        results: activeProviderAccounts.map(({ id, type }) => ({ id, type })),
        totalPages: 1,
      });
    }
    if (pathname === '/bills') {
      return Response.json({ results: [], totalPages: 1 });
    }
    const account = activeProviderAccounts.find(
      ({ id }) => id === url.searchParams.get('accountId'),
    );
    return Response.json({ results: account?.records ?? [], next: null });
  };
}

// The service caches its provider client, so the shared fetcher reads the active test fixture.
const itemId = `synthetic-item-${randomUUID()}`;

test.after(() => prisma.$disconnect());

type Preview = Awaited<ReturnType<typeof getPluggyProviderPreview>>;

/** What the screen sends: the movement plus the action it offered for it. */
function confirmation(preview: Preview, row: Preview['transactions'][number]) {
  return {
    providerImportKey: row.providerImportKey,
    fingerprint: row.fingerprint,
    reconciliation: row.reconciliation,
    candidateId: row.candidates[0]?.id ?? null,
    candidateIds: row.candidates.map(({ id }) => id),
    cardId:
      preview.accounts.find(({ id }) => id === row.accountId)?.cardId ?? null,
  };
}

function manualExpense(userId: string) {
  return {
    userId,
    name: 'Lançamento manual',
    amount: 90,
    category: 'outro' as const,
    frequency: 'unica' as const,
    occurredAt: new Date('2026-12-10T12:00:00.000Z'),
  };
}

function manualIncome(userId: string) {
  return {
    userId,
    name: 'Entrada manual aguardando',
    amount: 56.78,
    type: 'outro' as const,
    frequency: 'unica' as const,
    date: new Date('2026-12-10T12:00:00.000Z'),
  };
}

function manualRow(preview: Preview) {
  const row = preview.transactions.find(({ id }) => id === 'manual');
  assert.ok(row);
  return row;
}

async function waitForBlockedUserWrite(blockerPid: number, expected = 1) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const [{ blocked }] = await prisma.$queryRaw<Array<{ blocked: number }>>`
      WITH RECURSIVE blocked_pids(pid) AS (
        SELECT activity.pid
        FROM pg_stat_activity AS activity
        WHERE activity.pid <> pg_backend_pid()
          AND ${blockerPid} = ANY(pg_blocking_pids(activity.pid))
        UNION
        SELECT activity.pid
        FROM pg_stat_activity AS activity
        JOIN blocked_pids AS blocked
          ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
        WHERE activity.pid <> pg_backend_pid()
      )
      SELECT COUNT(*)::int AS blocked
      FROM blocked_pids
    `;
    if (blocked >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Expected ${expected} writes to wait on the user write lock`);
}

async function withSyntheticOwner(
  run: (owner: { id: string }) => Promise<void>,
  providerRecords = records,
  providerAccounts?: SyntheticProviderAccount[],
) {
  const owner = await prisma.user.create({
    data: {
      name: 'Synthetic import owner',
      email: `open-finance-import-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  });
  const previousEnv = { ...process.env };
  const previousFetch = globalThis.fetch;
  Object.assign(process.env, {
    OPEN_FINANCE_ENABLED: 'true',
    OPEN_FINANCE_USER_ID: owner.id,
    PLUGGY_CLIENT_ID: 'fake_client',
    PLUGGY_CLIENT_SECRET: 'fake_secret',
    PLUGGY_ITEM_ID: itemId,
  });
  activeProviderAccounts = providerAccounts ?? [
    { id: `${itemId}-account`, type: 'BANK', records: providerRecords },
  ];
  globalThis.fetch = syntheticProvider();

  try {
    await run(owner);
  } finally {
    globalThis.fetch = previousFetch;
    process.env = previousEnv;
    await prisma.expensePayment.deleteMany({
      where: { expense: { userId: owner.id } },
    });
    await prisma.entryReceipt.deleteMany({
      where: { entry: { userId: owner.id } },
    });
    await prisma.salaryHold.deleteMany({
      where: { entry: { userId: owner.id } },
    });
    await prisma.salaryVersion.deleteMany({
      where: { entry: { userId: owner.id } },
    });
    await prisma.expenseSplit.deleteMany({
      where: { expense: { userId: owner.id } },
    });
    await prisma.user.delete({ where: { id: owner.id } });
    activeProviderAccounts = [];
  }
}

test('reviewed provider movements reach the ledger exactly once', async () => {
  await withSyntheticOwner(async (owner) => {
    const manual = await prisma.expense.create({
      data: {
        userId: owner.id,
        name: 'Lançamento manual',
        amount: 90,
        category: 'outro',
        frequency: 'unica',
        occurredAt: new Date('2026-12-10T12:00:00.000Z'),
      },
    });

    const preview = await getPluggyProviderPreview(owner.id);
    assert.deepEqual(
      preview.transactions.map((row) => row.reconciliation).sort(),
      ['new', 'new', 'review_match'],
    );
    assert.deepEqual(manualRow(preview).candidates, [
      {
        id: manual.id,
        kind: 'expense',
        name: 'Lançamento manual',
        date: '2026-12-10',
      },
    ]);
    const importAll = () =>
      Promise.all(
        preview.transactions.map((row) =>
          importPluggyTransaction(owner.id, confirmation(preview, row)),
        ),
      );
    // Concurrent confirmations of the same rows, then nine more replays.
    await Promise.all([importAll(), importAll()]);
    for (let run = 0; run < 9; run += 1) await importAll();
    assert.equal(
      await prisma.openFinanceImportAudit.count({
        where: { userId: owner.id, action: { in: ['imported', 'linked'] } },
      }),
      3,
      'one audit event per movement written to the ledger',
    );

    const expenses = await prisma.expense.findMany({
      where: { userId: owner.id },
      include: { payments: true },
      orderBy: { amount: 'asc' },
    });
    assert.deepEqual(
      expenses.map((row) => Number(row.amount)),
      [12.34, 90],
    );
    assert.equal(Number(expenses[0].payments[0].amount), 12.34);
    assert.equal(expenses[1].id, manual.id);
    assert.equal(expenses[1].name, 'Lançamento manual');
    assert.ok(expenses[1].providerImportKey);

    const entries = await prisma.entry.findMany({
      where: { userId: owner.id },
      include: { receipts: true },
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].receivedForMonth, '2026-12');
    assert.equal(entries[0].receipts.length, 1);
    assert.equal(Number(entries[0].receipts[0].amount), 56.78);

    await assert.rejects(
      importPluggyTransaction(owner.id, {
        ...confirmation(preview, preview.transactions[0]),
        fingerprint: '0'.repeat(64),
      }),
      /mudou no banco/,
    );
  });
});

test('a manual one-card expense created through the service can be linked to its provider movement', async () => {
  await withSyntheticOwner(
    async (owner) => {
      const card = await prisma.card.create({
        data: {
          userId: owner.id,
          name: 'Cartão manual sintético',
          closingDay: 1,
        },
      });
      await getPluggyProviderPreview(owner.id);
      await mapPluggyAccountToCard(owner.id, 'manual-credit-account', card.id);
      const manual = await createExpense(
        owner.id,
        parseCreateExpense({
          name: 'Compra manual no cartão',
          amount: 90,
          category: 'outro',
          frequency: 'unica',
          cardId: card.id,
          date: '2026-12-10',
        }),
      );

      const persisted = await prisma.expense.findUniqueOrThrow({
        where: { id: manual.id },
        include: { splits: true },
      });
      assert.equal(persisted.splits.length, 1);
      assert.equal(Number(persisted.splits[0].percent), 100);
      assert.equal(persisted.splits[0].cardId, card.id);

      const preview = await getPluggyProviderPreview(owner.id);
      const row = preview.transactions.find(
        ({ id }) => id === 'manual-card-purchase',
      );
      assert.ok(row);
      assert.equal(row.reconciliation, 'review_match');
      assert.deepEqual(row.candidates, [
        {
          id: manual.id,
          kind: 'expense',
          name: 'Compra manual no cartão',
          date: '2026-12-10',
        },
      ]);
      assert.equal(
        (await importPluggyTransaction(owner.id, confirmation(preview, row)))
          .result,
        'linked',
      );
      assert.equal(
        await prisma.expense.count({ where: { userId: owner.id } }),
        1,
      );
    },
    [],
    [
      {
        id: 'manual-credit-account',
        type: 'CREDIT',
        records: [movement('manual-card-purchase', 'DEBIT', 90)],
      },
    ],
  );
});

test('a recurring PIX split is held in preview and cannot be imported as a new expense', async () => {
  await withSyntheticOwner(
    async (owner) => {
      const card = await prisma.card.create({
        data: {
          userId: owner.id,
          name: 'Cartão recorrente sintético',
          closingDay: 1,
        },
      });
      const recurring = await createExpense(
        owner.id,
        parseCreateExpense({
          name: 'Despesa mensal dividida',
          amount: 100,
          category: 'outro',
          frequency: 'mensal',
          startsAt: '2027-01-01',
          dueDay: 10,
          splits: [
            { kind: 'pix', percent: 30 },
            { kind: 'card', cardId: card.id, percent: 70 },
          ],
        }),
      );
      const preview = await getPluggyProviderPreview(owner.id);
      const pixPart = preview.transactions.find(
        ({ id }) => id === 'recurring-pix-part',
      );
      assert.ok(pixPart);
      assert.equal(pixPart.reconciliation, 'review_recurring');
      assert.deepEqual(
        pixPart.candidates.map(({ id, kind, name }) => ({ id, kind, name })),
        [
          {
            id: recurring.id,
            kind: 'expense',
            name: 'Despesa mensal dividida',
          },
        ],
      );

      await assert.rejects(
        importPluggyTransaction(owner.id, {
          ...confirmation(preview, pixPart),
          reconciliation: 'new',
          candidateId: null,
        }),
        /Revise a importação/,
      );
      assert.equal(
        await prisma.expense.count({ where: { userId: owner.id } }),
        1,
      );
      assert.equal(
        await prisma.expense.count({
          where: { userId: owner.id, providerImportKey: { not: null } },
        }),
        0,
      );
      assert.equal(
        await prisma.openFinanceImportAudit.count({
          where: { userId: owner.id, action: { in: ['imported', 'linked'] } },
        }),
        0,
      );
    },
    [movement('recurring-pix-part', 'DEBIT', 30, '2027-01-10')],
  );
});

test('a recurring PIX split paid after its due date is held and cannot be imported as new', async () => {
  const today = dayKeyInSaoPaulo(new Date());
  const paymentMonth =
    Number(today.slice(-2)) > 1
      ? today.slice(0, 7)
      : addDaysToKey(today, -1).slice(0, 7);
  const dueDay = Number(today.slice(-2)) > 1 ? 1 : 28;
  const providerRecords: ReturnType<typeof movement>[] = [];

  await withSyntheticOwner(async (owner) => {
    const card = await prisma.card.create({
      data: {
        userId: owner.id,
        name: 'Cartão recorrente sintético',
        closingDay: 1,
      },
    });
    const recurring = await createExpense(
      owner.id,
      parseCreateExpense({
        name: 'Despesa mensal dividida',
        amount: 100,
        category: 'outro',
        frequency: 'mensal',
        startsAt: `${paymentMonth}-01`,
        dueDay,
        splits: [
          { kind: 'pix', percent: 30 },
          { kind: 'card', cardId: card.id, percent: 70 },
        ],
      }),
    );
    await payExpense(owner.id, recurring.id, paymentMonth);
    const payment = await prisma.expensePayment.findUniqueOrThrow({
      where: {
        expenseId_month: { expenseId: recurring.id, month: paymentMonth },
      },
      select: { paidAt: true },
    });
    providerRecords.push(
      movement(
        'paid-recurring-pix-part',
        'DEBIT',
        30,
        dayKeyInSaoPaulo(payment.paidAt),
      ),
    );

    const preview = await getPluggyProviderPreview(owner.id);
    const pixPart = preview.transactions.find(
      ({ id }) => id === 'paid-recurring-pix-part',
    );
    assert.ok(pixPart);
    assert.equal(pixPart.reconciliation, 'review_recurring');
    assert.deepEqual(
      pixPart.candidates.map(({ id, kind, name }) => ({ id, kind, name })),
      [
        {
          id: recurring.id,
          kind: 'expense',
          name: 'Despesa mensal dividida',
        },
      ],
    );

    await assert.rejects(
      importPluggyTransaction(owner.id, {
        ...confirmation(preview, pixPart),
        reconciliation: 'new',
        candidateId: null,
      }),
      /Revise a importação/,
    );
    assert.equal(
      await prisma.expense.count({ where: { userId: owner.id } }),
      1,
    );
    assert.equal(
      await prisma.openFinanceImportAudit.count({
        where: { userId: owner.id, action: { in: ['imported', 'linked'] } },
      }),
      0,
    );
  }, providerRecords);
});

test('equal purchases remain importable on the same card and independent on another card', async () => {
  await withSyntheticOwner(
    async (owner) => {
      const [firstCard, secondCard] = await Promise.all([
        prisma.card.create({
          data: {
            userId: owner.id,
            name: 'Cartão Azul sintético',
            closingDay: 1,
          },
        }),
        prisma.card.create({
          data: {
            userId: owner.id,
            name: 'Cartão Viagem sintético',
            closingDay: 1,
          },
        }),
      ]);
      await getPluggyProviderPreview(owner.id);
      await mapPluggyAccountToCard(owner.id, 'credit-account-1', firstCard.id);
      await mapPluggyAccountToCard(owner.id, 'credit-account-2', secondCard.id);
      let preview = await getPluggyProviderPreview(owner.id);

      const first = preview.transactions.find(({ id }) => id === 'purchase-1');
      const sameCardSecond = preview.transactions.find(
        ({ id }) => id === 'purchase-2',
      );
      const otherCardPurchase = preview.transactions.find(
        ({ id }) => id === 'purchase-3',
      );
      assert.ok(first);
      assert.ok(sameCardSecond);
      assert.ok(otherCardPurchase);
      assert.notEqual(
        first.providerImportKey,
        sameCardSecond.providerImportKey,
      );
      assert.notEqual(
        first.providerImportKey,
        otherCardPurchase.providerImportKey,
      );
      assert.equal(sameCardSecond.accountId, first.accountId);
      assert.notEqual(otherCardPurchase.accountId, first.accountId);
      assert.equal(first.reconciliation, 'new');
      assert.equal(sameCardSecond.reconciliation, 'new');
      assert.equal(otherCardPurchase.reconciliation, 'new');
      assert.equal(
        (await importPluggyTransaction(owner.id, confirmation(preview, first)))
          .result,
        'imported',
      );
      const firstPersisted = await prisma.expense.findFirstOrThrow({
        where: { userId: owner.id, providerImportKey: first.providerImportKey },
        include: { splits: true },
      });
      assert.deepEqual(
        firstPersisted.splits.map(({ amount, cardId }) => [
          Number(amount),
          cardId,
        ]),
        [[55, firstCard.id]],
      );

      preview = await getPluggyProviderPreview(owner.id);
      const firstAfterConfirmation = preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === first.providerImportKey,
      );
      const sameCardSecondAfterConfirmation = preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === sameCardSecond.providerImportKey,
      );
      const otherCardAfterConfirmation = preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === otherCardPurchase.providerImportKey,
      );
      assert.ok(firstAfterConfirmation);
      assert.ok(sameCardSecondAfterConfirmation);
      assert.ok(otherCardAfterConfirmation);
      assert.equal(firstAfterConfirmation?.reconciliation, 'duplicate');
      assert.equal(sameCardSecondAfterConfirmation?.reconciliation, 'new');
      assert.equal(otherCardAfterConfirmation?.reconciliation, 'new');
      assert.equal(
        (
          await importPluggyTransaction(
            owner.id,
            confirmation(preview, sameCardSecondAfterConfirmation),
          )
        ).result,
        'imported',
      );

      preview = await getPluggyProviderPreview(owner.id);
      const sameCardSecondAfterSecondConfirmation = preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === sameCardSecond.providerImportKey,
      );
      const otherCardAfterSecondConfirmation = preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === otherCardPurchase.providerImportKey,
      );
      assert.equal(
        sameCardSecondAfterSecondConfirmation?.reconciliation,
        'duplicate',
      );
      assert.ok(otherCardAfterSecondConfirmation);
      assert.equal(otherCardAfterSecondConfirmation?.reconciliation, 'new');
      assert.equal(
        (
          await importPluggyTransaction(
            owner.id,
            confirmation(preview, otherCardAfterSecondConfirmation),
          )
        ).result,
        'imported',
      );

      const purchases = await prisma.expense.findMany({
        where: { userId: owner.id, providerImportKey: { not: null } },
        include: { splits: true },
      });
      const firstExpense = purchases.find(
        ({ providerImportKey }) =>
          providerImportKey === first.providerImportKey,
      );
      const sameCardSecondExpense = purchases.find(
        ({ providerImportKey }) =>
          providerImportKey === sameCardSecond.providerImportKey,
      );
      const otherCardExpense = purchases.find(
        ({ providerImportKey }) =>
          providerImportKey === otherCardPurchase.providerImportKey,
      );
      assert.equal(purchases.length, 3);
      assert.ok(firstExpense);
      assert.ok(sameCardSecondExpense);
      assert.ok(otherCardExpense);
      assert.equal(Number(firstExpense.amount), 55);
      assert.deepEqual(
        firstExpense.splits.map(({ amount, cardId }) => [
          Number(amount),
          cardId,
        ]),
        [[55, firstCard.id]],
      );
      assert.equal(Number(sameCardSecondExpense.amount), 55);
      assert.deepEqual(
        sameCardSecondExpense.splits.map(({ amount, cardId }) => [
          Number(amount),
          cardId,
        ]),
        [[55, firstCard.id]],
      );
      assert.equal(Number(otherCardExpense.amount), 55);
      assert.deepEqual(
        otherCardExpense.splits.map(({ amount, cardId }) => [
          Number(amount),
          cardId,
        ]),
        [[55, secondCard.id]],
      );
      assert.equal(
        await prisma.openFinanceImportAudit.count({
          where: { userId: owner.id, action: 'imported' },
        }),
        3,
      );
    },
    [],
    [
      {
        id: 'credit-account-1',
        type: 'CREDIT',
        records: [
          {
            ...movement('purchase-1', 'DEBIT', 55),
            description: 'Same purchase',
          },
          {
            ...movement('purchase-2', 'DEBIT', 55),
            description: 'Same purchase',
          },
        ],
      },
      {
        id: 'credit-account-2',
        type: 'CREDIT',
        records: [
          {
            ...movement('purchase-3', 'DEBIT', 55),
            description: 'Same purchase',
          },
        ],
      },
    ],
  );
});

test('a posted credit waits for manual receipt confirmation before linking an entry', async () => {
  await withSyntheticOwner(async (owner) => {
    const entry = await prisma.entry.create({ data: manualIncome(owner.id) });
    const preview = await getPluggyProviderPreview(owner.id);
    const credit = preview.transactions.find(({ id }) => id === 'credit');
    assert.ok(credit);
    assert.equal(credit.reconciliation, 'review_pending_receipt');
    assert.deepEqual(credit.candidates, [
      {
        id: entry.id,
        kind: 'entry',
        name: 'Entrada manual aguardando',
        date: '2026-12-10',
      },
    ]);

    await assert.rejects(
      importPluggyTransaction(owner.id, confirmation(preview, credit)),
      /Movimentação inválida/,
    );
    const waiting = await prisma.entry.findUniqueOrThrow({
      where: { id: entry.id },
      include: { receipts: true },
    });
    assert.equal(waiting.providerImportKey, null);
    assert.equal(waiting.receipts.length, 0);

    await setReceiptState(owner.id, entry.id, '2026-12', 'received', {
      receivedOn: '2026-12-10',
      expectedUpdatedAt: entry.updatedAt.toISOString(),
    });
    const refreshed = await getPluggyProviderPreview(owner.id);
    const ready = refreshed.transactions.find(({ id }) => id === 'credit');
    assert.ok(ready);
    assert.equal(ready.reconciliation, 'review_match');
    assert.equal(
      (await importPluggyTransaction(owner.id, confirmation(refreshed, ready)))
        .result,
      'linked',
    );

    const linked = await prisma.entry.findUniqueOrThrow({
      where: { id: entry.id },
      include: { receipts: true },
    });
    assert.equal(Number(linked.amount), 56.78);
    assert.equal(linked.date?.toISOString(), entry.date?.toISOString());
    assert.ok(linked.providerImportKey);
    assert.equal(linked.receipts.length, 1);
    assert.equal(Number(linked.receipts[0].amount), 56.78);
    assert.equal(
      await prisma.openFinanceImportAudit.count({
        where: { userId: owner.id, action: 'linked', ledgerId: entry.id },
      }),
      1,
    );
  });
});

test('preview and confirmation use the effective receipt amount and date', async () => {
  await withSyntheticOwner(
    async (owner) => {
      const entry = await prisma.entry.create({
        data: { ...manualIncome(owner.id), amount: 100 },
      });
      await setReceiptState(owner.id, entry.id, '2026-12', 'received', {
        receivedOn: '2026-12-12',
        expectedUpdatedAt: entry.updatedAt.toISOString(),
      });
      await prisma.entry.update({
        where: { id: entry.id },
        data: { amount: 56.78 },
      });

      const preview = await getPluggyProviderPreview(owner.id);
      const scheduledCredit = preview.transactions.find(
        ({ id }) => id === 'scheduled-credit',
      );
      const receivedCredit = preview.transactions.find(
        ({ id }) => id === 'received-credit',
      );
      assert.ok(scheduledCredit);
      assert.ok(receivedCredit);
      assert.equal(scheduledCredit.reconciliation, 'new');
      assert.deepEqual(scheduledCredit.candidates, []);
      assert.equal(receivedCredit.reconciliation, 'review_match');
      assert.deepEqual(receivedCredit.candidates, [
        {
          id: entry.id,
          kind: 'entry',
          name: 'Entrada manual aguardando',
          date: '2026-12-12',
        },
      ]);

      assert.equal(
        (
          await importPluggyTransaction(
            owner.id,
            confirmation(preview, receivedCredit),
          )
        ).result,
        'linked',
      );
      const linked = await prisma.entry.findUniqueOrThrow({
        where: { id: entry.id },
        include: { receipts: true },
      });
      assert.equal(Number(linked.amount), 56.78);
      assert.equal(linked.receipts.length, 1);
      assert.equal(Number(linked.receipts[0].amount), 100);
    },
    [
      movement('scheduled-credit', 'CREDIT', 56.78),
      movement('received-credit', 'CREDIT', 100, '2026-12-12'),
    ],
  );
});

test('a salary credit received outside its competence stays held after a salary increase', async () => {
  const currentMonth = dayKeyInSaoPaulo(new Date()).slice(0, 7);
  const receivedMonth = addDaysToKey(`${currentMonth}-01`, -1).slice(0, 7);
  const receivedOn = `${currentMonth}-05`;
  const receivedAt = new Date(`${receivedOn}T15:00:00.000Z`);

  await withSyntheticOwner(
    async (owner) => {
      await prisma.user.update({
        where: { id: owner.id },
        data: { salary: 3000 },
      });
      const salary = await prisma.entry.create({
        data: {
          userId: owner.id,
          name: 'Salário',
          type: 'salario',
          frequency: 'mensal',
          receiveDay: 5,
          amount: 3000,
          startsAt: new Date(`${receivedMonth}-01T12:00:00.000Z`),
          salaryVersions: {
            create: {
              month: receivedMonth,
              amount: 3000,
              receiveDay: 5,
            },
          },
        },
      });
      await setReceiptState(owner.id, salary.id, receivedMonth, 'waiting');
      await updateProfile(owner.id, { salary: 4000, salaryReceiveDay: 8 });
      await setReceiptState(owner.id, salary.id, receivedMonth, 'received');

      const receipt = await prisma.entryReceipt.findUniqueOrThrow({
        where: { entryId_month: { entryId: salary.id, month: receivedMonth } },
      });
      assert.equal(Number(receipt.amount), 3000);
      await prisma.entryReceipt.update({
        where: { id: receipt.id },
        data: { receivedAt },
      });
      await prisma.entry.update({
        where: { id: salary.id },
        data: { receivedAt },
      });

      const preview = await getPluggyProviderPreview(owner.id);
      const credit = preview.transactions.find(
        ({ id }) => id === 'late-historical-salary-credit',
      );
      assert.ok(credit);
      assert.equal(credit.reconciliation, 'review_recurring');
      assert.deepEqual(
        credit.candidates.map(({ id }) => id),
        [salary.id],
      );
      const differentDate = preview.transactions.find(
        ({ id }) => id === 'same-value-other-date',
      );
      assert.ok(differentDate);
      assert.equal(differentDate.reconciliation, 'new');
      await assert.rejects(
        importPluggyTransaction(owner.id, {
          ...confirmation(preview, credit),
          reconciliation: 'new',
          candidateId: null,
        }),
        /A conciliação mudou/,
      );
      assert.equal(
        await prisma.entry.count({ where: { userId: owner.id } }),
        1,
      );
      assert.equal(
        await prisma.entry.count({
          where: { userId: owner.id, providerImportKey: { not: null } },
        }),
        0,
      );
    },
    [
      movement('late-historical-salary-credit', 'CREDIT', 3000, receivedOn),
      movement(
        'same-value-other-date',
        'CREDIT',
        3000,
        addDaysToKey(receivedOn, 1),
      ),
    ],
  );
});

test('confirmed rows reuse the held snapshot; explicit refresh reads the provider again', async () => {
  providerSnapshotQueries = 0;
  await withSyntheticOwner(async (owner) => {
    let preview = await getPluggyProviderPreview(owner.id);
    const initialProviderQueries = providerSnapshotQueries;
    assert.ok(initialProviderQueries > 0);

    const first = preview.transactions.find(({ id }) => id === 'debit');
    assert.ok(first);
    await importPluggyTransaction(owner.id, confirmation(preview, first));
    preview = await getPluggyProviderPreview(owner.id);
    assert.equal(
      preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === first.providerImportKey,
      )?.reconciliation,
      'duplicate',
      'the first confirmation is reflected in the rebuilt preview',
    );

    const second = preview.transactions.find(({ id }) => id === 'credit');
    assert.ok(second);
    await importPluggyTransaction(owner.id, confirmation(preview, second));
    preview = await getPluggyProviderPreview(owner.id);
    assert.equal(
      preview.transactions.find(
        ({ providerImportKey }) =>
          providerImportKey === second.providerImportKey,
      )?.reconciliation,
      'duplicate',
      'the second confirmation is reflected in the rebuilt preview',
    );
    assert.equal(
      providerSnapshotQueries,
      initialProviderQueries,
      'confirmations must not download the provider history again',
    );

    const beforeExplicitRefresh = providerSnapshotQueries;
    await getPluggyProviderPreview(owner.id, true);
    assert.ok(
      providerSnapshotQueries > beforeExplicitRefresh,
      'an explicit refresh reads a fresh provider snapshot',
    );
  });
});

test('a confirmation is refused after the daily sync read a changed value', async () => {
  await withSyntheticOwner(async (owner) => {
    const preview = await getPluggyProviderPreview(owner.id);
    const row = preview.transactions.find(({ id }) => id === 'debit');
    assert.ok(row);
    // The day turns: the daily sync is due again and the bank corrected it.
    await prisma.openFinanceProviderItem.update({
      where: { providerItemId: itemId },
      data: { lastAttemptAt: null },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const sync = await syncProviderConnection(owner.id, async () => ({
      itemId,
      accounts: [{ id: `${itemId}-account`, type: 'BANK' }],
      transactions: [
        {
          accountId: `${itemId}-account`,
          records: [movement('debit', 'DEBIT', 15.99)],
        },
      ],
      bills: [],
      item: null,
    }));
    assert.equal(sync.status, 'synced');

    await assert.rejects(
      importPluggyTransaction(owner.id, confirmation(preview, row)),
      /leitura mais recente/,
    );
    assert.equal(
      await prisma.expense.count({ where: { userId: owner.id } }),
      0,
    );
  });
});

test('a failed audit write leaves the ledger untouched', async () => {
  await withSyntheticOwner(async (owner) => {
    await prisma.expense.create({
      data: {
        userId: owner.id,
        name: 'Lançamento manual',
        amount: 90,
        category: 'outro',
        frequency: 'unica',
        occurredAt: new Date('2026-12-10T12:00:00.000Z'),
      },
    });
    const preview = await getPluggyProviderPreview(owner.id);
    const importRows = () =>
      preview.transactions.map((row) =>
        importPluggyTransaction(owner.id, confirmation(preview, row)),
      );
    const ledger = async () => ({
      expenses: await prisma.expense.count({ where: { userId: owner.id } }),
      linked: await prisma.expense.count({
        where: { userId: owner.id, providerImportKey: { not: null } },
      }),
      entries: await prisma.entry.count({ where: { userId: owner.id } }),
    });

    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION fail_import_audit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_import_audit BEFORE INSERT ON "OpenFinanceImportAudit"
      FOR EACH ROW WHEN (NEW."action"::text IN ('imported', 'linked'))
      EXECUTE FUNCTION fail_import_audit()`);
    try {
      for (const outcome of await Promise.allSettled(importRows())) {
        assert.equal(outcome.status, 'rejected');
      }
      assert.deepEqual(await ledger(), { expenses: 1, linked: 0, entries: 0 });
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP FUNCTION fail_import_audit() CASCADE',
      );
    }

    const retried = await Promise.all(importRows());
    assert.deepEqual(retried.map(({ result }) => result).sort(), [
      'imported',
      'imported',
      'linked',
    ]);
    assert.deepEqual(await ledger(), { expenses: 2, linked: 2, entries: 1 });
  });
});

test('a confirmation is refused when the shown action no longer applies', async () => {
  await withSyntheticOwner(async (owner) => {
    const expenses = () =>
      prisma.expense.findMany({
        where: { userId: owner.id },
        select: { providerImportKey: true },
      });
    const refused = (preview: Preview) =>
      assert.rejects(
        importPluggyTransaction(
          owner.id,
          confirmation(preview, manualRow(preview)),
        ),
        /Revise a importação/,
      );

    // Shown as "Importar"; a matching manual record appears afterwards.
    const offeredNew = await getPluggyProviderPreview(owner.id);
    const manual = await prisma.expense.create({
      data: manualExpense(owner.id),
    });
    await refused(offeredNew);
    assert.deepEqual(await expenses(), [{ providerImportKey: null }]);

    // Shown as "Vincular"; the candidate is replaced, then removed.
    const offeredLink = await getPluggyProviderPreview(owner.id);
    await prisma.expense.delete({ where: { id: manual.id } });
    const other = await prisma.expense.create({
      data: manualExpense(owner.id),
    });
    await refused(offeredLink);
    assert.deepEqual(await expenses(), [{ providerImportKey: null }]);
    await prisma.expense.delete({ where: { id: other.id } });
    await refused(offeredLink);
    assert.deepEqual(await expenses(), []);

    // The account card changed after the preview.
    const shown = await getPluggyProviderPreview(owner.id);
    const card = await prisma.card.create({
      data: {
        userId: owner.id,
        name: 'Cartão sintético',
        closingDay: 1,
      },
    });
    await prisma.openFinanceProviderAccount.updateMany({
      where: { userId: owner.id },
      data: { cardId: card.id },
    });
    await refused(shown);
    assert.deepEqual(await expenses(), []);
  });
});

test('the shown action is rechecked under the user write lock', async () => {
  await withSyntheticOwner(async (owner) => {
    const preview = await getPluggyProviderPreview(owner.id);
    let pending: Promise<unknown> = Promise.resolve();
    // Another write holds the lock while the confirmation passes its first read.
    await withUserWriteLockTransaction(owner.id, async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid() AS pid
      `;
      pending = assert.rejects(
        importPluggyTransaction(
          owner.id,
          confirmation(preview, manualRow(preview)),
        ),
        /Revise a importação/,
      );
      await waitForBlockedUserWrite(pid);
      await tx.expense.create({ data: manualExpense(owner.id) });
    });
    await pending;
    assert.equal(
      await prisma.expense.count({
        where: { userId: owner.id, providerImportKey: null },
      }),
      1,
    );
  });
});

test('provider preview takes the user lock before locking provider account rows', async () => {
  const originalDebit = records[0];
  try {
    await withSyntheticOwner(async (owner) => {
      await getPluggyProviderPreview(owner.id);
      records[0] = movement('debit', 'DEBIT', 15.99);
      const refreshRequest: { value: Promise<Preview> | null } = {
        value: null,
      };

      await withUserWriteLockTransaction(owner.id, async (tx) => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid
        `;
        refreshRequest.value = getPluggyProviderPreview(owner.id, true);
        void refreshRequest.value.catch(() => undefined);
        await waitForBlockedUserWrite(pid);

        const accounts = await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "OpenFinanceProviderAccount"
          WHERE "userId" = ${owner.id}
          FOR UPDATE NOWAIT
        `;
        assert.equal(accounts.length, 1);
      });

      const refreshed = refreshRequest.value;
      assert.ok(refreshed);
      const preview = await refreshed;
      assert.equal(
        preview.transactions.find(({ id }) => id === 'debit')?.amount,
        '-15.99',
      );
    });
  } finally {
    records[0] = originalDebit;
  }
});

test('a confirmation refuses a bank snapshot replaced while waiting for the user lock', async () => {
  const originalDebit = records[0];
  try {
    await withSyntheticOwner(async (owner) => {
      const preview = await getPluggyProviderPreview(owner.id);
      const debit = preview.transactions.find(({ id }) => id === 'debit');
      assert.ok(debit);
      let pending: Promise<unknown> = Promise.resolve();
      const refreshRequest: { value: Promise<Preview> | null } = {
        value: null,
      };

      await withUserWriteLockTransaction(owner.id, async (tx) => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid
        `;
        pending = assert.rejects(
          importPluggyTransaction(owner.id, confirmation(preview, debit)),
          /A movimentação mudou no banco/,
        );
        await waitForBlockedUserWrite(pid);

        records[0] = movement('debit', 'DEBIT', 15.99);
        refreshRequest.value = getPluggyProviderPreview(owner.id, true);
        void refreshRequest.value.catch(() => undefined);
        await waitForBlockedUserWrite(pid, 2);
      });

      await pending;
      const refreshed = refreshRequest.value;
      assert.ok(refreshed);
      await refreshed;
      assert.equal(
        await prisma.expense.count({ where: { userId: owner.id } }),
        0,
      );
      assert.equal(
        await prisma.openFinanceImportAudit.count({
          where: { userId: owner.id, action: { in: ['imported', 'linked'] } },
        }),
        0,
      );
    });
  } finally {
    records[0] = originalDebit;
  }
});

test('a refresh waits for an in-flight confirmation before replacing its reviewed snapshot', async () => {
  const originalDebit = records[0];
  try {
    await withSyntheticOwner(async (owner) => {
      const preview = await getPluggyProviderPreview(owner.id);
      const debit = preview.transactions.find(({ id }) => id === 'debit');
      assert.ok(debit);
      let confirmationRequest:
        ReturnType<typeof importPluggyTransaction> | undefined;
      let refreshRequest:
        ReturnType<typeof getPluggyProviderPreview> | undefined;
      let previewDuringRefresh:
        ReturnType<typeof getPluggyProviderPreview> | undefined;

      // SHARE permits the preflight reads, then holds the new ledger row insert
      // after the confirmation has passed its snapshot identity check.
      try {
        await prisma.$transaction(async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pg_backend_pid() AS pid
          `;
          await tx.$executeRawUnsafe('LOCK TABLE "Expense" IN SHARE MODE');

          confirmationRequest = importPluggyTransaction(
            owner.id,
            confirmation(preview, debit),
          );
          void confirmationRequest.catch(() => undefined);
          await waitForBlockedUserWrite(pid);

          records[0] = movement('debit', 'DEBIT', 15.99);
          refreshRequest = getPluggyProviderPreview(owner.id, true);
          void refreshRequest.catch(() => undefined);
          await waitForBlockedUserWrite(pid, 2);

          previewDuringRefresh = getPluggyProviderPreview(owner.id);
          void previewDuringRefresh.catch(() => undefined);
          await waitForBlockedUserWrite(pid, 3);
        });
      } finally {
        await Promise.allSettled(
          [confirmationRequest, refreshRequest, previewDuringRefresh].filter(
            (request): request is NonNullable<typeof request> =>
              Boolean(request),
          ),
        );
      }

      assert.ok(confirmationRequest);
      assert.ok(refreshRequest);
      assert.ok(previewDuringRefresh);
      const [confirmed, refreshed, duringRefresh] = await Promise.all([
        confirmationRequest,
        refreshRequest,
        previewDuringRefresh,
      ]);
      assert.equal(confirmed.result, 'imported');
      assert.equal(
        duringRefresh.transactions.find(({ id }) => id === 'debit')?.amount,
        '-12.34',
        'a preview started while refresh waits sees the still-active snapshot',
      );
      assert.equal(
        refreshed.transactions.find(({ id }) => id === 'debit')?.amount,
        '-15.99',
      );

      const imported = await prisma.expense.findFirstOrThrow({
        where: { userId: owner.id, providerImportKey: debit.providerImportKey },
      });
      assert.equal(Number(imported.amount), 12.34);
      assert.equal(imported.providerFingerprint, debit.fingerprint);
    });
  } finally {
    records[0] = originalDebit;
  }
});

test('a possible invoice payment is imported only as the action shown', async () => {
  records.push({
    ...movement('hint', 'DEBIT', 33),
    description: 'Compra cartão débito sintética',
  });
  try {
    await withSyntheticOwner(async (owner) => {
      const preview = await getPluggyProviderPreview(owner.id);
      const row = preview.transactions.find(({ id }) => id === 'hint');
      assert.ok(row);
      assert.equal(row.reconciliation, 'review_possible_bill');

      await assert.rejects(
        importPluggyTransaction(owner.id, {
          ...confirmation(preview, row),
          reconciliation: 'new',
        }),
        /Revise a importação/,
      );
      const { result } = await importPluggyTransaction(
        owner.id,
        confirmation(preview, row),
      );
      assert.equal(result, 'imported');
    });
  } finally {
    records.pop();
  }
});

test('a candidate added after the screen was drawn refuses the confirmation', async () => {
  await withSyntheticOwner(async (owner) => {
    const imported = (suffix: string) =>
      prisma.expense.create({
        data: {
          ...manualExpense(owner.id),
          id: `${owner.id}-${suffix}`,
          providerImportKey: `pluggy:gone-${suffix}`,
        },
      });
    await imported('a');
    const shown = await getPluggyProviderPreview(owner.id);
    const row = manualRow(shown);
    assert.equal(row.reconciliation, 'review_possible_duplicate');

    // Sorted after the first, which therefore stays the same.
    await imported('b');
    await assert.rejects(
      importPluggyTransaction(owner.id, confirmation(shown, row)),
      /Revise a importação/,
    );
    assert.equal(await prisma.expense.count({ where: { userId: owner.id } }), 2);

    const reviewed = await getPluggyProviderPreview(owner.id);
    const result = await importPluggyTransaction(
      owner.id,
      confirmation(reviewed, manualRow(reviewed)),
    );
    assert.equal(result.result, 'imported');
    assert.equal(await prisma.expense.count({ where: { userId: owner.id } }), 3);
  });
});
