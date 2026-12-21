import {
  type ExistingStatementRecord,
  findStatementMatches,
  type StatementMatch,
  type StatementTransaction,
} from './statement-file-import.ts';

export type OpenFinanceMovement = {
  id: string;
  accountId: string;
  description: string;
  amount: string;
  direction: 'credit' | 'debit';
  date: string;
  billId: string | null;
};

export type OpenFinanceReviewRecord = ExistingStatementRecord & {
  providerBillId?: string;
};

export type OpenFinanceReviewStatus = 'pending' | 'draft' | 'ignored' | 'unmatched';

export type OpenFinanceReviewRow = {
  transaction: OpenFinanceMovement;
  matches: StatementMatch[];
  suggestedRecordId: string | null;
  selectedRecordId: string | null;
  status: OpenFinanceReviewStatus;
};

function toStatementTransaction(
  transaction: OpenFinanceMovement,
  rowNumber: number,
): StatementTransaction | null {
  const amount = transaction.amount.trim().replace(/^-/, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return null;

  return {
    date: transaction.date,
    description: transaction.description,
    direction: transaction.direction,
    signedAmount: transaction.direction === 'debit' ? `-${amount}` : amount,
    transactionId: transaction.id,
    recordIdentity: JSON.stringify(['open-finance-demo', transaction.accountId, transaction.id]),
    billId: null,
    rowNumber,
  };
}

export function buildOpenFinanceReviewRows(
  transactions: OpenFinanceMovement[],
  records: OpenFinanceReviewRecord[],
): OpenFinanceReviewRow[] {
  return transactions.map((transaction, index) => {
    const statementTransaction = toStatementTransaction(transaction, index + 1);
    const candidateRecords = transaction.billId
      ? records.filter((record) => record.providerBillId === transaction.billId)
      : records.filter((record) => !record.providerBillId);
    const matches = statementTransaction
      ? candidateRecords.flatMap((record) =>
        findStatementMatches(statementTransaction, [record], {
          kind: transaction.billId ? 'card' : 'bank',
          ...(transaction.billId ? { cardId: record.cardId ?? undefined } : {}),
          importedRecordId: record.id,
        }),
      )
      : [];
    const exactMatches = matches.filter((match) => match.confidence === 'exact');

    return {
      transaction,
      matches,
      suggestedRecordId: exactMatches.length === 1 ? exactMatches[0]?.id ?? null : null,
      selectedRecordId: null,
      status: 'pending',
    };
  });
}

export function selectOpenFinanceReviewRecord(
  rows: OpenFinanceReviewRow[],
  transactionId: string,
  recordId: string | null,
): OpenFinanceReviewRow[] {
  const row = rows.find((candidate) => candidate.transaction.id === transactionId);
  if (!row || (recordId && !row.matches.some((match) => match.id === recordId))) return rows;

  return rows.map((candidate) =>
    candidate.transaction.id === transactionId
      ? { ...candidate, selectedRecordId: recordId, status: 'pending' }
      : candidate,
  );
}

export function resolveOpenFinanceReviewRow(
  rows: OpenFinanceReviewRow[],
  transactionId: string,
  status: Exclude<OpenFinanceReviewStatus, 'pending'> | 'pending',
): OpenFinanceReviewRow[] {
  const row = rows.find((candidate) => candidate.transaction.id === transactionId);
  if (!row) return rows;
  if (status === 'draft' && !row.matches.some((match) => match.id === row.selectedRecordId)) {
    return rows;
  }

  return rows.map((candidate) =>
    candidate.transaction.id === transactionId
      ? {
          ...candidate,
          status,
          selectedRecordId: status === 'draft' ? candidate.selectedRecordId : null,
        }
      : candidate,
  );
}

export function getOpenFinanceReviewCounts(rows: OpenFinanceReviewRow[]) {
  return {
    pending: rows.filter((row) => row.status === 'pending').length,
    draft: rows.filter((row) => row.status === 'draft').length,
    ignored: rows.filter((row) => row.status === 'ignored').length,
    unmatched: rows.filter((row) => row.status === 'unmatched').length,
  };
}
