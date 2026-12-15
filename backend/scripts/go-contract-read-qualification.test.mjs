import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  createReadQualificationRoutes,
  readQualificationEnabled,
} from './go-contract-read-qualification.ts';

test('read qualification is explicit and covers the seven additional #163 GET contracts', () => {
  assert.equal(readQualificationEnabled([]), false);
  assert.equal(readQualificationEnabled(['--qualify']), false);
  assert.equal(readQualificationEnabled(['--qualify-reads']), true);

  const routes = createReadQualificationRoutes('parity-read-qualification-bank');
  assert.deepEqual(routes.map(({ path }) => path), [
    '/cards',
    '/piggy-banks',
    '/financial-history?snapshot=2026-10-25T12%3A00%3A00.000Z&limit=2',
    '/piggy-banks/cash-movements',
    '/piggy-banks/parity-read-qualification-bank/transactions',
    '/assets/BTC/transactions',
    '/patrimony/settings',
  ]);
  assert.deepEqual(routes.map(({ contractTime }) => contractTime ?? false), [
    true,
    true,
    false,
    false,
    false,
    false,
    false,
  ]);

  const bodies = [
    [{ id: 'parity-read-qualification-card' }],
    [{ id: 'parity-read-qualification-bank' }],
    {
      snapshot: '2026-10-25T12:00:00.000Z',
      expenses: [
        { id: 'parity-read-qualification-expense-z' },
        { id: 'parity-read-qualification-expense-m' },
      ],
      incomes: [
        { id: 'parity-read-qualification-entry-z' },
        { id: 'parity-read-qualification-entry-m' },
      ],
      nextExpenseCursor: 'expense-cursor',
      nextIncomeCursor: 'income-cursor',
    },
    [{ type: 'deposit', amount: 3.21, date: '2026-10-20' }],
    [{ id: 'parity-read-qualification-transaction' }],
    [{ id: 'parity-read-qualification-asset-btc' }],
    { baseDate: '2026-02-03', openingCashBrl: '1234.56' },
  ];

  for (const [index, route] of routes.entries()) {
    assert.doesNotThrow(() => route.assertBody(bodies[index]));
    assert.throws(() => route.assertBody(null));
  }
});

test('the default CI qualification keeps the additional read mode opt-in', () => {
  const backendPackage = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );

  assert.equal(
    backendPackage.scripts['test:go-contract:qualify'],
    'tsx scripts/go-contract.ts --load --qualify',
  );
  assert.equal(
    backendPackage.scripts['test:go-contract:qualify:reads'],
    'tsx scripts/go-contract.ts --load --qualify --qualify-reads',
  );
});

test('financial history qualification follows stable tied rows across both ledger pages', () => {
  const history = createReadQualificationRoutes('parity-read-qualification-bank').find(
    ({ path }) => path.startsWith('/financial-history?'),
  );
  assert.ok(history);

  const firstPage = {
    snapshot: '2026-10-25T12:00:00.000Z',
    expenses: [
      { id: 'parity-read-qualification-expense-z' },
      { id: 'parity-read-qualification-expense-m' },
    ],
    incomes: [
      { id: 'parity-read-qualification-entry-z' },
      { id: 'parity-read-qualification-entry-m' },
    ],
    nextExpenseCursor: 'expense-cursor',
    nextIncomeCursor: 'income-cursor',
  };
  history.assertBody(firstPage);

  assert.equal(typeof history.nextPage, 'function');
  const nextPage = history.nextPage(firstPage);
  const nextURL = new URL(nextPage.path, 'http://localhost');
  assert.equal(nextURL.searchParams.get('snapshot'), '2026-10-25T12:00:00.000Z');
  assert.equal(nextURL.searchParams.get('limit'), '2');
  assert.equal(nextURL.searchParams.get('expenseCursor'), 'expense-cursor');
  assert.equal(nextURL.searchParams.get('incomeCursor'), 'income-cursor');
  assert.doesNotThrow(() => nextPage.assertBody({
    snapshot: '2026-10-25T12:00:00.000Z',
    expenses: [{ id: 'parity-read-qualification-expense-a' }],
    incomes: [{ id: 'parity-read-qualification-entry-a' }],
    nextExpenseCursor: null,
    nextIncomeCursor: null,
  }));
});

test('financial history qualification continues after expenses are exhausted', () => {
  const history = createReadQualificationRoutes('parity-read-qualification-bank').find(
    ({ path }) => path.startsWith('/financial-history?'),
  );
  assert.ok(history);

  const nextPage = history.nextPage({
    snapshot: '2026-10-25T12:00:00.000Z',
    nextExpenseCursor: null,
    nextIncomeCursor: 'income-cursor',
  });
  const nextURL = new URL(nextPage.path, 'http://localhost');
  assert.equal(nextURL.searchParams.get('snapshot'), '2026-10-25T12:00:00.000Z');
  assert.equal(nextURL.searchParams.get('limit'), '2');
  assert.equal(nextURL.searchParams.get('expenseCursor'), 'end');
  assert.equal(nextURL.searchParams.get('incomeCursor'), 'income-cursor');
  assert.doesNotThrow(() => nextPage.assertBody({
    snapshot: '2026-10-25T12:00:00.000Z',
    expenses: [],
    incomes: [{ id: 'parity-read-qualification-entry-a' }],
    nextExpenseCursor: null,
    nextIncomeCursor: null,
  }));
});
