export type ProviderTransaction = {
  provider: string;
  accountId: string;
  transactionId: string;
  direction: 'credit' | 'debit';
  amountMagnitude: string;
  billId?: string | null;
};

export function normalizeProviderTransaction(transaction: ProviderTransaction) {
  const signedAmount =
    transaction.direction === 'debit'
      ? `-${transaction.amountMagnitude}`
      : transaction.amountMagnitude;

  return {
    recordIdentity: JSON.stringify([
      transaction.provider,
      transaction.accountId,
      transaction.transactionId,
    ]),
    signedAmount,
    billId: transaction.billId ?? null,
  };
}
