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

// The service caches its provider client, so the whole file uses one item.
const itemId = `synthetic-item-${randomUUID()}`;

test.after(() => prisma.$disconnect());

async function withSyntheticOwner(
  run: (owner: { id: string }) => Promise<void>,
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
  globalThis.fetch = syntheticProvider(itemId);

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
    await prisma.user.delete({ where: { id: owner.id } });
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
        providerImportKey: preview.transactions[0].providerImportKey,
        fingerprint: '0'.repeat(64),
      }),
      /mudou no banco/,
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
        importPluggyTransaction(owner.id, {
          providerImportKey: row.providerImportKey,
          fingerprint: row.fingerprint,
        }),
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
    assert.deepEqual(
      retried.map(({ result }) => result).sort(),
      ['imported', 'imported', 'linked'],
    );
    assert.deepEqual(await ledger(), { expenses: 2, linked: 2, entries: 1 });
  });
});
