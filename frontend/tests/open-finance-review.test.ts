import assert from 'node:assert/strict';
import test from 'node:test';

async function loadOpenFinanceReview() {
  try {
    return await import('../src/lib/open-finance-review.ts');
  } catch {
    assert.fail('Open Finance review behavior is not implemented');
  }
}

const transactions = [
  {
    id: 'fake-transaction-001',
    accountId: 'fake-account-001',
    description: 'Compra fictícia no débito',
    amount: '75.50',
    direction: 'debit' as const,
    date: '2026-12-02',
    billId: null,
  },
  {
    id: 'fake-transaction-003',
    accountId: 'fake-account-001',
    description: 'Compra fictícia no cartão',
    amount: '189.90',
    direction: 'debit' as const,
    date: '2026-12-04',
    billId: 'fake-bill-001',
  },
];

const records = [
  {
    id: 'fake-expense-cash',
    kind: 'expense' as const,
    name: 'Compra fictícia no débito',
    amount: 75.5,
    frequency: 'unica',
    occurredAt: '2026-12-02',
  },
  {
    id: 'fake-expense-card',
    kind: 'expense' as const,
    name: 'Compra fictícia no cartão',
    amount: 189.9,
    frequency: 'unica',
    occurredAt: '2026-12-04',
    cardId: 'fake-card-001',
    providerBillId: 'fake-bill-001',
  },
  {
    id: 'fake-expense-other-bill',
    kind: 'expense' as const,
    name: 'Compra fictícia no cartão',
    amount: 189.9,
    frequency: 'unica',
    occurredAt: '2026-12-04',
    cardId: 'fake-card-002',
    providerBillId: 'fake-bill-002',
  },
];

test('Open Finance review suggests matching synthetic records without confirming them', async () => {
  const { buildOpenFinanceReviewRows } = await loadOpenFinanceReview();
  const rows = buildOpenFinanceReviewRows(transactions, records);

  assert.equal(rows[0]?.status, 'pending');
  assert.equal(rows[0]?.suggestedRecordId, 'fake-expense-cash');
  assert.deepEqual(rows[0]?.matches.map((match) => match.id), ['fake-expense-cash']);
});

test('card purchases only match the synthetic expense linked to the same bill', async () => {
  const { buildOpenFinanceReviewRows } = await loadOpenFinanceReview();
  const rows = buildOpenFinanceReviewRows(transactions, records);

  assert.deepEqual(rows[1]?.matches.map((match) => match.id), ['fake-expense-card']);
  assert.equal(rows[1]?.suggestedRecordId, 'fake-expense-card');
});

test('review drafts require a listed match and remain separate from ignored rows', async () => {
  const {
    buildOpenFinanceReviewRows,
    getOpenFinanceReviewCounts,
    resolveOpenFinanceReviewRow,
    selectOpenFinanceReviewRecord,
  } = await loadOpenFinanceReview();
  const rows = buildOpenFinanceReviewRows(transactions, records);
  const selected = selectOpenFinanceReviewRecord(rows, 'fake-transaction-001', 'fake-expense-cash');
  const drafted = resolveOpenFinanceReviewRow(selected, 'fake-transaction-001', 'draft');
  const invalidDraft = resolveOpenFinanceReviewRow(rows, 'fake-transaction-001', 'draft');
  const ignored = resolveOpenFinanceReviewRow(drafted, 'fake-transaction-003', 'ignored');

  assert.equal(drafted[0]?.status, 'draft');
  assert.equal(drafted[0]?.selectedRecordId, 'fake-expense-cash');
  assert.equal(invalidDraft, rows);
  assert.equal(ignored[1]?.status, 'ignored');
  assert.deepEqual(getOpenFinanceReviewCounts(ignored), {
    pending: 0,
    draft: 1,
    ignored: 1,
    unmatched: 0,
  });
});
