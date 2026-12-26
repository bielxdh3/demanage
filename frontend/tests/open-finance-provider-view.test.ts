import assert from 'node:assert/strict';
import test from 'node:test';

import * as providerView from '@/lib/open-finance-provider-view';

const { getNextProviderActionKey, getProviderRowView, summarizeProviderRows } =
  providerView;

test('only new and single-match movements offer a write action', () => {
  assert.equal(getProviderRowView('new').action, 'Importar');
  assert.equal(
    getProviderRowView('review_match').action,
    'Vincular ao lançamento existente',
  );
  for (const status of [
    'pending',
    'duplicate',
    'needs_card',
    'review',
    'review_invoice_payment',
    'review_changed',
    'review_recurring',
    'review_pending_receipt',
    'ambiguous',
    'unknown-status',
  ]) {
    assert.equal(getProviderRowView(status).action, null, status);
  }
});

test('a pending one-off entry tells the user to confirm receipt before linking', () => {
  assert.deepEqual(getProviderRowView('review_pending_receipt'), {
    label:
      'Entrada avulsa aguardando recebimento: confirme em Entradas e atualize a revisão antes de vincular',
    action: null,
  });
});

test('a possible invoice payment can be imported as another expense', () => {
  assert.equal(
    getProviderRowView('review_possible_bill').action,
    'Importar como outra despesa',
  );
});

test('the summary counts importable, imported and held movements', () => {
  assert.deepEqual(
    summarizeProviderRows(
      ['new', 'review_match', 'duplicate', 'pending'].map((reconciliation) => ({
        reconciliation,
      })),
    ),
    { actionable: 2, imported: 1, held: 1 },
  );
});

test('a bank amount uses the currency returned by the provider', () => {
  const format = Reflect.get(providerView, 'formatProviderCurrency');
  const formatted =
    typeof format === 'function' ? format(100, 'USD') : undefined;

  assert.match(formatted ?? '', /^US\$\s+100,00$/);
});

test('a bank amount reports when its currency was not returned', () => {
  const format = Reflect.get(providerView, 'formatProviderCurrency');
  const formatted =
    typeof format === 'function' ? format(100, null) : undefined;

  assert.equal(formatted, 'Moeda não informada');
});

test('focus advances to the next actionable provider row and stops after the last one', () => {
  const rows = [
    { providerImportKey: 'first', reconciliation: 'new', candidates: [] },
    { providerImportKey: 'held', reconciliation: 'pending', candidates: [] },
    {
      providerImportKey: 'last',
      reconciliation: 'review_match',
      candidates: [{ name: 'Lançamento manual' }],
    },
  ];

  assert.equal(getNextProviderActionKey(rows, 'first'), 'last');
  assert.equal(getNextProviderActionKey(rows, 'last'), null);
});

test('a possible duplicate says so and stays importable on explicit choice', () => {
  const view = getProviderRowView('review_possible_duplicate');
  assert.match(view.label, /Possível duplicata/);
  assert.doesNotMatch(view.label, /cartão/);
  assert.equal(view.action, 'Importar mesmo assim (é outra movimentação)');
});

test('an ambiguous row lists each record with its origin', () => {
  const describe = Reflect.get(providerView, 'describeProviderCandidate');
  assert.equal(typeof describe, 'function');
  assert.equal(
    describe({ kind: 'expense', name: 'Mercado', date: '2026-12-10', imported: true }),
    'Já importada do banco: despesa “Mercado”, de 10/12/2026',
  );
  assert.equal(
    describe({ kind: 'entry', name: 'Venda', date: '2026-12-10' }),
    'Lançamento manual: entrada “Venda”, de 10/12/2026',
  );
});

test('a possible duplicate label also covers the record dated the day before', () => {
  assert.match(
    getProviderRowView('review_possible_duplicate').label,
    /mesma data ou na véspera/,
  );
});
