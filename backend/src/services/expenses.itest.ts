import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { processUserCardBilling } from '@/lib/card-billing';
import { todayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';

import { parseCreateExpense, parseUpdateExpense } from './expense-input';
import { archiveExpense, createExpense, payExpense, updateExpense } from './expenses';

const day = todayKeyInSaoPaulo();
const [year, month] = day.split('-').map(Number);
const afterCurrentClosing = new Date(Date.UTC(year, month, 2, 16));

async function createTestUser() {
  return prisma.user.create({
    data: {
      name: 'F01 one-off accounting',
      email: `expense-f01-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  });
}

async function cleanup(userId: string) {
  const expenses = await prisma.expense.findMany({
    where: { userId },
    select: { id: true },
  });
  const ids = expenses.map((expense) => expense.id);
  await prisma.expensePayment.deleteMany({ where: { expenseId: { in: ids } } });
  await prisma.expenseSplit.deleteMany({ where: { expenseId: { in: ids } } });
  await prisma.expense.deleteMany({ where: { userId } });
  await prisma.card.deleteMany({ where: { userId } });
  await prisma.user.delete({ where: { id: userId } });
}

async function createTestCard(userId: string, name: string) {
  return prisma.card.create({
    data: { userId, name, closingDay: 31 },
  });
}

test('F01: a settled PIX one-off permits correcting a typo in amount but never changing payment method', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'PIX change target');
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Pago via PIX',
        amount: 100,
        category: 'outro',
        frequency: 'unica',
        date: day,
      }),
    );

    for (const change of [
      { cardId: card.id },
      {
        splits: [
          { kind: 'pix', percent: 50 },
          { kind: 'card', cardId: card.id, percent: 50 },
        ],
      },
    ]) {
      await assert.rejects(
        () => updateExpense(user.id, expense.id, parseUpdateExpense(change)),
        /pagamento registrado/,
      );
    }

    const renamed = await updateExpense(
      user.id,
      expense.id,
      parseUpdateExpense({ name: 'Novo nome', notes: 'mesma compra' }),
    );
    assert.equal(renamed.name, 'Novo nome');
    await updateExpense(
      user.id,
      expense.id,
      parseUpdateExpense({
        amount: 125.50,
      }),
    );
    const corrected = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    assert.equal(Number(corrected.amount), 125.50);
    assert.equal(renamed.cardId, null);
    assert.deepEqual(
      (
        await prisma.expensePayment.findMany({
          where: { expenseId: expense.id },
        })
      ).map((payment) => Number(payment.amount)),
      [125.50],
    );
    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 0,
      },
    );
  } finally {
    await cleanup(user.id);
  }
});

test('deleting a paid manual PIX expense voids the ledger without deleting its audit payment', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'Mistaken expense', amount: 85, category: 'outro',
      frequency: 'unica', date: day,
    }));
    const original = await prisma.expensePayment.findFirstOrThrow({
      where: { expenseId: expense.id },
    });
    await archiveExpense(user.id, expense.id);
    const voided = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    assert.ok(voided.archivedAt);
    assert.ok(voided.voidedAt);
    assert.equal(Number(voided.amount), 85);
    const payment = await prisma.expensePayment.findFirstOrThrow({
      where: { expenseId: expense.id },
    });
    assert.equal(payment.id, original.id);
    assert.equal(Number(payment.amount), 85);
    await assert.rejects(() => archiveExpense(user.id, expense.id), /não encontrada/i);
    await assert.rejects(() => updateExpense(user.id, expense.id, parseUpdateExpense({amount: 100})), /não encontrada/i);
  } finally {
    await cleanup(user.id);
  }
});

test('correcting a one-off PIX date atomically moves its payment and monthly cash, without duplication', async () => {
  const user = await createTestUser();
  const correctedDay = new Date(`${day}T12:00:00Z`);
  correctedDay.setUTCDate(correctedDay.getUTCDate() - 2);
  const correctedKey = correctedDay.toISOString().slice(0, 10);
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'Data digitada errada', amount: 123.45,
      category: 'outro', frequency: 'unica', date: day,
    }));
    const before = await prisma.expensePayment.findMany({ where: { expenseId: expense.id } });
    assert.equal(before.length, 1);

    await updateExpense(user.id, expense.id, parseUpdateExpense({
      date: correctedKey, name: 'Data corrigida', amount: 123.45,
    }));
    const corrected = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    const payments = await prisma.expensePayment.findMany({ where: { expenseId: expense.id } });
    assert.equal(corrected.occurredAt?.toISOString().slice(0, 10), correctedKey);
    assert.equal(corrected.name, 'Data corrigida');
    assert.equal(payments.length, 1);
    assert.equal(payments[0].id, before[0].id);
    assert.equal(payments[0].paidAt.toISOString().slice(0, 10), correctedKey);
    assert.equal(payments[0].month, correctedKey.slice(0, 7));
    assert.equal(Number(payments[0].amount), 123.45);

    await updateExpense(user.id, expense.id, parseUpdateExpense({ date: correctedKey }));
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 1);
    // Correcting both fields together reuses the same payment and never
    // produces two deductions, even across a calendar month boundary.
    await updateExpense(user.id, expense.id, parseUpdateExpense({
      date: day, amount: 200,
    }));
    const after = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    const finalPayments = await prisma.expensePayment.findMany({
      where: { expenseId: expense.id },
    });
    assert.equal(after.occurredAt?.toISOString().slice(0, 10), day);
    assert.equal(Number(after.amount), 200);
    assert.equal(finalPayments.length, 1);
    assert.equal(finalPayments[0].id, before[0].id);
    assert.equal(finalPayments[0].paidAt.toISOString().slice(0, 10), day);
    assert.equal(finalPayments[0].month, day.slice(0, 7));
    assert.equal(Number(finalPayments[0].amount), 200);
  } finally {
    await cleanup(user.id);
  }
});

test('F01: a paid recurring PIX expense cannot turn into one-off and duplicate its paid cycle', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Recorrência quitada',
        amount: 90,
        category: 'outro',
        frequency: 'mensal',
        startsAt: day,
        dueDay: Number(day.slice(-2)),
      }),
    );
    const paidMonth = day.slice(0, 7);
    await payExpense(user.id, expense.id, paidMonth);
    await assert.rejects(
      () =>
        updateExpense(
          user.id,
          expense.id,
          parseUpdateExpense({ frequency: 'unica', date: day }),
        ),
      /pagamento registrado/,
    );
    const persisted = await prisma.expense.findUniqueOrThrow({
      where: { id: expense.id },
    });
    assert.equal(persisted.frequency, 'mensal');
    assert.deepEqual(
      (
        await prisma.expensePayment.findMany({
          where: { expenseId: expense.id },
        })
      ).map((payment) => Number(payment.amount)),
      [90],
    );
  } finally {
    await cleanup(user.id);
  }
});

test('statement import key stays with one paid recurring expense occurrence', async () => {
  const user = await createTestUser();
  try {
    const first = await createExpense(user.id, parseCreateExpense({
      name: 'Aluguel recorrente',
      amount: 1300,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    const second = await createExpense(user.id, parseCreateExpense({
      name: 'Aluguel recorrente',
      amount: 1300,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    const paidMonth = day.slice(0, 7);
    const statementImportKey = `arquivo-import:${'c'.repeat(64)}`;

    await payExpense(user.id, first.id, paidMonth, statementImportKey, 130_000);
    const payment = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: first.id, month: paidMonth } },
    });
    assert.equal(payment.statementImportKey, statementImportKey);

    await payExpense(user.id, first.id, paidMonth, statementImportKey, 130_000);
    await assert.rejects(
      () => payExpense(user.id, second.id, paidMonth, statementImportKey, 130_000),
      /referência.*pagamento|pagamento.*referência/i,
    );
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: first.id } }), 1);
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: second.id } }), 0);
  } finally {
    await cleanup(user.id);
  }
});

test('statement key attaches to an existing payment without changing its amount or date', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'PIX já pago',
      amount: 40,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    const monthKey = day.slice(0, 7);
    const statementImportKey = `arquivo-import:${'f'.repeat(64)}`;
    await payExpense(user.id, expense.id, monthKey);
    const before = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });

    await payExpense(user.id, expense.id, monthKey, statementImportKey, 4000);

    const linked = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });
    assert.equal(linked.statementImportKey, statementImportKey);
    assert.equal(Number(linked.amount), Number(before.amount));
    assert.equal(linked.paidAt.getTime(), before.paidAt.getTime());

    await assert.rejects(
      () => payExpense(user.id, expense.id, monthKey, `arquivo-import:${'g'.repeat(64)}`, 4000),
      /vinculado a outra refer[eê]ncia do arquivo/i,
    );
    const unchanged = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });
    assert.equal(unchanged.statementImportKey, statementImportKey);
    assert.equal(Number(unchanged.amount), Number(before.amount));
    assert.equal(unchanged.paidAt.getTime(), before.paidAt.getTime());
  } finally {
    await cleanup(user.id);
  }
});

test('statement key attaches to an existing one-off payment without changing its amount or date', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'Compra avulsa jÃ¡ paga',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      date: day,
    }));
    const monthKey = day.slice(0, 7);
    const statementImportKey = `arquivo-import:${'j'.repeat(64)}`;
    const before = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });

    await assert.rejects(
      () => payExpense(user.id, expense.id, monthKey, statementImportKey, 2400),
      /valor da ocorr\u00eancia.*mudou|valor esperado/i,
    );
    const unchanged = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });
    assert.equal(unchanged.statementImportKey, null);
    assert.equal(Number(unchanged.amount), Number(before.amount));
    assert.equal(unchanged.paidAt.getTime(), before.paidAt.getTime());

    await payExpense(user.id, expense.id, monthKey, statementImportKey, 2500);
    const linked = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });
    assert.equal(linked.statementImportKey, statementImportKey);
    assert.equal(Number(linked.amount), Number(before.amount));
    assert.equal(linked.paidAt.getTime(), before.paidAt.getTime());

    await payExpense(user.id, expense.id, monthKey, statementImportKey, 2500);
    await assert.rejects(
      () => payExpense(user.id, expense.id, monthKey, `arquivo-import:${'k'.repeat(64)}`, 2500),
      /vinculado a outra refer[e\u00ea]ncia do arquivo/i,
    );
  } finally {
    await cleanup(user.id);
  }
});

test('statement key attaches to a historical PIX payment after the monthly expense becomes card-only', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'Card-only current obligation');
    const historicalPaidAt = new Date(Date.UTC(year, month - 2, 25, 12));
    const historicalMonth = historicalPaidAt.toISOString().slice(0, 7);
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'Aluguel exemplo',
      amount: 40,
      category: 'outro',
      frequency: 'mensal',
      startsAt: new Date(Date.UTC(year, month - 2, 1, 12)).toISOString().slice(0, 10),
      dueDay: 25,
    }));
    await payExpense(user.id, expense.id, historicalMonth);
    await prisma.expensePayment.update({
      where: { expenseId_month: { expenseId: expense.id, month: historicalMonth } },
      data: { paidAt: historicalPaidAt },
    });
    await updateExpense(user.id, expense.id, parseUpdateExpense({ amount: 100, cardId: card.id }));

    const before = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: historicalMonth } },
    });
    const statementImportKey = `arquivo-import:${'h'.repeat(64)}`;

    await assert.rejects(
      () => payExpense(user.id, expense.id, historicalMonth, statementImportKey, 3900),
      /valor da ocorr[eê]ncia.*mudou|valor esperado/i,
    );
    const unchanged = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: historicalMonth } },
    });
    assert.equal(unchanged.statementImportKey, null);
    assert.equal(Number(unchanged.amount), Number(before.amount));
    assert.equal(unchanged.paidAt.getTime(), before.paidAt.getTime());

    await payExpense(user.id, expense.id, historicalMonth, statementImportKey, 4000);
    const linked = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: historicalMonth } },
    });
    assert.equal(linked.statementImportKey, statementImportKey);
    assert.equal(Number(linked.amount), Number(before.amount));
    assert.equal(linked.paidAt.getTime(), before.paidAt.getTime());

    await assert.rejects(
      () => payExpense(user.id, expense.id, historicalMonth, `arquivo-import:${'i'.repeat(64)}`, 4000),
      /vinculado a outra refer[eê]ncia do arquivo/i,
    );
  } finally {
    await cleanup(user.id);
  }
});

test('statement payment rejects when the PIX amount changed after review', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'PIX recorrente alterado',
      amount: 40,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    const monthKey = day.slice(0, 7);
    const statementImportKey = `arquivo-import:${'d'.repeat(64)}`;
    await updateExpense(user.id, expense.id, parseUpdateExpense({ amount: 60 }));

    await assert.rejects(
      () => payExpense(user.id, expense.id, monthKey, statementImportKey, 4000),
      /valor da ocorr[eê]ncia.*mudou|valor esperado/i,
    );
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 0);
  } finally {
    await cleanup(user.id);
  }
});

test('statement payment does not mark an existing occurrence with a different amount', async () => {
  const user = await createTestUser();
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'PIX concorrente',
      amount: 60,
      category: 'outro',
      frequency: 'mensal',
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    const monthKey = day.slice(0, 7);
    const statementImportKey = `arquivo-import:${'e'.repeat(64)}`;
    await payExpense(user.id, expense.id, monthKey);

    await assert.rejects(
      () => payExpense(user.id, expense.id, monthKey, statementImportKey, 4000),
      /valor da ocorr[eê]ncia.*mudou|valor esperado/i,
    );
    const payment = await prisma.expensePayment.findUniqueOrThrow({
      where: { expenseId_month: { expenseId: expense.id, month: monthKey } },
    });
    assert.equal(Number(payment.amount), 60);
    assert.equal(payment.statementImportKey, null);
  } finally {
    await cleanup(user.id);
  }
});

test('P2: card recurring debt cannot become one-off and lose an unbilled historical obligation', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'Card-only obligation history');
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Old recurring card debt',
        amount: 100,
        category: 'outro',
        frequency: 'mensal',
        startsAt: day,
        dueDay: Number(day.slice(-2)),
        cardId: card.id,
      }),
    );
    await assert.rejects(
      () => updateExpense(user.id, expense.id, parseUpdateExpense({
        frequency: 'unica', date: day, amount: 10,
      })),
      /histórico|fatura|nova despesa/i,
      'converting the still-unbilled R$100 card charge to R$10 one-off must fail',
    );
    const unchanged = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    assert.equal(unchanged.frequency, 'mensal');
    assert.equal(Number(unchanged.amount), 100);
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 0);

    const oneOff = await createExpense(user.id, parseCreateExpense({
      name: 'Independent one-off', amount: 200, category: 'outro',
      frequency: 'unica', date: day, cardId: card.id,
    }));
    for (const amount of [200, 100]) {
      await assert.rejects(
        () => updateExpense(user.id, oneOff.id, parseUpdateExpense({
          frequency: 'mensal',
          startsAt: day,
          dueDay: Number(day.slice(-2)),
          amount,
        })),
        /nova despesa|novo lançamento|histórico/i,
      );
    }

    const persisted = await prisma.expense.findUniqueOrThrow({ where: { id: oneOff.id } });
    assert.equal(persisted.frequency, 'unica', 'failed reentry must not mutate frequency');
    assert.equal(Number(persisted.amount), 200, 'failed reentry must not mutate amount');
    assert.deepEqual(
      (await prisma.expenseObligationVersion.findMany({
        where: { expenseId: expense.id }, orderBy: { sequence: 'asc' },
      })).map((version) => [version.effectiveMonth, Number(version.amount)]),
      [[day.slice(0, 7), 100]],
      'immutable original historical card obligation must survive rejected conversion',
    );
  } finally {
    await cleanup(user.id);
  }
});

test('F01: settled split PIX + billed card cannot change amount, split, card or frequency', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'Charged card');
    const otherCard = await createTestCard(user.id, 'New card');
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Split realizado',
        amount: 100,
        category: 'outro',
        frequency: 'unica',
        date: day,
        splits: [
          { kind: 'pix', percent: 40 },
          { kind: 'card', cardId: card.id, percent: 60 },
        ],
      }),
    );

    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 1,
      },
    );
    const invoice = await prisma.expense.findFirstOrThrow({
      where: { userId: user.id, isInvoice: true },
    });
    assert.equal(Number(invoice.amount), 60);
    const invoiceMonth = invoice.billingPeriodEnd!.toISOString().slice(0, 7);
    await payExpense(user.id, invoice.id, invoiceMonth);

    for (const change of [
      { amount: 200 },
      {
        splits: [
          { kind: 'pix', percent: 50 },
          { kind: 'card', cardId: card.id, percent: 50 },
        ],
      },
      {
        splits: [
          { kind: 'pix', percent: 40 },
          { kind: 'card', cardId: otherCard.id, percent: 60 },
        ],
      },
      { frequency: 'mensal', startsAt: day, dueDay: 23 },
    ]) {
      await assert.rejects(
        () => updateExpense(user.id, expense.id, parseUpdateExpense(change)),
        // A one-off never reuses an old recurring obligation's price chain;
        // both the transition guard and paid-expense guard fail closed.
        'frequency' in change
          ? /pagamento registrado|nova despesa|histórico/
          : /pagamento registrado/,
      );
    }

    await updateExpense(
      user.id,
      expense.id,
      parseUpdateExpense({ name: 'Split renomeado' }),
    );
    const payments = await prisma.expensePayment.findMany({
      where: { expenseId: expense.id },
    });
    const invoicePayments = await prisma.expensePayment.findMany({
      where: { expenseId: invoice.id },
    });
    assert.deepEqual(
      payments.map((p) => Number(p.amount)),
      [40],
    );
    assert.deepEqual(
      invoicePayments.map((p) => Number(p.amount)),
      [60],
    );
    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 0,
      },
    );
  } finally {
    await cleanup(user.id);
  }
});

test('F01: card-only one-off can gain PIX before closing with one atomic cash payment', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'Unbilled card');
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Compra do dia',
        amount: 100,
        category: 'outro',
        frequency: 'unica',
        date: day,
        cardId: card.id,
      }),
    );
    const change = parseUpdateExpense({
      splits: [
        { kind: 'pix', percent: 30 },
        { kind: 'card', cardId: card.id, percent: 70 },
      ],
    });
    await updateExpense(user.id, expense.id, change);
    await updateExpense(user.id, expense.id, change);

    assert.deepEqual(
      (
        await prisma.expensePayment.findMany({
          where: { expenseId: expense.id },
        })
      ).map((payment) => Number(payment.amount)),
      [30],
    );
    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 1,
      },
    );
    const invoices = await prisma.expense.findMany({
      where: { userId: user.id, isInvoice: true },
    });
    assert.deepEqual(
      invoices.map((invoice) => Number(invoice.amount)),
      [70],
    );
    await assert.rejects(
      () =>
        updateExpense(user.id, expense.id, parseUpdateExpense({ amount: 120 })),
      /pagamento registrado/,
    );
    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 0,
      },
    );
  } finally {
    await cleanup(user.id);
  }
});

test('F01: a billed card-only one-off remains immutable even with no cash payment', async () => {
  const user = await createTestUser();
  try {
    const card = await createTestCard(user.id, 'Paid billing card');
    const otherCard = await createTestCard(user.id, 'Other billing card');
    const expense = await createExpense(
      user.id,
      parseCreateExpense({
        name: 'Somente cartão',
        amount: 100,
        category: 'outro',
        frequency: 'unica',
        date: day,
        cardId: card.id,
      }),
    );
    assert.deepEqual(
      await processUserCardBilling(user.id, afterCurrentClosing),
      {
        createdCount: 1,
      },
    );
    assert.deepEqual(
      await prisma.expensePayment.findMany({
        where: { expenseId: expense.id },
      }),
      [],
    );

    for (const change of [
      { amount: 110 },
      { cardId: otherCard.id },
      {
        splits: [
          { kind: 'pix', percent: 50 },
          { kind: 'card', cardId: otherCard.id, percent: 50 },
        ],
      },
    ]) {
      await assert.rejects(
        () => updateExpense(user.id, expense.id, parseUpdateExpense(change)),
        /faturada/,
      );
    }
    const renamed = await updateExpense(
      user.id,
      expense.id,
      parseUpdateExpense({ name: 'Nome ajustado' }),
    );
    assert.equal(renamed.name, 'Nome ajustado');
    assert.equal(Number(renamed.amount), 100);
    assert.equal(
      await prisma.expense.count({
        where: { userId: user.id, isInvoice: true },
      }),
      1,
    );
  } finally {
    await cleanup(user.id);
  }
});
