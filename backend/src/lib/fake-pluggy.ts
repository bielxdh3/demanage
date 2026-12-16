import {
  type FakePluggyCredentials,
  parseFakePluggyCredentials,
} from '@/lib/open-finance-credentials';

export type FakePluggySnapshot = {
  provider: 'fake-pluggy-local';
  accounts: Array<{
    id: string;
    name: string;
    balance: string;
    currency: 'BRL';
  }>;
  transactions: Array<{
    id: string;
    accountId: string;
    description: string;
    amount: string;
    direction: 'credit' | 'debit';
    date: string;
    billId: string | null;
  }>;
  bills: Array<{
    id: string;
    cardName: string;
    periodStart: string;
    periodEnd: string;
    dueDate: string;
    totalAmount: string;
    status: 'open' | 'paid';
  }>;
};

const SNAPSHOT: FakePluggySnapshot = {
  provider: 'fake-pluggy-local',
  accounts: [
    {
      id: 'fake-account-001',
      name: 'Conta de demonstração',
      balance: '1234.56',
      currency: 'BRL',
    },
  ],
  transactions: [
    {
      id: 'fake-transaction-001',
      accountId: 'fake-account-001',
      description: 'Compra fictícia no débito',
      amount: '75.50',
      direction: 'debit',
      date: '2026-12-02',
      billId: null,
    },
    {
      id: 'fake-transaction-002',
      accountId: 'fake-account-001',
      description: 'Crédito fictício de demonstração',
      amount: '125.00',
      direction: 'credit',
      date: '2026-12-03',
      billId: null,
    },
    {
      id: 'fake-transaction-003',
      accountId: 'fake-account-001',
      description: 'Compra fictícia no cartão',
      amount: '189.90',
      direction: 'debit',
      date: '2026-12-04',
      billId: 'fake-bill-001',
    },
  ],
  bills: [
    {
      id: 'fake-bill-001',
      cardName: 'Cartão de demonstração',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      dueDate: '2027-01-10',
      totalAmount: '189.90',
      status: 'open',
    },
  ],
};

export function getFakePluggySnapshot(
  credentials: FakePluggyCredentials,
): FakePluggySnapshot {
  parseFakePluggyCredentials(credentials);
  return structuredClone(SNAPSHOT);
}
