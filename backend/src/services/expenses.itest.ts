import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '@/app';
import { AUTH_COOKIE_NAME, signAuthToken } from '@/lib/auth';
import { processUserCardBilling } from '@/lib/card-billing';
import { todayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';

import { parseCreateExpense, parseUpdateExpense } from './expense-input';
import { archiveExpense, createExpense, payExpense, updateExpense } from './expenses';

const day = todayKeyInSaoPaulo();
const [year, month] = day.split('-').map(Number);
const afterCurrentClosing = new Date(Date.UTC(year, month, 2, 16));

test('authenticated API links a card purchase marker without creating a cash payment', async () => {
  const users = await Promise.all([1, 2].map((index) => prisma.user.create({
    data: {
      name: `Card import link ${index}`,
      email: `card-import-link-${index}-${randomUUID()}@example.invalid`,
      passwordHash: 'test-only-not-a-login-hash',
    },
  })));
  let server: ReturnType<ReturnType<typeof createApp>['listen']> | undefined;
  try {
    const card = await createTestCard(users[0].id, 'Synthetic card');
    const otherCard = await createTestCard(users[0].id, 'Synthetic replacement card');
    const expense = await createExpense(users[0].id, parseCreateExpense({
      name: 'Mercado',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      cardId: card.id,
      date: '2026-12-14',
      notes: 'Nota original',
    }));
    server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const statementImportKey = `arquivo-import:${'c'.repeat(64)}`;
    const request = async (
      userId: string | null,
      expectedAmountCents: number,
      key = statementImportKey,
      expenseId = expense.id,
      expectedCardId = card.id,
    ) => {
      const response = await fetch(`${origin}/expenses/${expenseId}/statement-import-key`, {
        method: 'POST',
        headers: {
          Origin: origin,
          ...(userId ? { Cookie: `${AUTH_COOKIE_NAME}=${signAuthToken(userId, 0)}` } : {}),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ statementImportKey: key, expectedAmountCents, expectedCardId }),
      });
      const data = response.headers.get('content-type')?.includes('application/json')
        ? await response.json() as Record<string, unknown>
        : {};
      return { status: response.status, data };
    };

    assert.equal((await request(null, 2500)).status, 401);
    assert.equal((await request(users[1].id, 2500)).status, 404);
    assert.equal((await request(users[0].id, 2500, 'invalid')).status, 400);
    assert.equal((await request(users[0].id, 2400)).status, 409);
    assert.equal(
      (await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } })).statementImportKey,
      null,
    );
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 0);

    const movedExpense = await createExpense(users[0].id, parseCreateExpense({
      name: 'Compra movida entre cartões',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      cardId: card.id,
      date: '2026-12-14',
    }));
    await updateExpense(users[0].id, movedExpense.id, parseUpdateExpense({ cardId: otherCard.id }));
    const staleCardRequest = await request(
      users[0].id,
      2500,
      `arquivo-import:${'d'.repeat(64)}`,
      movedExpense.id,
      card.id,
    );
    assert.equal(staleCardRequest.status, 409);
    assert.match(String(staleCardRequest.data.error), /revise novamente a sugestão/i);
    assert.equal(
      (await prisma.expense.findUniqueOrThrow({ where: { id: movedExpense.id } })).statementImportKey,
      null,
    );

    const longNotesExpense = await createExpense(users[0].id, parseCreateExpense({
      name: 'Compra com observação longa',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      cardId: card.id,
      date: '2026-12-14',
      notes: 'n'.repeat(420),
    }));
    assert.equal(
      (await request(users[0].id, 2500, `arquivo-import:${'e'.repeat(64)}`, longNotesExpense.id)).status,
      409,
    );
    const longNotesAfter = await prisma.expense.findUniqueOrThrow({ where: { id: longNotesExpense.id } });
    assert.equal(longNotesAfter.statementImportKey, null);
    assert.equal(longNotesAfter.notes, 'n'.repeat(420));

    const recurringExpense = await createExpense(users[0].id, parseCreateExpense({
      name: 'Assinatura recorrente',
      amount: 25,
      category: 'outro',
      frequency: 'mensal',
      cardId: card.id,
      startsAt: day,
      dueDay: Number(day.slice(-2)),
    }));
    assert.equal(
      (await request(users[0].id, 2500, `arquivo-import:${'f'.repeat(64)}`, recurringExpense.id)).status,
      409,
    );
    assert.equal(
      (await prisma.expense.findUniqueOrThrow({ where: { id: recurringExpense.id } })).statementImportKey,
      null,
    );

    const linked = await request(users[0].id, 2500);
    assert.equal(linked.status, 200);
    assert.equal('statementImportKey' in linked.data, false);
    assert.equal(String(linked.data.notes).includes(statementImportKey), true);
    const saved = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    assert.equal(saved.statementImportKey, statementImportKey);
    assert.equal(saved.notes, `Nota original\nImportado por arquivo · ${statementImportKey}`);
    assert.equal(Number(saved.amount), 25);
    assert.equal(saved.occurredAt?.toISOString().slice(0, 10), '2026-12-14');
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 0);

    await prisma.expense.update({ where: { id: expense.id }, data: { name: 'Mercado renomeado' } });
    assert.equal((await request(users[0].id, 2500)).status, 200);
    assert.equal((await request(users[0].id, 2500, `arquivo-import:${'d'.repeat(64)}`)).status, 409);
    assert.equal((await request(users[1].id, 2500)).status, 404);
    assert.equal(await prisma.expensePayment.count({ where: { expenseId: expense.id } }), 0);

    const otherExpense = await createExpense(users[0].id, parseCreateExpense({
      name: 'Outra compra',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      cardId: card.id,
      date: '2026-12-14',
    }));
    assert.equal((await request(users[0].id, 2500, statementImportKey, otherExpense.id)).status, 409);
    assert.equal(
      (await prisma.expense.findUniqueOrThrow({ where: { id: otherExpense.id } })).statementImportKey,
      null,
    );
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await Promise.all(users.map((user) => cleanup(user.id)));
  }
});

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

test('reimporting a voided statement expense returns conflict and keeps the ledger voided', async () => {
  const user = await createTestUser();
  const statementImportKey = `arquivo-import:${'f'.repeat(64)}`;
  let server: ReturnType<ReturnType<typeof createApp>['listen']> | undefined;
  try {
    const expense = await createExpense(user.id, parseCreateExpense({
      name: 'Despesa de extrato sintética',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      date: day,
      notes: `Importado por arquivo · ${statementImportKey}`,
      statementImportKey,
    }));
    await archiveExpense(user.id, expense.id);
    const archived = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });

    server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${origin}/expenses`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: `${AUTH_COOKIE_NAME}=${signAuthToken(user.id, 0)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Despesa de extrato sintética',
        amount: 25,
        category: 'outro',
        frequency: 'unica',
        date: day,
        notes: `Importado por arquivo · ${statementImportKey}`,
        statementImportKey,
      }),
    });
    const body = await response.json() as { error?: string };

    assert.equal(response.status, 409);
    assert.match(body.error ?? '', /anulad[oa]/i);
    const after = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    assert.equal(after.statementImportKey, statementImportKey);
    assert.equal(after.archivedAt?.getTime(), archived.archivedAt?.getTime());
    assert.equal(after.voidedAt?.getTime(), archived.voidedAt?.getTime());
    assert.equal(await prisma.expense.count({ where: { userId: user.id, statementImportKey } }), 1);
    assert.equal(await prisma.expense.count({
      where: { userId: user.id, statementImportKey, archivedAt: null },
    }), 0);
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await cleanup(user.id);
  }
});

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
