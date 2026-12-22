import '@/test-support/require-disposable-database';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { prisma } from '@/lib/prisma';
import {
  getPluggyProviderPreview,
  importPluggyTransaction,
} from '@/services/open-finance-provider';

function movement(id: string, type: 'DEBIT' | 'CREDIT', amount: number) {
  return {
    id,
    type,
    amount,
    date: '2026-12-10',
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

function syntheticProvider(itemId: string): typeof fetch {
  return async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/auth') return Response.json({ apiKey: 'synthetic-key' });
    if (pathname === '/accounts') {
      return Response.json({
        results: [{ id: `${itemId}-account`, type: 'BANK' }],
        totalPages: 1,
      });
    }
    return Response.json({ results: records, next: null });
  };
}

test('reviewed provider movements reach the ledger exactly once', async () => {
  const owner = await prisma.user.create({
    data: {
      name: 'Synthetic import owner',
      email: `open-finance-import-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  });
  const itemId = `synthetic-item-${randomUUID()}`;
  const previousEnv = { ...process.env };
  const previousFetch = globalThis.fetch;
  Object.assign(process.env, {
    OPEN_FINANCE_ENABLED: 'true',
    OPEN_FINANCE_USER_ID: owner.id,
    PLUGGY_CLIENT_ID: 'fake_client',
    PLUGGY_CLIENT_SECRET: 'fake_secret',
    PLUGGY_ITEM_ID: itemId,
  });
  globalThis.fetch = syntheticProvider(itemId);

  try {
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
    const importAll = () =>
      Promise.all(
        preview.transactions.map((row) =>
          importPluggyTransaction(owner.id, {
            providerImportKey: row.providerImportKey,
            fingerprint: row.fingerprint,
          }),
        ),
      );
    // Concurrent confirmations of the same rows, then nine more replays.
    await Promise.all([importAll(), importAll()]).catch((error: unknown) => {
      // A concurrent link may lose the race; the replay below must still settle.
      assert.match(String(error), /Revise a importação/);
    });
    for (let run = 0; run < 9; run += 1) await importAll();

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
        providerImportKey: preview.transactions[0].providerImportKey,
        fingerprint: '0'.repeat(64),
      }),
      /mudou no banco/,
    );
  } finally {
    globalThis.fetch = previousFetch;
    process.env = previousEnv;
    await prisma.expensePayment.deleteMany({
      where: { expense: { userId: owner.id } },
    });
    await prisma.entryReceipt.deleteMany({
      where: { entry: { userId: owner.id } },
    });
    await prisma.user.delete({ where: { id: owner.id } });
    await prisma.$disconnect();
  }
});
