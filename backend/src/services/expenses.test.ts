/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import (define DATABASE_URL antes de carregar @/lib/prisma) */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { todayKeyInSaoPaulo } from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';

import {
  parseCreateExpense,
  parsePayExpenseBody,
  parseStatementImportKeyBody,
  parseUpdateExpense,
} from './expense-input';
import {
  assertExpenseFrequencyTransitionSafe,
  assertOneOffMutationSafe,
  cashAmountOf,
  createExpense,
  existingSplitInputs,
  isSafeOneOffCashCorrection,
  linkCardPurchaseStatementKey,
  projectedRecurringEndAt,
  requiresVersionedCardProjection,
  serializeExpense,
} from './expenses';

function status(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error.status;
    throw error;
  }
  return null;
}

test('serializeExpense returns payment import keys but keeps the expense key internal', () => {
  const paymentImportKey = `arquivo-import:${'a'.repeat(64)}`;
  const expense = {
    id: 'expense-1',
    amount: 12,
    statementImportKey: null,
    providerImportKey: `pluggy:${'a'.repeat(64)}`,
    providerFingerprint: 'b'.repeat(64),
    splits: [],
    payments: [{
      month: '2026-09',
      amount: 12,
      paidAt: new Date('2026-09-14T12:00:00.000Z'),
      statementImportKey: paymentImportKey,
    }, {
      month: '2026-10',
      amount: 8,
      paidAt: new Date('2026-10-14T12:00:00.000Z'),
      statementImportKey: null,
    }],
  } as unknown as Parameters<typeof serializeExpense>[0];

  const serialized = serializeExpense(expense);
  assert.equal('statementImportKey' in serialized, false);
  assert.equal('providerImportKey' in serialized, false);
  assert.equal('providerFingerprint' in serialized, false);
  assert.equal(serialized.payments?.[0]?.statementImportKey, paymentImportKey);
  assert.equal('statementImportKey' in (serialized.payments?.[1] ?? {}), false);
});

test('schedule-only edits with historical versions must validate the full card cycle', () => {
  assert.equal(requiresVersionedCardProjection(true, false, 2, 'semanal'), true);
  assert.equal(requiresVersionedCardProjection(true, false, 2, 'mensal'), true);
  assert.equal(requiresVersionedCardProjection(false, true, 0, 'mensal'), true);
  assert.equal(requiresVersionedCardProjection(true, false, 0, 'mensal'), false);
  assert.equal(requiresVersionedCardProjection(false, false, 2, 'mensal'), false);
  assert.equal(requiresVersionedCardProjection(true, false, 2, 'unica'), false);
});

test('manual one-off PIX correction reconciles the same receipt for date and amount', () => {
  const oldDate = new Date('2026-10-09T12:00:00Z');
  const newDate = new Date('2026-11-02T12:00:00Z');
  const base = {
    oldDate, newDate, oldAmount: 120, newAmount: 120,
    cashAmount: 120, allPix: true, hasCardComponent: false,
    payments: [{ month: '2026-10', amount: 120, paidAt: oldDate }],
  };
  assert.equal(isSafeOneOffCashCorrection(base), true);
  assert.equal(isSafeOneOffCashCorrection({ ...base, newAmount: 130 }), true);
  assert.equal(isSafeOneOffCashCorrection({ ...base, allPix: false }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, hasCardComponent: true }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, payments: [] }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, payments: [base.payments[0], base.payments[0]] }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, payments: [{ ...base.payments[0], month: '2026-09' }] }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, payments: [{ ...base.payments[0], paidAt: newDate }] }), false);
  assert.equal(isSafeOneOffCashCorrection({ ...base, newDate: oldDate }), true);
  assert.equal(isSafeOneOffCashCorrection({ ...base, newAmount: 0 }), false);
});

test('card projections respect explicit clearing of a recurring end date', () => {
  const end = new Date('2026-02-01T16:00:00.000Z');
  assert.equal(projectedRecurringEndAt(undefined, end), end);
  assert.equal(projectedRecurringEndAt(null, end), null);
  assert.equal(projectedRecurringEndAt(new Date('2026-02-10T16:00:00.000Z'), end)?.toISOString().slice(0, 10), '2026-02-10');
});

test('cash amount is the PIX share, or everything without splits', () => {
  assert.equal(cashAmountOf([], 120), 120);
  assert.equal(
    cashAmountOf(
      [
        { kind: 'card', amount: 33.33 },
        { kind: 'pix', amount: 66.67 },
      ],
      100,
    ),
    66.67,
  );
  assert.equal(cashAmountOf([{ kind: 'card', amount: 100 }], 100), 0);
});

test('existing split inputs come from rows or from the legacy cardId', () => {
  const rows = existingSplitInputs({
    cardId: null,
    splits: [
      { kind: 'pix', cardId: null, percent: 60 },
      { kind: 'card', cardId: 'c1', percent: 40 },
    ] as never,
  });
  assert.deepEqual(rows, [
    { kind: 'pix', percent: 60 },
    { kind: 'card', cardId: 'c1', percent: 40 },
  ]);
  assert.deepEqual(existingSplitInputs({ cardId: 'c9', splits: [] }), [
    { kind: 'card', cardId: 'c9', percent: 100 },
  ]);
  assert.deepEqual(existingSplitInputs({ cardId: null, splits: [] }), []);
});

test('create input enforces required fields and category rules', () => {
  const base = { name: 'Aluguel', amount: '1500', category: 'outro' };
  const parsed = parseCreateExpense({ ...base, notes: ' obs ' });
  assert.equal(parsed.frequency, 'mensal');
  assert.equal(parsed.notes, 'obs');
  assert.equal(parsed.customTagId, null);

  assert.equal(
    status(() => parseCreateExpense({})),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, amount: '0' })),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, category: 'cofrinho' })),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, category: 'investimento' })),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, frequency: 'diaria' })),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, cardId: 7 })),
    400,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, notes: 7 })),
    400,
  );
});

test('expense creation validates and recovers statement import keys', () => {
  const marker = `arquivo-import:${'d'.repeat(64)}`;
  const base = { name: 'Compra do extrato', amount: 10, category: 'outro' };

  assert.equal(parseCreateExpense({ ...base, statementImportKey: marker }).statementImportKey, marker);
  assert.equal(
    parseCreateExpense({ ...base, notes: `Importado por arquivo · ${marker}` }).statementImportKey,
    marker,
  );
  assert.equal(
    status(() => parseCreateExpense({ ...base, statementImportKey: 'invalid' })),
    400,
  );
});

test('createExpense rejects a statement key already linked to a same-user recurring payment', async (t) => {
  const userId = 'synthetic-user';
  const statementImportKey = `arquivo-import:${'e'.repeat(64)}`;
  const today = todayKeyInSaoPaulo();
  let createCalls = 0;
  let paymentLookupUserId: string | undefined;

  const fakeTransaction = {
    $queryRaw: async () => [],
    expense: {
      findFirst: async () => null,
      create: async () => {
        createCalls += 1;
        return {
          id: 'new-expense',
          frequency: 'unica',
          amount: 25,
          createdAt: new Date(`${today}T12:00:00.000Z`),
          occurredAt: new Date(`${today}T12:00:00.000Z`),
        };
      },
      findUniqueOrThrow: async () => ({ id: 'new-expense' }),
    },
    entry: { findFirst: async () => null },
    expensePayment: {
      findFirst: async (args: {
        where?: {
          statementImportKey?: string;
          expense?: { is?: { userId?: string } };
        };
      }) => {
        paymentLookupUserId = args.where?.expense?.is?.userId;
        return args.where?.statementImportKey === statementImportKey &&
          paymentLookupUserId === userId
          ? { expenseId: 'paid-recurring-expense', month: today.slice(0, 7) }
          : null;
      },
      create: async () => ({}),
    },
    entryReceipt: { findFirst: async () => null },
    expenseSplit: { deleteMany: async () => ({ count: 0 }) },
  };

  const prismaInstance = prisma as unknown as Record<string, unknown>;
  const transactionDescriptor = Object.getOwnPropertyDescriptor(prismaInstance, '$transaction');
  Object.defineProperty(prismaInstance, '$transaction', {
    configurable: true,
    value: async (operation: (tx: unknown) => Promise<unknown>) => operation(fakeTransaction),
  });
  t.after(() => {
    if (transactionDescriptor) {
      Object.defineProperty(prismaInstance, '$transaction', transactionDescriptor);
    } else {
      Reflect.deleteProperty(prismaInstance, '$transaction');
    }
  });

  await assert.rejects(
    () => createExpense(userId, parseCreateExpense({
      name: 'Débito sintético repetido',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      date: today,
      statementImportKey,
    })),
    (error: unknown) => error instanceof AppError && error.status === 409,
  );
  assert.equal(createCalls, 0);
  assert.equal(paymentLookupUserId, userId);
});

test('createExpense rejects reimporting a statement expense that was voided', async (t) => {
  const userId = 'synthetic-user';
  const statementImportKey = `arquivo-import:${'f'.repeat(64)}`;
  const today = todayKeyInSaoPaulo();
  let createCalls = 0;
  const archivedExpense = {
    id: 'voided-expense',
    archivedAt: new Date(`${today}T12:00:00.000Z`),
  };
  const fakeTransaction = {
    $queryRaw: async () => [],
    expense: {
      findFirst: async () => archivedExpense,
      create: async () => {
        createCalls += 1;
        return {};
      },
    },
    entry: { findFirst: async () => null },
    expensePayment: { findFirst: async () => null },
    entryReceipt: { findFirst: async () => null },
  };

  const prismaInstance = prisma as unknown as Record<string, unknown>;
  const transactionDescriptor = Object.getOwnPropertyDescriptor(prismaInstance, '$transaction');
  Object.defineProperty(prismaInstance, '$transaction', {
    configurable: true,
    value: async (operation: (tx: unknown) => Promise<unknown>) => operation(fakeTransaction),
  });
  t.after(() => {
    if (transactionDescriptor) {
      Object.defineProperty(prismaInstance, '$transaction', transactionDescriptor);
    } else {
      Reflect.deleteProperty(prismaInstance, '$transaction');
    }
  });

  await assert.rejects(
    () => createExpense(userId, parseCreateExpense({
      name: 'Despesa sintética anulada',
      amount: 25,
      category: 'outro',
      frequency: 'unica',
      date: today,
      statementImportKey,
    })),
    (error: unknown) => error instanceof AppError &&
      error.status === 409 && /anulad[oa]/i.test(error.message),
  );
  assert.equal(createCalls, 0);
});

test('update input keeps absent fields undefined', () => {
  const parsed = parseUpdateExpense({ name: 'Novo nome' });
  assert.equal(parsed.name, 'Novo nome');
  assert.equal(parsed.amount, undefined);
  assert.equal(parsed.notes, undefined);
  assert.equal(parsed.cardId, undefined);
  assert.equal(parsed.splits, undefined);
  assert.equal(parseUpdateExpense({ notes: null }).notes, null);
  assert.equal(
    status(() => parseUpdateExpense({ name: '   ' })),
    400,
  );
  assert.equal(
    status(() => parseUpdateExpense({ category: 'x' })),
    400,
  );
  assert.equal(
    status(() => parseUpdateExpense({ category: 'investimento' })),
    400,
  );
});

test('pay body needs a valid month', () => {
  assert.deepEqual(
    parsePayExpenseBody({ month: '2026-09' }),
    { month: '2026-09', statementImportKey: null },
  );
  assert.equal(
    status(() => parsePayExpenseBody({ month: '2026-9' })),
    400,
  );
});

test('pay body validates a statement import key with its reviewed amount', () => {
  const statementImportKey = `arquivo-import:${'b'.repeat(64)}`;
  assert.deepEqual(
    parsePayExpenseBody({ month: '2026-09', statementImportKey, expectedAmountCents: 4000 }),
    { month: '2026-09', statementImportKey, expectedAmountCents: 4000 },
  );
  assert.equal(
    status(() => parsePayExpenseBody({ month: '2026-09', statementImportKey: 'invalid' })),
    400,
  );
});

test('pay body requires a positive integer expected amount for statement imports', () => {
  const statementImportKey = `arquivo-import:${'b'.repeat(64)}`;

  assert.deepEqual(
    parsePayExpenseBody({ month: '2026-09', statementImportKey, expectedAmountCents: 4000 }),
    { month: '2026-09', statementImportKey, expectedAmountCents: 4000 },
  );
  assert.equal(
    status(() => parsePayExpenseBody({ month: '2026-09', statementImportKey })),
    400,
  );
  assert.equal(
    status(() => parsePayExpenseBody({ month: '2026-09', statementImportKey, expectedAmountCents: 40.5 })),
    400,
  );
});

test('card statement association body requires the reviewed card identity', () => {
  const statementImportKey = `arquivo-import:${'b'.repeat(64)}`;

  assert.deepEqual(
    parseStatementImportKeyBody({
      statementImportKey,
      expectedAmountCents: 2500,
      expectedCardId: 'card-reviewed',
    }),
    { statementImportKey, expectedAmountCents: 2500, expectedCardId: 'card-reviewed' },
  );
  assert.equal(
    status(() => parseStatementImportKeyBody({ statementImportKey, expectedAmountCents: 2500 })),
    400,
  );
});

test('card statement association rejects a purchase moved after review under the user lock', async (t) => {
  const userId = 'synthetic-user';
  const statementImportKey = `arquivo-import:${'a'.repeat(64)}`;
  const expense = {
    id: 'synthetic-expense',
    userId,
    cardId: 'card-current',
    amount: 25,
    frequency: 'unica',
    isInvoice: false,
    notes: null,
    statementImportKey: null,
    splits: [],
  };
  let lockAcquired = false;
  let lockUserId: string | undefined;
  let updateCalls = 0;
  const fakeTransaction = {
    $queryRaw: async (...args: unknown[]) => {
      lockUserId = args[1] as string;
      lockAcquired = lockUserId === userId;
      return [];
    },
    expense: {
      findFirst: async () => {
        assert.equal(lockAcquired, true);
        return expense;
      },
      findFirstOrThrow: async () => expense,
      update: async () => {
        updateCalls += 1;
        return expense;
      },
    },
    entry: { findFirst: async () => null },
    expensePayment: { findFirst: async () => null },
    entryReceipt: { findFirst: async () => null },
  };

  const prismaInstance = prisma as unknown as Record<string, unknown>;
  const transactionDescriptor = Object.getOwnPropertyDescriptor(prismaInstance, '$transaction');
  Object.defineProperty(prismaInstance, '$transaction', {
    configurable: true,
    value: async (operation: (tx: unknown) => Promise<unknown>) => operation(fakeTransaction),
  });
  t.after(() => {
    if (transactionDescriptor) {
      Object.defineProperty(prismaInstance, '$transaction', transactionDescriptor);
    } else {
      Reflect.deleteProperty(prismaInstance, '$transaction');
    }
  });

  await assert.rejects(
    () => Reflect.apply(linkCardPurchaseStatementKey, undefined, [
      userId,
      expense.id,
      statementImportKey,
      2500,
      'card-reviewed',
    ]),
    (error: unknown) => error instanceof AppError &&
      error.status === 409 &&
      /revise novamente a sugestão/i.test(error.message),
  );
  assert.equal(lockUserId, userId);
  assert.equal(updateCalls, 0);
});

test('F01: paid one-off cash cannot be repriced or moved to a card', () => {
  assert.equal(
    status(() =>
      assertOneOffMutationSafe({
        paymentCount: 1,
        oldCashAmount: 100,
        newCashAmount: 0,
        hasCardSettlement: false,
      }),
    ),
    409,
  );
  assert.equal(
    status(() =>
      assertOneOffMutationSafe({
        paymentCount: 1,
        oldCashAmount: 40,
        newCashAmount: 60,
        hasCardSettlement: true,
      }),
    ),
    409,
  );
});

test('F01: settled card cannot be repriced; unbilled card can switch to PIX once', () => {
  assert.equal(
    status(() =>
      assertOneOffMutationSafe({
        paymentCount: 0,
        oldCashAmount: 0,
        newCashAmount: 0,
        hasCardSettlement: true,
      }),
    ),
    409,
  );
  assert.equal(
    assertOneOffMutationSafe({
      paymentCount: 0,
      oldCashAmount: 0,
      newCashAmount: 35,
      hasCardSettlement: false,
    }),
    true,
  );
  assert.equal(
    assertOneOffMutationSafe({
      paymentCount: 0,
      oldCashAmount: 0,
      newCashAmount: 0,
      hasCardSettlement: false,
    }),
    false,
  );
});

test('Codex P2: returning a one-off to recurring fails closed regardless of historical snapshot availability', () => {
  for (const next of ['mensal', 'semanal']) {
    assert.throws(
      () => assertExpenseFrequencyTransitionSafe('unica', next),
      /nova despesa|novo lançamento|histórico/i,
    );
  }
  for (const [oldFrequency, nextFrequency] of [
    ['mensal', 'unica'],
    ['semanal', 'mensal'],
    ['unica', 'unica'],
  ]) {
    assert.doesNotThrow(() => assertExpenseFrequencyTransitionSafe(oldFrequency, nextFrequency));
  }
});

test('independent P2: recurring card debt cannot become a one-off and hide unbilled monthly obligations', () => {
  assert.throws(
    () => assertExpenseFrequencyTransitionSafe('mensal', 'unica', true),
    /fatura|cartão|histórico|nova despesa/i,
  );
  assert.throws(
    () => assertExpenseFrequencyTransitionSafe('semanal', 'unica', true),
    /fatura|cartão|histórico|nova despesa/i,
  );
  assert.doesNotThrow(() => assertExpenseFrequencyTransitionSafe('mensal', 'unica', false));
});
