import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeProviderTransaction } from '@/lib/open-finance-import';

const syntheticProviderPages = [
  [
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-001',
      direction: 'debit',
      amountMagnitude: '25.40',
      billId: 'synthetic-bill-001',
    },
  ],
  [
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-002',
      direction: 'credit',
      amountMagnitude: '130.00',
    },
    {
      provider: 'synthetic-bank',
      accountId: 'synthetic-account-001',
      transactionId: 'synthetic-transaction-001',
      direction: 'debit',
      amountMagnitude: '25.40',
    },
  ],
] as const;

const normalizedDeliveries = syntheticProviderPages
  .flatMap((page) => page)
  .map(normalizeProviderTransaction);

const reorderedNormalizedDeliveries = [...syntheticProviderPages]
  .reverse()
  .flatMap((page) => [...page])
  .map(normalizeProviderTransaction);

test('provider record identity is stable across pages and duplicate delivery', () => {
  assert.equal(normalizedDeliveries[0].recordIdentity, normalizedDeliveries[2].recordIdentity);
  assert.notEqual(normalizedDeliveries[0].recordIdentity, normalizedDeliveries[1].recordIdentity);
  assert.equal(new Set(normalizedDeliveries.map((record) => record.recordIdentity)).size, 2);

  assert.notEqual(
    normalizeProviderTransaction({
      ...syntheticProviderPages[0][0],
      accountId: 'synthetic-account-002',
    }).recordIdentity,
    normalizedDeliveries[0].recordIdentity,
  );
  assert.notEqual(
    normalizeProviderTransaction({
      ...syntheticProviderPages[0][0],
      provider: 'synthetic-other-bank',
    }).recordIdentity,
    normalizedDeliveries[0].recordIdentity,
  );
});

test('overlapping pages retain identity when optional bill data differs and order changes', () => {
  const normalizedRecordMultiset = (records: typeof normalizedDeliveries) =>
    records
      .map(({ recordIdentity, signedAmount, billId }) => [recordIdentity, signedAmount, billId])
      .map((record) => JSON.stringify(record))
      .sort();

  assert.deepEqual(
    normalizedRecordMultiset(reorderedNormalizedDeliveries),
    normalizedRecordMultiset(normalizedDeliveries),
  );
  assert.equal(normalizedDeliveries[0].recordIdentity, normalizedDeliveries[2].recordIdentity);
  assert.equal(normalizedDeliveries[0].billId, 'synthetic-bill-001');
  assert.equal(normalizedDeliveries[2].billId, null);
  assert.equal(new Set(normalizedDeliveries.map((record) => record.recordIdentity)).size, 2);
});

test('provider direction determines the signed amount exactly', () => {
  assert.equal(normalizedDeliveries[0].signedAmount, '-25.40');
  assert.equal(normalizedDeliveries[1].signedAmount, '130.00');
});

test('missing provider bill data is represented explicitly', () => {
  assert.equal(normalizedDeliveries[0].billId, 'synthetic-bill-001');
  assert.equal(normalizedDeliveries[1].billId, null);
});
