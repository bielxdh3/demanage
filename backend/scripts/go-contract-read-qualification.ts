import assert from 'node:assert/strict';

export const readQualificationSnapshot = '2026-10-25T12:00:00.000Z';

export type ReadQualificationPage = {
  path: string;
  assertBody: (body: unknown) => void;
};

export type ReadQualificationRoute = ReadQualificationPage & {
  contractTime?: boolean;
  nextPage?: (body: unknown) => ReadQualificationPage;
};

function assertIDs(body: unknown, expectedIDs: string[]) {
  assert.ok(Array.isArray(body));
  assert.deepEqual(
    body.map((row: { id: string }) => row.id),
    expectedIDs,
  );
}

export function readQualificationEnabled(args: string[] = process.argv) {
  return args.includes('--qualify-reads');
}

export function createReadQualificationRoutes(bankID: string): ReadQualificationRoute[] {
  const expenseID = 'parity-read-qualification-expense';
  const entryID = 'parity-read-qualification-entry';

  return [
    {
      path: '/cards',
      assertBody: (body) => assertIDs(body, ['parity-read-qualification-card']),
      contractTime: true,
    },
    {
      path: '/piggy-banks',
      assertBody: (body) => assertIDs(body, [bankID]),
      contractTime: true,
    },
    {
      path: `/financial-history?snapshot=${encodeURIComponent(readQualificationSnapshot)}&limit=2`,
      assertBody: (body) => {
        assert.ok(body && typeof body === 'object');
        const page = body as {
          snapshot: string;
          expenses: Array<{ id: string }>;
          incomes: Array<{ id: string }>;
          nextExpenseCursor: string | null;
          nextIncomeCursor: string | null;
        };
        assert.equal(page.snapshot, readQualificationSnapshot);
        assertIDs(page.expenses, [`${expenseID}-z`, `${expenseID}-m`]);
        assertIDs(page.incomes, [`${entryID}-z`, `${entryID}-m`]);
        assert.ok(page.nextExpenseCursor);
        assert.ok(page.nextIncomeCursor);
      },
      nextPage: (body) => {
        assert.ok(body && typeof body === 'object');
        const page = body as {
          snapshot: string;
          nextExpenseCursor: string | null;
          nextIncomeCursor: string | null;
        };
        assert.ok(page.nextExpenseCursor === null || page.nextExpenseCursor);
        assert.ok(page.nextIncomeCursor === null || page.nextIncomeCursor);
        assert.ok(page.nextExpenseCursor || page.nextIncomeCursor);
        return {
          path: `/financial-history?snapshot=${encodeURIComponent(page.snapshot)}&limit=2&expenseCursor=${encodeURIComponent(page.nextExpenseCursor ?? 'end')}&incomeCursor=${encodeURIComponent(page.nextIncomeCursor ?? 'end')}`,
          assertBody: (body) => {
            assert.ok(body && typeof body === 'object');
            const nextPage = body as {
              snapshot: string;
              expenses: Array<{ id: string }>;
              incomes: Array<{ id: string }>;
              nextExpenseCursor: string | null;
              nextIncomeCursor: string | null;
            };
            assert.equal(nextPage.snapshot, readQualificationSnapshot);
            assertIDs(
              nextPage.expenses,
              page.nextExpenseCursor === null ? [] : [`${expenseID}-a`],
            );
            assertIDs(nextPage.incomes, page.nextIncomeCursor === null ? [] : [`${entryID}-a`]);
            assert.equal(nextPage.nextExpenseCursor, null);
            assert.equal(nextPage.nextIncomeCursor, null);
          },
        };
      },
    },
    {
      path: '/piggy-banks/cash-movements',
      assertBody: (body) =>
        assert.deepEqual(body, [{ type: 'deposit', amount: 3.21, date: '2026-10-20' }]),
    },
    {
      path: `/piggy-banks/${bankID}/transactions`,
      assertBody: (body) =>
        assertIDs(body, ['parity-read-qualification-transaction']),
    },
    {
      path: '/assets/BTC/transactions',
      assertBody: (body) =>
        assertIDs(body, ['parity-read-qualification-asset-btc']),
    },
    {
      path: '/patrimony/settings',
      assertBody: (body) =>
        assert.deepEqual(body, {
          baseDate: '2026-02-03',
          openingCashBrl: '1234.56',
        }),
    },
  ];
}
