import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { todayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';

import { createEntry, parseCreateEntry, setReceiptState } from './entries';
import { parseCreateExpense } from './expense-input';
import { createExpense, payExpense } from './expenses';

async function createTestUser() {
  return prisma.user.create({
    data: {
      name: 'Statement import test',
      email: `statement-import-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  });
}

async function cleanup(userIds: string[]) {
  await prisma.entryReceipt.deleteMany({
    where: { entry: { userId: { in: userIds } } },
  });
  await prisma.entry.deleteMany({ where: { userId: { in: userIds } } });
  const expenses = await prisma.expense.findMany({
    where: { userId: { in: userIds } },
    select: { id: true },
  });
  const expenseIds = expenses.map((expense) => expense.id);
  await prisma.expensePayment.deleteMany({
    where: { expenseId: { in: expenseIds } },
  });
  await prisma.expenseSplit.deleteMany({
    where: { expenseId: { in: expenseIds } },
  });
  await prisma.expense.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

function marker() {
  return `arquivo-import:${createHash('sha256').update(randomUUID()).digest('hex')}`;
}

test('statement import writes are idempotent per user and transaction', async () => {
  const users = await Promise.all([createTestUser(), createTestUser()]);
  const day = todayKeyInSaoPaulo();
  const entryMarker = marker();
  const expenseMarker = marker();

  try {
    const entryInput = parseCreateEntry({
      name: 'Crédito sintético',
      amount: 37.25,
      type: 'outro',
      frequency: 'unica',
      date: day,
      notes: `Importado por arquivo · ${entryMarker}`,
      statementImportKey: entryMarker,
    });
    const [firstEntry, repeatedEntry] = await Promise.all([
      createEntry(users[0].id, entryInput),
      createEntry(users[0].id, entryInput),
    ]);

    assert.equal(repeatedEntry.id, firstEntry.id);
    assert.equal(
      await prisma.entry.count({
        where: { userId: users[0].id, statementImportKey: entryMarker },
      }),
      1,
    );

    const otherUserEntry = await createEntry(users[1].id, entryInput);
    assert.notEqual(otherUserEntry.id, firstEntry.id);
    await assert.rejects(
      createExpense(users[0].id, parseCreateExpense({
        name: 'Crédito sintético',
        amount: 37.25,
        category: 'outro',
        frequency: 'unica',
        date: day,
        notes: `Importado por arquivo · ${entryMarker}`,
        statementImportKey: entryMarker,
      })),
      (error: unknown) => error instanceof AppError && error.status === 409,
    );

    const expenseInput = parseCreateExpense({
      name: 'Débito sintético',
      amount: 21.40,
      category: 'outro',
      frequency: 'unica',
      date: day,
      notes: `Importado por arquivo · ${expenseMarker}`,
      statementImportKey: expenseMarker,
    });
    const [firstExpense, repeatedExpense] = await Promise.all([
      createExpense(users[1].id, expenseInput),
      createExpense(users[1].id, expenseInput),
    ]);

    assert.equal(repeatedExpense.id, firstExpense.id);
    assert.equal(
      await prisma.expense.count({
        where: { userId: users[1].id, statementImportKey: expenseMarker },
      }),
      1,
    );
  } finally {
    await cleanup(users.map((user) => user.id));
  }
});

test('statement keys cannot be reused between recurring payments and new expenses in either order', async () => {
  const user = await createTestUser();
  const day = todayKeyInSaoPaulo();
  const month = day.slice(0, 7);
  const paymentFirstMarker = marker();
  const expenseFirstMarker = marker();

  try {
    const paymentFirstRecurring = await createExpense(user.id, parseCreateExpense({
      name: 'Despesa recorrente sintética',
      amount: 80,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    await payExpense(user.id, paymentFirstRecurring.id, month, paymentFirstMarker, 8000);

    await assert.rejects(
      () => createExpense(user.id, parseCreateExpense({
        name: 'Débito importado duplicado',
        amount: 80,
        category: 'outro',
        frequency: 'unica',
        date: day,
        statementImportKey: paymentFirstMarker,
      })),
      (error: unknown) => error instanceof AppError && error.status === 409,
    );

    const expenseFirstRecurring = await createExpense(user.id, parseCreateExpense({
      name: 'Outra despesa recorrente sintética',
      amount: 90,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    await createExpense(user.id, parseCreateExpense({
      name: 'Débito importado sintético',
      amount: 90,
      category: 'outro',
      frequency: 'unica',
      date: day,
      statementImportKey: expenseFirstMarker,
    }));

    await assert.rejects(
      () => payExpense(user.id, expenseFirstRecurring.id, month, expenseFirstMarker, 9000),
      (error: unknown) => error instanceof AppError && error.status === 409,
    );

    assert.equal(
      await prisma.expensePayment.count({
        where: { expenseId: paymentFirstRecurring.id, statementImportKey: paymentFirstMarker },
      }),
      1,
    );
    assert.equal(
      await prisma.expensePayment.count({
        where: { expenseId: expenseFirstRecurring.id, statementImportKey: expenseFirstMarker },
      }),
      0,
    );
  } finally {
    await cleanup([user.id]);
  }
});

test('statement receipt keys bind a confirmed entry and prevent duplicate ledger writes', async () => {
  const user = await createTestUser();
  const day = todayKeyInSaoPaulo();
  const month = day.slice(0, 7);
  const statementImportKey = marker();

  try {
    const [confirmedEntry, competingEntry] = await Promise.all([1, 2].map(() =>
      prisma.entry.create({
        data: {
          userId: user.id,
          name: 'Freelance sintético',
          amount: '130.00',
          frequency: 'unica',
          type: 'outro',
          date: new Date(`${day}T12:00:00.000Z`),
        },
      }),
    ));
    const request = {
      receivedOn: day,
      expectedUpdatedAt: confirmedEntry.updatedAt.toISOString(),
      statementImportKey,
      expectedAmountCents: 13000,
    };

    const received = await setReceiptState(
      user.id,
      confirmedEntry.id,
      month,
      'received',
      request,
    );
    const receipt = received.receipts?.[0] as { statementImportKey?: string } | undefined;
    assert.equal(receipt?.statementImportKey, statementImportKey);
    assert.equal(Number(received.receipts?.[0]?.amount), 130);

    await assert.rejects(
      () => setReceiptState(user.id, competingEntry.id, month, 'received', {
        receivedOn: day,
        expectedUpdatedAt: competingEntry.updatedAt.toISOString(),
        statementImportKey,
        expectedAmountCents: 13000,
      }),
      (error: unknown) => error instanceof AppError && error.status === 409,
    );
    await assert.rejects(
      () => createExpense(user.id, parseCreateExpense({
        name: 'Crédito duplicado como despesa',
        amount: 130,
        category: 'outro',
        frequency: 'unica',
        date: day,
        statementImportKey,
      })),
      (error: unknown) => error instanceof AppError && error.status === 409,
    );

    assert.equal(
      await prisma.entryReceipt.count({
        where: { entryId: { in: [confirmedEntry.id, competingEntry.id] } },
      }),
      1,
    );
    assert.equal(
      await prisma.entryReceipt.count({
        where: { entryId: competingEntry.id },
      }),
      0,
    );
  } finally {
    await cleanup([user.id]);
  }
});
