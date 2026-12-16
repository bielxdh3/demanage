import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { todayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';

import { createEntry, parseCreateEntry } from './entries';
import { parseCreateExpense } from './expense-input';
import { createExpense } from './expenses';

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
