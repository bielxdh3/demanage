import type { OpenFinanceReviewRecord } from './open-finance-review';

export const OPEN_FINANCE_DEMO_RECORDS: OpenFinanceReviewRecord[] = [
  {
    id: 'fake-expense-cash',
    kind: 'expense',
    name: 'Compra fictícia no débito',
    amount: 75.5,
    frequency: 'unica',
    occurredAt: '2026-12-02',
  },
  {
    id: 'fake-entry-credit',
    kind: 'entry',
    name: 'Crédito fictício de demonstração',
    amount: 125,
    frequency: 'unica',
    date: '2026-12-03',
  },
  {
    id: 'fake-expense-card',
    kind: 'expense',
    name: 'Compra fictícia no cartão',
    amount: 189.9,
    frequency: 'unica',
    occurredAt: '2026-12-04',
    cardId: 'fake-card-001',
    providerBillId: 'fake-bill-001',
  },
];
