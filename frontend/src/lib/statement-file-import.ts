export type StatementParseOptions = {
  format: 'ofx' | 'csv';
  kind: 'bank' | 'card';
  accountId: string;
  cardPurchaseSign?: 'positive' | 'negative';
};

export type StatementTransaction = {
  date: string;
  description: string;
  direction: 'credit' | 'debit';
  signedAmount: string;
  transactionId: string;
  recordIdentity: string;
  billId: null;
  rowNumber: number;
};

export type StatementParseError = {
  rowNumber: number;
  message: string;
};

export type StatementParseResult = {
  transactions: StatementTransaction[];
  errors: StatementParseError[];
};

export type ExistingStatementRecord = {
  id: string;
  kind: 'expense' | 'entry';
  name: string;
  notes?: string | null;
  amount: number;
  cashAmount?: number;
  frequency?: string;
  type?: string;
  salaryVersions?: Array<{ month: string; amount: number }>;
  cardId?: string | null;
  hasCashComponent?: boolean;
  date?: string | null;
  occurredAt?: string | null;
  billingPeriodEnd?: string | null;
  payments?: Array<{
    month?: string;
    amount: number;
    paidAt: string;
    statementImportKey?: string | null;
  }>;
  receipts?: Array<{
    month?: string;
    amount: number;
    receivedAt: string;
    statementImportKey?: string | null;
  }>;
  updatedAt?: string;
};

export type StatementMatch = {
  id: string;
  decisionKey?: string;
  occurrenceMonth: string;
  kind: ExistingStatementRecord['kind'];
  name: string;
  confidence: 'exact' | 'possible';
  reason: string;
  needsReceiptConfirmation: boolean;
  needsPaymentConfirmation: boolean;
  needsPaymentAssociation?: boolean;
  needsCardStatementAssociation?: boolean;
  expectedUpdatedAt?: string;
  receiptOptions?: {
    receivedOn?: string;
    expectedUpdatedAt?: string;
    expectedAmountCents?: number;
  };
};

export type StatementRowDecision = 'import' | 'ignore' | `match:${string}`;

export function statementMatchDecision(
  match: Pick<StatementMatch, 'id' | 'decisionKey'>,
): StatementRowDecision {
  return `match:${match.decisionKey ?? match.id}` as `match:${string}`;
}

export function defaultStatementDecision(row: {
  matches: StatementMatch[];
  duplicatedInFile: boolean;
  importedBefore: boolean;
  matchCollision?: boolean;
}): StatementRowDecision {
  if (row.duplicatedInFile) return 'ignore';
  if (row.matchCollision) return 'ignore';
  const paymentUpdates = row.matches.filter((match) =>
    match.needsPaymentConfirmation || match.needsPaymentAssociation,
  );
  if (paymentUpdates.length > 0 && (
    row.matches.length > 1 ||
    paymentUpdates.length > 1 ||
    paymentUpdates.some((match) => match.needsPaymentAssociation && match.confidence !== 'exact')
  )) {
    return 'ignore';
  }
  const cardStatementAssociations = row.matches.filter((match) => match.needsCardStatementAssociation);
  if (cardStatementAssociations.length > 0 && (
    row.matches.length > 1 ||
    cardStatementAssociations.some((match) => match.confidence !== 'exact')
  )) {
    return 'ignore';
  }
  const pendingUpdate = row.matches.find((match) =>
    match.confidence === 'exact' && (row.importedBefore
      ? match.needsReceiptConfirmation
      : match.needsReceiptConfirmation || match.needsPaymentConfirmation),
  );
  if (pendingUpdate) return statementMatchDecision(pendingUpdate);
  if (row.importedBefore) return 'ignore';
  const exact = row.matches.find((match) => match.confidence === 'exact');
  return exact ? statementMatchDecision(exact) : 'import';
}

export function findStatementImportRecord(
  records: ExistingStatementRecord[],
  marker: string,
  month: string,
) {
  const marked = records.filter((record) =>
    record.notes?.includes(marker) ||
    record.payments?.some((payment) => payment.statementImportKey === marker) ||
    record.receipts?.some((receipt) => receipt.statementImportKey === marker),
  );
  return marked.find((record) =>
    record.kind === 'entry' && record.receipts?.some((receipt) => receipt.month === month),
  ) ?? marked[0];
}

export function getStatementRowsToApply<T extends {
  decision: StatementRowDecision;
  matches: StatementMatch[];
  importedBefore: boolean;
  outcome?: { state: string };
}>(rows: readonly T[], visibleRowCount: number) {
  return rows.slice(0, Math.max(0, visibleRowCount)).filter((row) => {
    if (row.decision === 'ignore' || row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled') {
      return false;
    }
    if (row.decision === 'import') return !row.importedBefore;
    const match = row.matches.find((candidate) => statementMatchDecision(candidate) === row.decision);
    return Boolean(match && (!row.importedBefore || match.needsReceiptConfirmation));
  });
}

export function statementMatchOccurrenceKey(match: Pick<StatementMatch, 'id' | 'occurrenceMonth'>) {
  return JSON.stringify([match.id, match.occurrenceMonth]);
}

export function reserveStatementMatches<T extends { matches: StatementMatch[] }>(
  rows: readonly T[],
  selectMatchKey: (row: T, matches: StatementMatch[], matchCollision: boolean) => string | undefined,
  getPreReservedMatchKey: (row: T) => string | undefined = () => undefined,
) {
  const preReservedMatchKeys = rows.map(getPreReservedMatchKey);
  const reservedOccurrenceKeys = new Set(
    preReservedMatchKeys.filter((key): key is string => key !== undefined),
  );
  return rows.map((row, index) => {
    const preReservedMatchKey = preReservedMatchKeys[index];
    const matches = row.matches.filter((match) =>
      !reservedOccurrenceKeys.has(statementMatchOccurrenceKey(match)) ||
      statementMatchOccurrenceKey(match) === preReservedMatchKey,
    );
    const matchCollision = row.matches.some((match) =>
      reservedOccurrenceKeys.has(statementMatchOccurrenceKey(match)) &&
      statementMatchOccurrenceKey(match) !== preReservedMatchKey,
    );
    const selectedMatchKey = selectMatchKey(row, matches, matchCollision);
    if (selectedMatchKey) reservedOccurrenceKeys.add(selectedMatchKey);
    return { ...row, matches, matchCollision };
  });
}

const MAX_FILE_CHARACTERS = 5 * 1024 * 1024;
const MAX_TRANSACTIONS = 2_000;
const MAX_DESCRIPTION_LENGTH = 160;
const MAX_AMOUNT_CENTS = 999_999_999_999n;
const NON_UNIQUE_CSV_ID_HEADERS = new Set([
  'code', 'codigo', 'doc', 'document', 'documento', 'number', 'numero', 'reference', 'referencia',
]);

export function findStatementMatches(
  transaction: StatementTransaction,
  records: ExistingStatementRecord[],
  options: { kind: 'bank' | 'card'; cardId?: string; importedRecordId?: string },
): StatementMatch[] {
  const targetKind = transaction.direction === 'debit' ? 'expense' : 'entry';
  if (options.kind === 'card' && targetKind === 'entry') return [];
  const candidateRecords = options.importedRecordId
    ? records.filter((record) => record.id === options.importedRecordId)
    : records;
  const transactionCents = Math.round(Number(absoluteAmount(transaction.signedAmount)) * 100);
  const transactionDay = Date.parse(`${transaction.date}T00:00:00Z`);
  const targetName = normalizeHeader(transaction.description);

  function amountCents(value: number) {
    return Math.round(Math.abs(value) * 100);
  }

  function dayDistance(value: string) {
    const day = value.slice(0, 10);
    const timestamp = Date.parse(`${day}T00:00:00Z`);
    if (!Number.isFinite(timestamp)) return null;
    return Math.round(Math.abs(transactionDay - timestamp) / 86_400_000);
  }

  const transactionMonth = transaction.date.slice(0, 7);

  function namesOverlap(value: string) {
    const recordName = normalizeHeader(value);
    if (!targetName || !recordName) return false;
    if (targetName === recordName) return true;
    if (targetName.length >= 5 && recordName.includes(targetName)) return true;
    if (recordName.length >= 5 && targetName.includes(recordName)) return true;
    return false;
  }

  const matches = candidateRecords.flatMap((record) => {
    const paymentForTransactionMonth = record.payments?.find((payment) => payment.month === transactionMonth);
    const nearbyPayments = options.kind === 'bank' && record.kind === 'expense'
      ? (record.payments ?? [])
        .map((payment) => ({ payment, distance: dayDistance(payment.paidAt) }))
        .filter(({ payment, distance }) =>
          amountCents(payment.amount) === transactionCents && distance !== null && distance <= 3,
        )
      : [];
    const matchedPayments = nearbyPayments
      .filter(({ payment }) => payment.month !== undefined)
      .map(({ payment }) => payment);
    const matchedMonthlyPayments = record.frequency === 'mensal' ? matchedPayments : [];
    const isMonthlyCashExpense =
      options.kind === 'bank' &&
      record.kind === 'expense' &&
      record.frequency === 'mensal' &&
      (
        record.hasCashComponent === true ||
        paymentForTransactionMonth !== undefined ||
        matchedMonthlyPayments.length > 0
      );
    if (
      options.kind === 'bank' &&
      record.kind === 'expense' &&
      record.hasCashComponent === false &&
      !isMonthlyCashExpense
    ) {
      return [];
    }
    const cashAmount = record.kind === 'expense' && options.kind === 'bank' && record.hasCashComponent === true
      ? record.cashAmount ?? record.amount
      : record.amount;
    const isMonthlySalary = record.kind === 'entry' && record.type === 'salario' && record.frequency === 'mensal';
    const salaryVersionAmount = isMonthlySalary
      ? record.salaryVersions
        ?.filter((version) => version.month <= transactionMonth)
        .sort((left, right) => right.month.localeCompare(left.month))[0]?.amount
      : undefined;
    const matchingAmounts = record.kind === 'expense' && options.kind === 'bank'
      ? [paymentForTransactionMonth?.amount ?? cashAmount]
      : isMonthlySalary
        ? salaryVersionAmount === undefined ? [] : [salaryVersionAmount]
        : [record.amount];
    const currentAmountMatches = matchingAmounts.some((amount) => amountCents(amount) === transactionCents);
    if (record.kind !== targetKind || (!currentAmountMatches && matchedPayments.length === 0)) {
      return [];
    }
    if (options.kind === 'card' && record.cardId !== options.cardId) return [];

    const allowedReceiptOptions = record.kind === 'entry' && record.frequency === 'unica'
      ? {
          receivedOn: transaction.date,
          expectedUpdatedAt: record.updatedAt,
          expectedAmountCents: transactionCents,
        }
      : isMonthlySalary
        ? { expectedAmountCents: transactionCents }
        : undefined;
    const needsReceiptConfirmation = allowedReceiptOptions !== undefined &&
      !(record.receipts ?? []).some((receipt) => receipt.month === transactionMonth);
    const receiptOptions = allowedReceiptOptions;
    const events = [
      ...(record.date ? [{ date: record.date, amount: cashAmount }] : []),
      ...(record.occurredAt ? [{ date: record.occurredAt, amount: cashAmount }] : []),
      ...(record.billingPeriodEnd ? [{ date: record.billingPeriodEnd, amount: cashAmount }] : []),
      ...(record.payments ?? []).map((payment) => ({ date: payment.paidAt, amount: payment.amount })),
      ...(record.receipts ?? []).map((receipt) => ({ date: receipt.receivedAt, amount: receipt.amount })),
    ];
    const nearestEventDays = events
      .filter((event) => amountCents(event.amount) === transactionCents)
      .map((event) => dayDistance(event.date))
      .filter((distance): distance is number => distance !== null && distance <= 3)
      .sort((left, right) => left - right)[0];

    const exact = nearestEventDays === 0 && namesOverlap(record.name);
    const reason = nearestEventDays !== undefined
      ? nearestEventDays === 0
        ? 'Mesmo dia e valor'
        : `Mesmo valor, a ${nearestEventDays} ${nearestEventDays === 1 ? 'dia' : 'dias'}`
      : 'Mesmo nome e valor de um lançamento recorrente';
    if (
      nearestEventDays === undefined &&
      !(record.frequency && record.frequency !== 'unica' && namesOverlap(record.name))
    ) {
      return [];
    }

    const baseMatch = {
      id: record.id,
      kind: record.kind,
      name: record.name,
      confidence: exact ? 'exact' as const : 'possible' as const,
      reason,
      needsReceiptConfirmation,
      expectedUpdatedAt: receiptOptions?.expectedUpdatedAt,
      ...(receiptOptions ? { receiptOptions } : {}),
      ...(options.kind === 'card' ? { needsCardStatementAssociation: true } : {}),
    };
    const occurrenceMatches = matchedPayments.map((payment) => {
      const paymentDistance = dayDistance(payment.paidAt) ?? nearestEventDays ?? 0;
      const exactPayment = paymentDistance === 0 && namesOverlap(record.name);
      return {
        ...baseMatch,
        occurrenceMonth: payment.month ?? transactionMonth,
        confidence: exactPayment ? 'exact' as const : 'possible' as const,
        reason: paymentDistance === 0
          ? 'Mesmo dia e valor'
          : `Mesmo valor, a ${paymentDistance} ${paymentDistance === 1 ? 'dia' : 'dias'}`,
        needsPaymentConfirmation: false,
        needsPaymentAssociation: true,
      };
    });
    const currentPaymentIsMatched = matchedPayments.some((payment) => payment.month === transactionMonth);
    const shouldOfferCurrentPayment = currentAmountMatches && (
      (isMonthlyCashExpense && paymentForTransactionMonth === undefined) ||
      (
        options.kind === 'bank' &&
        record.kind === 'expense' &&
        paymentForTransactionMonth !== undefined &&
        (isMonthlyCashExpense || record.frequency === 'unica')
      )
    );
    if (shouldOfferCurrentPayment && !currentPaymentIsMatched) {
      occurrenceMatches.push({
        ...baseMatch,
        occurrenceMonth: transactionMonth,
        needsPaymentConfirmation: isMonthlyCashExpense && paymentForTransactionMonth === undefined,
        needsPaymentAssociation: paymentForTransactionMonth !== undefined,
      });
    }
    if (occurrenceMatches.length > 0) return occurrenceMatches;

    return [{
      ...baseMatch,
      occurrenceMonth: transactionMonth,
      needsPaymentConfirmation: false,
      needsPaymentAssociation: false,
    }];
  })
    .sort((left, right) => Number(right.confidence === 'exact') - Number(left.confidence === 'exact'))
    .slice(0, 3);
  const matchCounts = new Map<string, number>();
  for (const match of matches) matchCounts.set(match.id, (matchCounts.get(match.id) ?? 0) + 1);
  return matches.map((match) => matchCounts.get(match.id)! > 1
    ? { ...match, decisionKey: JSON.stringify([match.id, match.occurrenceMonth]) }
    : match);
}

type RawTransaction = {
  date: string;
  description: string;
  amount: string;
  transactionId?: string;
  transactionIdUnique?: boolean;
  direction?: 'credit' | 'debit';
  rowNumber: number;
};

function normalizeHeader(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseDate(value: string) {
  const trimmed = value.trim();
  let year: number;
  let month: number;
  let day: number;

  const iso = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])/i);
  const ofxCompact = trimmed.match(
    /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:\.(\d{3}))?)?)?)?(?:\s*\[([+-]?\d{1,2}(?:\.\d{1,2})?)(?::([A-Z][A-Z0-9_-]{0,15}))?\])?$/i,
  );
  const compactPrefix = trimmed.match(/^(\d{4})(\d{2})(\d{2})(?:$|T|\s|\[)/i);
  const brazilian = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:$|\s)/);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (ofxCompact) {
    year = Number(ofxCompact[1]);
    month = Number(ofxCompact[2]);
    day = Number(ofxCompact[3]);
    if (
      Number(ofxCompact[4] ?? 0) > 23 ||
      Number(ofxCompact[5] ?? 0) > 59 ||
      Number(ofxCompact[6] ?? 0) > 60 ||
      Math.abs(Number(ofxCompact[8] ?? 0)) > 12
    ) {
      return null;
    }
  } else if (compactPrefix) {
    year = Number(compactPrefix[1]);
    month = Number(compactPrefix[2]);
    day = Number(compactPrefix[3]);
  } else if (brazilian) {
    day = Number(brazilian[1]);
    month = Number(brazilian[2]);
    year = Number(brazilian[3]);
  } else {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseMoney(value: string, allowZero = false) {
  let normalized = value
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\b(?:BRL|R\$)\b/gi, '')
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '');
  let negative = false;

  if (normalized.startsWith('(') && normalized.endsWith(')')) {
    negative = true;
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith('-')) {
    negative = !negative;
    normalized = normalized.slice(1);
  } else if (normalized.startsWith('+')) {
    normalized = normalized.slice(1);
  }

  const comma = normalized.lastIndexOf(',');
  const dot = normalized.lastIndexOf('.');
  let decimalSeparator: ',' | '.' | null = null;
  if (comma >= 0 && dot >= 0) {
    decimalSeparator = comma > dot ? ',' : '.';
  } else if (comma >= 0 || dot >= 0) {
    const separator = comma >= 0 ? ',' : '.';
    const trailingDigits = normalized.length - (comma >= 0 ? comma : dot) - 1;
    decimalSeparator = trailingDigits === 1 || trailingDigits === 2
      ? separator
      : null;
  }

  const wholeAndFraction = decimalSeparator
    ? normalized.split(decimalSeparator)
    : [normalized];
  if (wholeAndFraction.length > 2) return null;

  const wholeText = wholeAndFraction[0] ?? '';
  const fraction = wholeAndFraction[1] ?? '';
  const groupingSeparator = decimalSeparator
    ? decimalSeparator === ',' ? '.' : ','
    : comma >= 0 ? ',' : dot >= 0 ? '.' : null;
  const groups = groupingSeparator ? wholeText.split(groupingSeparator) : [wholeText];
  const validGroupedWhole = Boolean(
    groupingSeparator &&
      groups.length > 1 &&
      /^\d{1,3}$/.test(groups[0] ?? '') &&
      groups.slice(1).every((group) => /^\d{3}$/.test(group)),
  );
  if (!/^\d+$/.test(wholeText) && !validGroupedWhole) return null;
  const whole = groups.join('');
  if (!/^\d+$/.test(whole) || (fraction && !/^\d{1,2}$/.test(fraction))) return null;

  const cents = fraction.padEnd(2, '0');
  const canonicalWhole = whole.replace(/^0+(?=\d)/, '');
  const canonical = `${canonicalWhole}.${cents || '00'}`;
  if (canonical === '0.00') return allowZero ? canonical : null;
  if (BigInt(canonicalWhole) * 100n + BigInt(cents || '00') > MAX_AMOUNT_CENTS) return null;
  return `${negative ? '-' : ''}${canonical}`;
}

function parseOfxMoney(value: string) {
  const match = value.trim().match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!match) return { amount: null, precisionInvalid: false };

  const sign = match[1] ?? '';
  const whole = match[2] ?? '';
  const fraction = match[3] ?? '';
  if (/[1-9]/.test(fraction.slice(2))) return { amount: null, precisionInvalid: true };

  return {
    amount: parseMoney(`${sign}${whole}.${fraction.slice(0, 2).padEnd(2, '0')}`),
    precisionInvalid: false,
  };
}

function absoluteAmount(value: string) {
  return value.startsWith('-') ? value.slice(1) : value;
}

function isDebit(
  amount: string,
  options: StatementParseOptions,
  sourceDirection?: 'credit' | 'debit',
) {
  if (sourceDirection) return sourceDirection === 'debit';
  const isNegative = amount.startsWith('-');
  if (options.kind === 'bank') return isNegative;
  return options.cardPurchaseSign === 'positive' ? !isNegative : isNegative;
}

function identityFor(
  raw: RawTransaction,
  options: StatementParseOptions,
  amount: string,
  occurrences: Map<string, number>,
) {
  const descriptionKey = normalizeHeader(raw.description);
  const reference = raw.transactionId?.trim();
  const genericReference = reference && raw.transactionIdUnique === false ? reference : undefined;
  const signature = JSON.stringify(genericReference
    ? [raw.date, amount, descriptionKey, genericReference]
    : [raw.date, amount, descriptionKey]);
  const ordinal = occurrences.get(signature) ?? 0;
  occurrences.set(signature, ordinal + 1);
  const fallbackId = `row:${signature}:${ordinal}`;
  const transactionId = reference || fallbackId;
  const provider = `file:${options.kind}:${options.format}`;
  const accountId = options.accountId.trim();

  return {
    transactionId,
    recordIdentity: JSON.stringify([
      provider,
      accountId,
      genericReference ? fallbackId : transactionId,
    ]),
  };
}

function normalizeRows(
  rows: RawTransaction[],
  options: StatementParseOptions,
  initialErrors: StatementParseError[] = [],
): StatementParseResult {
  const transactions: StatementTransaction[] = [];
  const errors = [...initialErrors];
  const occurrences = new Map<string, number>();

  for (const row of rows) {
    const date = parseDate(row.date);
    if (!date) {
      errors.push({ rowNumber: row.rowNumber, message: 'Data inválida.' });
      continue;
    }

    const parsedAmount = options.format === 'ofx'
      ? parseOfxMoney(row.amount)
      : { amount: parseMoney(row.amount), precisionInvalid: false };
    const amount = parsedAmount.amount;
    if (!amount) {
      errors.push({
        rowNumber: row.rowNumber,
        message: parsedAmount.precisionInvalid
          ? 'Precisão inválida: o valor não cabe exatamente em centavos.'
          : 'Valor inválido ou igual a zero.',
      });
      continue;
    }

    const description = row.description.trim().slice(0, MAX_DESCRIPTION_LENGTH);
    if (!description) {
      errors.push({ rowNumber: row.rowNumber, message: 'Descrição obrigatória.' });
      continue;
    }

    const debit = isDebit(amount, options, row.direction);
    const signedAmount = `${debit ? '-' : ''}${absoluteAmount(amount)}`;
    const { transactionId, recordIdentity } = identityFor(
      { ...row, date, description },
      options,
      signedAmount,
      occurrences,
    );

    transactions.push({
      date,
      description,
      direction: debit ? 'debit' : 'credit',
      signedAmount,
      transactionId,
      recordIdentity,
      billId: null,
      rowNumber: row.rowNumber,
    });
  }

  if (transactions.length > MAX_TRANSACTIONS) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: `O arquivo excede o limite de ${MAX_TRANSACTIONS} movimentações.` }],
    };
  }

  return { transactions, errors };
}

function decodeOfxText(value: string) {
  return value
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .trim();
}

function ofxFields(block: string, name: string) {
  return Array.from(block.matchAll(new RegExp(
    '<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)(?=<\\/?[A-Z][A-Z0-9_]*(?:\\s[^>]*)?>|$)',
    'gi',
  )), (match) => decodeOfxText(match[1] ?? '').replace(/\s+/g, ' '));
}

function ofxField(block: string, name: string) {
  return ofxFields(block, name)[0] ?? '';
}

function ofxCurrencyOverrides(block: string) {
  return Array.from(block.matchAll(
    /<CURRENCY(?:\s[^>]*)?>([\s\S]*?)(?=<\/CURRENCY\s*>|$)/gi,
  ), (match) => ofxField(match[1] ?? '', 'CURSYM').replace(/\s+/g, '').toUpperCase());
}

function ofxSourceAccountKeys(contents: string) {
  return Array.from(contents.matchAll(
    /<(?:BANKACCTFROM|CCACCTFROM)(?:\s[^>]*)?>([\s\S]*?)(?=<\/?(?:BANKACCTFROM|CCACCTFROM|BANKTRANLIST|CCBANKTRANLIST|STMTRS|CCSTMTRS)(?:\s[^>]*)?>|$)/gi,
  ), (match) => {
    const block = match[1] ?? '';
    const accountId = ofxField(block, 'ACCTID');
    if (!accountId) return null;
    return JSON.stringify([
      ofxField(block, 'BANKID'),
      ofxField(block, 'BRANCHID'),
      accountId,
      ofxField(block, 'ACCTTYPE'),
    ]);
  });
}

function ofxTransactionStatementAccounts(contents: string) {
  const statementPattern =
    /<(?:STMTRS|CCSTMTRS)(?:\s[^>]*)?>([\s\S]*?)(?=<\/?(?:STMTRS|CCSTMTRS)(?:\s[^>]*)?>|$)/gi;
  const statementBlocks = Array.from(
    contents.matchAll(statementPattern),
    (match) => match[1] ?? '',
  ).filter((block) => /<STMTTRN(?:\s[^>]*)?>/i.test(block));

  return statementBlocks.map((block) => {
    const accounts = ofxSourceAccountKeys(block);
    if (
      accounts.length === 0 ||
      accounts.some((account) => account === null) ||
      new Set(accounts).size > 1
    ) {
      return null;
    }
    return accounts[0] ?? null;
  });
}

function parseOfx(contents: string, options: StatementParseOptions): StatementParseResult {
  const currencies = ofxFields(contents, 'CURDEF')
    .map((currency) => currency.replace(/\s+/g, '').toUpperCase());
  const unsupportedCurrency = currencies.find((currency) => currency && currency !== 'BRL');
  if (unsupportedCurrency) {
    return {
      transactions: [],
      errors: [{
        rowNumber: 0,
        message: `Moeda ${unsupportedCurrency} não suportada no OFX; importe somente arquivos em BRL.`,
      }],
    };
  }

  const statementAccounts = ofxTransactionStatementAccounts(contents);
  const sourceAccounts = statementAccounts.length > 1
    ? statementAccounts
    : ofxSourceAccountKeys(contents);
  if (sourceAccounts.length > 1 && (
    sourceAccounts.some((account) => account === null) ||
    new Set(sourceAccounts).size > 1
  )) {
    return {
      transactions: [],
      errors: [{
        rowNumber: 0,
        message: 'Este OFX contém mais de uma conta de origem, ou não identifica todas as contas. Importe um arquivo por conta.',
      }],
    };
  }

  const pattern = /<STMTTRN(?:\s[^>]*)?>([\s\S]*?)(?=<STMTTRN(?:\s[^>]*)?>|<\/?BANKTRANLIST(?:\s[^>]*)?>|<\/?STMTRS(?:\s[^>]*)?>|$)/gi;
  const blocks: RegExpMatchArray[] = [];
  for (const match of contents.matchAll(pattern)) {
    if (blocks.length === MAX_TRANSACTIONS) {
      return {
        transactions: [],
        errors: [{ rowNumber: 0, message: `O arquivo excede o limite de ${MAX_TRANSACTIONS} movimentações.` }],
      };
    }
    blocks.push(match);
  }
  if (blocks.length === 0) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: 'Nenhuma movimentação OFX foi encontrada.' }],
    };
  }

  const rows: RawTransaction[] = [];
  const errors: StatementParseError[] = [];
  blocks.forEach((match, index) => {
    const block = match[1] ?? '';
    const unsupportedCurrency = ofxCurrencyOverrides(block).find((currency) => currency !== 'BRL');
    if (unsupportedCurrency !== undefined) {
      errors.push({
        rowNumber: index + 1,
        message: `Moeda ${unsupportedCurrency || 'não informada'} não suportada no OFX; importe somente arquivos em BRL.`,
      });
      return;
    }
    const postedDate = ofxField(block, 'DTPOSTED');
    rows.push({
      date: postedDate,
      description: ofxField(block, 'NAME') || ofxField(block, 'MEMO'),
      amount: ofxField(block, 'TRNAMT'),
      transactionId: ofxField(block, 'FITID') || undefined,
      rowNumber: index + 1,
    });
  });

  return normalizeRows(rows, options, errors);
}

function detectDelimiter(header: string) {
  const counts = new Map<string, number>([[';', 0], [',', 0], ['\t', 0]]);
  let quoted = false;
  for (let index = 0; index < header.length; index += 1) {
    const character = header[index] ?? '';
    if (character === '"') {
      if (quoted && header[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (!quoted && counts.has(character)) {
      counts.set(character, (counts.get(character) ?? 0) + 1);
    }
  }
  const mostCommon = [...counts].sort((a, b) => b[1] - a[1])[0];
  return mostCommon?.[0] ?? ';';
}

function parseCsvRows(contents: string, delimiter: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let index = 0; index < contents.length; index += 1) {
    const character = contents[index];
    if (character === '"') {
      if (quoted && contents[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && character === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (!quoted && (character === '\n' || character === '\r')) {
      if (character === '\r' && contents[index + 1] === '\n') index += 1;
      row.push(cell.trim());
      if (row.some((value) => value !== '')) rows.push(row);
      if (rows.length > MAX_TRANSACTIONS + 1) {
        return { rows: [], hasUnclosedQuote: false, tooManyRows: true };
      }
      row = [];
      cell = '';
    } else {
      cell += character;
    }
  }

  if (cell !== '' || row.length > 0) {
    row.push(cell.trim());
    if (row.some((value) => value !== '')) rows.push(row);
    if (rows.length > MAX_TRANSACTIONS + 1) {
      return { rows: [], hasUnclosedQuote: false, tooManyRows: true };
    }
  }

  return { rows, hasUnclosedQuote: quoted, tooManyRows: false };
}

function columnIndex(headers: string[], aliases: string[]) {
  return headers.findIndex((header) => aliases.includes(header));
}

function csvDirection(value: string): 'credit' | 'debit' | undefined {
  const normalized = normalizeHeader(value);
  if (['debit', 'debito', 'saida', 'outflow', 'd'].includes(normalized)) return 'debit';
  if (['credit', 'credito', 'entrada', 'inflow', 'c'].includes(normalized)) return 'credit';
  return undefined;
}

function parseCsv(contents: string, options: StatementParseOptions): StatementParseResult {
  const firstLine = contents.split(/\r?\n/, 1)[0]?.replace(/^\uFEFF/, '') ?? '';
  const delimiter = detectDelimiter(firstLine);
  const { rows, hasUnclosedQuote, tooManyRows } = parseCsvRows(contents.replace(/^\uFEFF/, ''), delimiter);
  if (tooManyRows) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: `O arquivo excede o limite de ${MAX_TRANSACTIONS} movimentações.` }],
    };
  }
  if (hasUnclosedQuote) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: 'O CSV tem aspas sem fechamento.' }],
    };
  }
  if (rows.length < 2) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: 'O CSV precisa ter cabeçalho e pelo menos uma linha.' }],
    };
  }
  if (rows.length - 1 > MAX_TRANSACTIONS) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: `O arquivo excede o limite de ${MAX_TRANSACTIONS} movimentações.` }],
    };
  }

  const headers = (rows[0] ?? []).map(normalizeHeader);
  const dateColumn = columnIndex(headers, [
    'date', 'data', 'dtposted', 'bookingdate', 'operationdate', 'posteddate', 'transactiondate',
    'datalancamento', 'datadelancamento', 'datamovimento', 'dataoperacao', 'datatransacao',
  ]);
  const descriptionColumn = columnIndex(headers, [
    'description', 'transactiondescription', 'descricao', 'descricaolancamento', 'historico', 'memo',
    'merchant', 'estabelecimento', 'name', 'nome', 'detalhe', 'title', 'lancamento',
  ]);
  const amountColumn = columnIndex(headers, [
    'amount', 'amountbrl', 'valor', 'valorbrl', 'valorr', 'value', 'transactionamount', 'valortransacao',
  ]);
  const currencyColumn = columnIndex(headers, ['currency', 'moeda']);
  const debitColumn = columnIndex(headers, ['debit', 'debito', 'debitamount', 'debitbrl', 'debitor', 'valordebito', 'saida', 'outflow']);
  const creditColumn = columnIndex(headers, ['credit', 'credito', 'creditamount', 'creditbrl', 'creditor', 'valorcredito', 'entrada', 'inflow']);
  const idColumn = columnIndex(headers, [
    'fitid', 'id', 'transactionid', 'idtransacao', 'identificador', 'uniqueid', 'reference', 'referencia',
    'document', 'documento', 'doc', 'number', 'numero', 'code', 'codigo',
  ]);
  const transactionIdUnique = idColumn >= 0 && !NON_UNIQUE_CSV_ID_HEADERS.has(headers[idColumn] ?? '');
  const directionColumn = columnIndex(headers, [
    'direction', 'direcao', 'direcaotransacao', 'creditordebit', 'tipo', 'tipolancamento', 'tipooperacao',
    'natureza', 'naturezaoperacao',
  ]);
  const amountColumnsAvailable = amountColumn >= 0 || debitColumn >= 0 || creditColumn >= 0;

  if (dateColumn < 0 || descriptionColumn < 0 || !amountColumnsAvailable) {
    return {
      transactions: [],
      errors: [{ rowNumber: 1, message: 'Cabeçalho inválido. Informe colunas de data, descrição e valor, débito ou crédito.' }],
    };
  }

  const rawRows: RawTransaction[] = [];
  const errors: StatementParseError[] = [];
  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const cells = rows[rowIndex];
    if (!cells) {
      errors.push({ rowNumber: rowIndex + 1, message: 'Linha invÃ¡lida.' });
      continue;
    }
    if (cells.every((value) => value === '')) continue;
    const rowNumber = rowIndex + 1;
    if (cells.length !== headers.length) {
      errors.push({ rowNumber, message: 'Quantidade de colunas diferente do cabeçalho.' });
      continue;
    }
    const cellAt = (index: number) => (index >= 0 ? cells[index] ?? '' : '');
    const currency = cellAt(currencyColumn).replace(/\s+/g, '').toUpperCase();
    if (currencyColumn >= 0 && currency !== 'BRL') {
      errors.push({
        rowNumber,
        message: `Moeda ${currency || 'não informada'} não suportada no CSV; importe somente arquivos em BRL.`,
      });
      continue;
    }
    let amount = cellAt(amountColumn);
    let direction = csvDirection(cellAt(directionColumn));

    if (!amount && (debitColumn >= 0 || creditColumn >= 0)) {
      const debit = cellAt(debitColumn);
      const credit = cellAt(creditColumn);
      const hasDebit = debit.trim() !== '';
      const hasCredit = credit.trim() !== '';
      const parsedDebit = hasDebit ? parseMoney(debit, true) : null;
      const parsedCredit = hasCredit ? parseMoney(credit, true) : null;
      if ((hasDebit && parsedDebit === null) || (hasCredit && parsedCredit === null)) {
        errors.push({ rowNumber, message: 'Valor inv\u00e1lido ou igual a zero.' });
        continue;
      }
      const validDebit = parsedDebit && parsedDebit !== '0.00' ? debit : null;
      const validCredit = parsedCredit && parsedCredit !== '0.00' ? credit : null;
      if (validDebit && validCredit) {
        errors.push({ rowNumber, message: 'Informe somente d\u00e9bito ou cr\u00e9dito nesta linha.' });
        continue;
      }
      if (validDebit) {
        amount = debit;
        direction = 'debit';
      } else if (validCredit) {
        amount = credit;
        direction = 'credit';
      } else {
        errors.push({ rowNumber, message: 'Valor inv\u00e1lido ou igual a zero.' });
        continue;
      }
    }

    if (!amount) {
      errors.push({ rowNumber, message: 'Valor não encontrado nesta linha.' });
      continue;
    }

    rawRows.push({
      date: cellAt(dateColumn),
      description: cellAt(descriptionColumn),
      amount,
      transactionId: cellAt(idColumn) || undefined,
      ...(idColumn >= 0 ? { transactionIdUnique } : {}),
      direction,
      rowNumber,
    });
  }

  return normalizeRows(rawRows, options, errors);
}

export function parseStatementText(
  contents: string,
  options: StatementParseOptions,
): StatementParseResult {
  if (contents.length > MAX_FILE_CHARACTERS) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: 'O arquivo excede o limite de 5 MB.' }],
    };
  }
  if (!options.accountId.trim()) {
    return {
      transactions: [],
      errors: [{ rowNumber: 0, message: 'Informe um nome para identificar a conta ou cartão.' }],
    };
  }
  return options.format === 'ofx'
    ? parseOfx(contents, options)
    : parseCsv(contents, options);
}

function statementFileEncoding(bytes: Uint8Array, format: StatementParseOptions['format']) {
  if (format !== 'ofx') return { encoding: 'utf-8', declaredAsciiWithoutCharset: false };

  const header = new TextDecoder('windows-1252')
    .decode(bytes.subarray(0, 4096))
    .replace(/^\uFEFF/, '');
  const charset = header.match(/(?:^|\r?\n)\s*CHARSET\s*:\s*([^\r\n]+)/i)?.[1]?.trim();
  const encoding = header.match(/(?:^|\r?\n)\s*ENCODING\s*:\s*([^\r\n]+)/i)?.[1]?.trim();
  const xmlEncoding = header.match(/<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
  const declaredAsciiWithoutCharset = /(?:^|\r?\n)\s*ENCODING\s*:\s*(?:US-?ASCII|ASCII)\s*(?:\r?\n|$)/i.test(header) && !charset;
  const declared = charset || encoding || xmlEncoding;
  let label = declared || 'utf-8';
  if (declaredAsciiWithoutCharset || declared === '65001') label = 'utf-8';
  else if (/^\d+$/.test(declared ?? '')) label = `windows-${declared}`;
  return {
    encoding: label,
    declaredAsciiWithoutCharset,
  };
}

export function parseStatementFileBytes(
  bytes: Uint8Array,
  options: StatementParseOptions,
): StatementParseResult {
  let contents: string;
  try {
    const { encoding, declaredAsciiWithoutCharset } = statementFileEncoding(bytes, options.format);
    if (declaredAsciiWithoutCharset && bytes.some((byte) => byte > 0x7f)) {
      throw new Error('O OFX declara ASCII, mas contém bytes fora de ASCII.');
    }
    contents = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Não foi possível ler a codificação do arquivo. Salve o extrato como UTF-8 e tente novamente.');
  }
  return parseStatementText(contents, options);
}

export async function createStatementImportMarker(transaction: StatementTransaction) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Não foi possível gerar a referência segura desta movimentação.');
  }
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(transaction.recordIdentity),
  );
  const marker = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `arquivo-import:${marker}`;
}
