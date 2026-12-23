import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getProviderRowView,
  summarizeProviderRows,
} from '@/lib/open-finance-provider-view';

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
    'ambiguous',
    'unknown-status',
  ]) {
    assert.equal(getProviderRowView(status).action, null, status);
  }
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
