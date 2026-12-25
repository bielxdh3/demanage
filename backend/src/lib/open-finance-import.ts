import { createHash } from 'node:crypto';

import { chargeOccurrences } from '@/lib/billing/charges';
import { addDaysToKey, dayKeyInSaoPaulo, parseDayKey } from '@/lib/civil-date';

export {
  createPluggyClient,
  isOpenFinanceProviderEnabled,
  isOpenFinanceProviderOwner,
  pluggyClientFromEnv,
} from './pluggy-adapter';

export type ProviderTransaction = {
  provider: string;
  itemId?: string | null;
  accountId: string;
  transactionId: string;
  direction: 'credit' | 'debit';
  amountMagnitude: string;
  date?: string | null;
  currency?: string | null;
  status?: string | null;
  description?: string | null;
  billId?: string | null;
  /** Sets apart fingerprints written under a different reading of the source. */
  fingerprintVersion?: number;
};

export function normalizeProviderTransaction(transaction: ProviderTransaction) {
  const signedAmount =
    transaction.direction === 'debit'
      ? `-${transaction.amountMagnitude}`
      : transaction.amountMagnitude;
  const description =
    transaction.description
      ?.normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
      .toLocaleLowerCase('pt-BR') ?? null;
  const providerImportKey = `${transaction.provider}:${createHash('sha256')
    .update(
      JSON.stringify([
        transaction.provider,
        transaction.itemId ?? null,
        transaction.accountId,
        transaction.transactionId,
      ]),
    )
    .digest('hex')}`;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        transaction.date ?? null,
        transaction.currency ?? null,
        signedAmount,
        transaction.status ?? null,
        description,
        transaction.billId ?? null,
        ...(transaction.fingerprintVersion
          ? [transaction.fingerprintVersion]
          : []),
      ]),
    )
    .digest('hex');

  return {
    recordIdentity: JSON.stringify([
      transaction.provider,
      transaction.accountId,
      transaction.transactionId,
    ]),
    direction: transaction.direction,
    signedAmount,
    date: transaction.date ?? null,
    currency: transaction.currency ?? null,
    status: transaction.status ?? null,
    description: transaction.description ?? null,
    billId: transaction.billId ?? null,
    providerImportKey,
    fingerprint,
  };
}

function amountMagnitudeOf(value: unknown): string {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error('Pluggy transaction amount is invalid');
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Pluggy transaction amount is invalid');
  }
  const magnitude = String(Math.abs(Number(value)));
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(magnitude);
  if (!match) throw new Error('Pluggy transaction amount is invalid');
  return `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}`;
}

function dayKeyOfProviderDate(value: unknown): string {
  if (typeof value !== 'string')
    throw new Error('Pluggy transaction date is invalid');
  if (parseDayKey(value)) return value;
  // Pluggy sends ISO 8601 UTC. Exactly midnight means a date without a time,
  // so converting it to São Paulo would move it to the previous day.
  const dateOnly = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(?:Z|\+00:00)$/.exec(
    value,
  )?.[1];
  if (dateOnly && parseDayKey(dateOnly)) return dateOnly;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()))
    throw new Error('Pluggy transaction date is invalid');
  return dayKeyInSaoPaulo(date);
}

export function normalizePluggyTransaction(
  itemId: string,
  accountId: string,
  record: Record<string, unknown>,
) {
  const direction =
    record.type === 'DEBIT'
      ? 'debit'
      : record.type === 'CREDIT'
        ? 'credit'
        : null;
  if (
    !direction ||
    typeof record.id !== 'string' ||
    typeof record.currencyCode !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.description !== 'string'
  ) {
    throw new Error('Pluggy transaction is invalid');
  }
  const creditCardMetadata = record.creditCardMetadata;
  const billId =
    creditCardMetadata &&
    typeof creditCardMetadata === 'object' &&
    !Array.isArray(creditCardMetadata) &&
    typeof (creditCardMetadata as Record<string, unknown>).billId === 'string'
      ? ((creditCardMetadata as Record<string, unknown>).billId as string)
      : null;

  const source: ProviderTransaction = {
    provider: 'pluggy',
    itemId,
    accountId,
    transactionId: record.id,
    direction,
    amountMagnitude: amountMagnitudeOf(record.amount),
    date: dayKeyOfProviderDate(record.date),
    currency: record.currencyCode,
    status: record.status,
    description: record.description,
    billId,
  };
  // Date-only movements used to be stored on the previous day (São Paulo
  // midnight), and records imported then carry that day in their unversioned
  // fingerprint. New ones are versioned, so a later date correction from the
  // bank can never pass for the old reading.
  const previousDate = parseDayKey(record.date)
    ? (source.date as string)
    : dayKeyInSaoPaulo(new Date(record.date as string));
  return {
    ...normalizeProviderTransaction({ ...source, fingerprintVersion: 2 }),
    legacy: {
      date: previousDate,
      fingerprint: normalizeProviderTransaction({
        ...source,
        date: previousDate,
      }).fingerprint,
    },
  };
}

export type ExistingLedgerRecord = {
  id: string;
  kind: 'expense' | 'entry';
  name?: string;
  amountCents: number;
  date: string;
  frequency: 'unica' | 'mensal' | 'semanal';
  cardId: string | null;
  dueDay?: number | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  createdAt?: Date;
  providerImportKey?: string | null;
  providerFingerprint?: string | null;
  receiptRecorded?: boolean;
  receiptAmountsByMonth?: Array<{
    month: string;
    amountCents: number;
    receivedAt: Date;
  }>;
  payments?: Array<{ month: string; amountCents: number; paidAt: Date }>;
  splitParts?: Array<{ amountCents: number; cardId: string | null }>;
  splitVersions?: Array<{
    effectiveMonth: string;
    sequence: number;
    splitParts: Array<{ amountCents: number; cardId: string | null }>;
  }>;
  isInvoice?: boolean;
  hasPaymentSplits?: boolean;
  archivedAt?: string | null;
  voidedAt?: string | null;
};

export type ReconciliationStatus =
  | 'pending'
  | 'duplicate'
  | 'needs_card'
  | 'review'
  | 'review_invoice_payment'
  | 'review_possible_bill'
  | 'review_possible_duplicate'
  | 'review_match'
  | 'review_changed'
  | 'review_recurring'
  | 'review_pending_receipt'
  | 'ambiguous'
  | 'new';

type ReconciliationCandidate = Pick<ExistingLedgerRecord, 'id' | 'kind'> &
  Partial<Pick<ExistingLedgerRecord, 'name' | 'date'>> & {
    /** Already linked to a bank movement. */
    imported?: boolean;
  };

function candidatesOf(
  records: ExistingLedgerRecord[],
): ReconciliationCandidate[] {
  // Name and date let the user recognise the record before linking it.
  return records.map(({ id, kind, name, date }) => ({
    id,
    kind,
    ...(name === undefined ? {} : { name, date }),
  }));
}

function hasRealPaymentSplits(record: ExistingLedgerRecord) {
  return (
    record.hasPaymentSplits === true && (record.splitParts?.length ?? 0) > 1
  );
}

function recurringExpenseOccursOnDate(
  record: ExistingLedgerRecord,
  date: string,
) {
  if (record.frequency === 'unica' || !record.createdAt) return false;
  if (!parseDayKey(date)) return false;

  return (
    chargeOccurrences(
      {
        amount: record.amountCents / 100,
        cardId: record.cardId,
        isInvoice: record.isInvoice === true,
        frequency: record.frequency,
        dueDay: record.dueDay,
        startsAt: record.startsAt ?? null,
        endsAt: record.endsAt ?? null,
        occurredAt: null,
        createdAt: record.createdAt,
      },
      {
        periodStartKey: addDaysToKey(date, -1),
        closingKey: date,
        includePeriodStart: false,
      },
    ) > 0
  );
}

function splitPartsForMonth(record: ExistingLedgerRecord, month: string) {
  if (record.frequency === 'unica' || !record.splitVersions?.length) {
    return record.splitParts ?? [];
  }
  // Same choice as billing: the latest edit already in effect that month. A
  // start date in the future gives the first version a later month than edits.
  return (
    record.splitVersions
      .filter((version) => version.effectiveMonth <= month)
      .sort((left, right) => left.sequence - right.sequence)
      .at(-1)?.splitParts ?? []
  );
}

function splitPartMatchesAccount(
  record: ExistingLedgerRecord,
  month: string,
  amountCents: number,
  accountType: 'BANK' | 'CREDIT',
  cardId: string | null,
) {
  const splitParts = splitPartsForMonth(record, month);
  return (
    splitParts.length > 0 &&
    splitParts.some(
      (part) =>
        part.amountCents === amountCents &&
        (accountType === 'CREDIT'
          ? part.cardId === cardId
          : part.cardId === null),
    )
  );
}

function splitPartMatchesMovement(
  record: ExistingLedgerRecord,
  date: string,
  amountCents: number,
  accountType: 'BANK' | 'CREDIT',
  cardId: string | null,
) {
  const occurrenceMatches =
    record.frequency === 'unica'
      ? record.date.slice(0, 10) === date
      : recurringExpenseOccursOnDate(record, date);
  if (
    !occurrenceMatches ||
    (record.frequency === 'unica' && !hasRealPaymentSplits(record))
  ) {
    return false;
  }

  return splitPartMatchesAccount(
    record,
    date.slice(0, 7),
    amountCents,
    accountType,
    cardId,
  );
}

function paidPaymentMatchesMovement(
  record: ExistingLedgerRecord,
  date: string,
  amountCents: number,
  accountType: 'BANK' | 'CREDIT',
  cardId: string | null,
) {
  return (
    record.frequency !== 'unica' &&
    (record.payments ?? []).some((payment) => {
      const paymentSplitParts = splitPartsForMonth(record, payment.month);
      const accountMatches =
        paymentSplitParts.length > 1
          ? splitPartMatchesAccount(
              record,
              payment.month,
              amountCents,
              accountType,
              cardId,
            )
          : accountType === 'BANK';

      return (
        payment.amountCents === amountCents &&
        dayKeyInSaoPaulo(payment.paidAt) === date &&
        accountMatches
      );
    })
  );
}

function receiptMatchesMovement(
  record: ExistingLedgerRecord,
  date: string,
  amountCents: number,
) {
  return (
    record.receiptAmountsByMonth?.some(
      (receipt) =>
        receipt.amountCents === amountCents &&
        dayKeyInSaoPaulo(receipt.receivedAt) === date,
    ) ?? false
  );
}

export function reconcileProviderTransaction(
  transaction: Pick<
    ReturnType<typeof normalizeProviderTransaction>,
    | 'providerImportKey'
    | 'fingerprint'
    | 'status'
    | 'date'
    | 'currency'
    | 'direction'
    | 'signedAmount'
    | 'description'
  > & { legacy?: { date: string; fingerprint: string } },
  context: {
    accountType: 'BANK' | 'CREDIT';
    cardId: string | null;
    existing: ExistingLedgerRecord[];
    billAmountsCents?: number[];
    /** Every movement the provider returned in this same read. */
    providerKeys?: ReadonlySet<string>;
  },
): { status: ReconciliationStatus; candidates: ReconciliationCandidate[] } {
  const identityMatches = context.existing
    .filter(
      (record) => record.providerImportKey === transaction.providerImportKey,
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  if (identityMatches.length > 0) {
    const changed = identityMatches.some(
      (record) =>
        record.providerFingerprint &&
        record.providerFingerprint !== transaction.fingerprint &&
        record.providerFingerprint !== transaction.legacy?.fingerprint,
    );
    return {
      status: changed ? 'review_changed' : 'duplicate',
      candidates: candidatesOf(identityMatches),
    };
  }

  if (transaction.status?.toUpperCase() === 'PENDING') {
    return { status: 'pending', candidates: [] };
  }
  if (transaction.status?.toUpperCase() !== 'POSTED' || !transaction.date) {
    return { status: 'review', candidates: [] };
  }
  if (transaction.currency !== 'BRL') {
    return { status: 'review', candidates: [] };
  }
  if (context.accountType === 'CREDIT' && transaction.direction === 'credit') {
    return { status: 'review', candidates: [] };
  }
  if (context.accountType === 'CREDIT' && !context.cardId) {
    return { status: 'needs_card', candidates: [] };
  }

  const description =
    transaction.description?.normalize('NFKC').toLocaleLowerCase('pt-BR') ?? '';
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(transaction.signedAmount);
  if (!match) return { status: 'review', candidates: [] };
  const amountCents =
    Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { status: 'review', candidates: [] };
  }
  const date = transaction.date.slice(0, 10);
  if (context.accountType === 'BANK' && transaction.direction === 'debit') {
    const invoiceCandidates = context.existing
      .filter(
        (record) =>
          record.kind === 'expense' &&
          record.isInvoice === true &&
          !hasRealPaymentSplits(record) &&
          record.amountCents === amountCents &&
          record.date.slice(0, 10) === date &&
          !record.archivedAt &&
          !record.voidedAt,
      )
      .sort((left, right) => left.id.localeCompare(right.id));
    if (invoiceCandidates.length > 0) {
      return {
        status: 'review_invoice_payment',
        candidates: candidatesOf(invoiceCandidates),
      };
    }
  }
  // Only wording that names the payment blocks it. A lone word or a bill total
  // proves nothing, so the user decides (see the end of this function).
  const bankDebit =
    context.accountType === 'BANK' && transaction.direction === 'debit';
  const namesInvoice = /fatura/.test(description);
  const namesCard = /cart[aã]o/.test(description);
  if (bankDebit && namesInvoice && namesCard) {
    return { status: 'review_invoice_payment', candidates: [] };
  }
  const expectedKind = transaction.direction === 'debit' ? 'expense' : 'entry';
  const candidates = context.existing
    .filter(
      (record) =>
        record.kind === expectedKind &&
        record.frequency === 'unica' &&
        !record.isInvoice &&
        !hasRealPaymentSplits(record) &&
        record.amountCents === amountCents &&
        record.date.slice(0, 10) === date &&
        !record.archivedAt &&
        !record.voidedAt &&
        !record.providerImportKey &&
        (context.accountType === 'CREDIT'
          ? record.kind === 'expense' && record.cardId === context.cardId
          : record.cardId === null),
    )
    .sort((left, right) => left.id.localeCompare(right.id));

  // The provider can reissue item, account or transaction ids, which makes an
  // imported movement look new. It may also be a second equal purchase, so the
  // user decides and can still import it. An imported movement the bank still
  // returns is a different one, so an equal purchase next to it stays new.
  const sameAsImported = context.existing
    .filter(
      (record) =>
        record.providerImportKey &&
        record.providerImportKey !== transaction.providerImportKey &&
        !context.providerKeys?.has(record.providerImportKey) &&
        record.kind === expectedKind &&
        record.amountCents === amountCents &&
        (record.date.slice(0, 10) === date ||
          // The previous day only for a record the old reading itself wrote.
          (record.date.slice(0, 10) === transaction.legacy?.date &&
            record.providerFingerprint === transaction.legacy?.fingerprint)) &&
        // Same origin, read from the record: a card purchase carries a card
        // (any card, the account may have been remapped), a bank one does not.
        // Archived and voided records count, as they do for the same id.
        (context.accountType === 'CREDIT'
          ? record.cardId !== null ||
            (record.splitParts?.some((part) => part.cardId !== null) ?? false)
          : // With splits, the aggregated card is empty for two cards too.
            record.splitParts?.length
            ? record.splitParts.some((part) => part.cardId === null)
            : record.cardId === null),
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  // An imported duplicate and a manual record both match: nothing says which
  // one this movement is, so neither a link nor a new record is offered.
  if (candidates.length > 0 && sameAsImported.length > 0) {
    return {
      status: 'ambiguous',
      candidates: [
        ...candidatesOf(sameAsImported).map((found) => ({
          ...found,
          imported: true,
        })),
        ...candidatesOf(candidates),
      ],
    };
  }
  if (candidates.length > 1)
    return { status: 'ambiguous', candidates: candidatesOf(candidates) };
  if (
    candidates.length === 1 &&
    candidates[0].kind === 'entry' &&
    !candidates[0].receiptRecorded
  ) {
    return {
      status: 'review_pending_receipt',
      candidates: candidatesOf(candidates),
    };
  }
  if (candidates.length === 1)
    return { status: 'review_match', candidates: candidatesOf(candidates) };

  // A recurring record or one part of a split payment already counts this value
  // in the balance; importing it again would duplicate it.
  const alreadyCounted = context.existing.filter(
    (record) =>
      record.kind === expectedKind &&
      !record.archivedAt &&
      !record.voidedAt &&
      ((record.frequency !== 'unica' &&
        ((record.receiptAmountsByMonth?.find(
          ({ month }) => month === date.slice(0, 7),
        )?.amountCents ?? record.amountCents) === amountCents ||
          receiptMatchesMovement(record, date, amountCents))) ||
        splitPartMatchesMovement(
          record,
          date,
          amountCents,
          context.accountType,
          context.cardId,
        ) ||
        paidPaymentMatchesMovement(
          record,
          date,
          amountCents,
          context.accountType,
          context.cardId,
        )),
  );
  if (alreadyCounted.length > 0) {
    return {
      status: 'review_recurring',
      candidates: candidatesOf(alreadyCounted),
    };
  }
  if (sameAsImported.length > 0) {
    return {
      status: 'review_possible_duplicate',
      candidates: candidatesOf(sameAsImported),
    };
  }
  const possibleBill =
    bankDebit &&
    (namesInvoice ||
      namesCard ||
      context.billAmountsCents?.includes(amountCents));
  return {
    status: possibleBill ? 'review_possible_bill' : 'new',
    candidates: [],
  };
}
