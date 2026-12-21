import { type ChangeEvent, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  CircleHelp,
  FileUp,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useEntries } from '@/hooks/use-entries';
import { useExpenses } from '@/hooks/use-expenses';
import { processCardBilling } from '@/lib/cards-api';
import { createEntry, setEntryReceiptState } from '@/lib/entries-api';
import { createExpense, linkCardPurchaseStatementKey, markExpensePaid } from '@/lib/expenses-api';
import { toCents } from '@/lib/money';
import { invalidateDomain, queryKeys } from '@/lib/query-keys';
import {
  createStatementImportMarker,
  defaultStatementDecision,
  type ExistingStatementRecord,
  findStatementImportRecord,
  findStatementMatches,
  getStatementRowsToApply,
  parseStatementFileBytes,
  reserveStatementMatches,
  type StatementMatch,
  statementMatchDecision,
  statementMatchOccurrenceKey,
  type StatementRowDecision as RowDecision,
  type StatementTransaction,
} from '@/lib/statement-file-import';
import type { Card } from '@/types/finance';

type FileImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cards: Card[];
};

type ImportKind = 'bank' | 'card';
type RowOutcome = {
  state: 'imported' | 'reconciled' | 'failed' | 'confirm-receipt';
  message?: string;
  entryId?: string;
  recordId?: string;
  occurrenceMonth?: string;
  expectedUpdatedAt?: string;
  receiptOptions?: {
    receivedOn?: string;
    expectedUpdatedAt?: string;
    expectedAmountCents?: number;
  };
};

type ParsedRow = {
  key: string;
  transaction: StatementTransaction;
  marker: string;
};

type ReviewRow = ParsedRow & {
  matches: StatementMatch[];
  importedRecord?: ExistingStatementRecord;
  duplicatedInFile: boolean;
  importedBefore: boolean;
  matchCollision: boolean;
  decision: RowDecision;
  outcome?: RowOutcome;
};

function currency(value: string) {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(Number(value));
}

function dateLabel(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}

function apiErrorMessage(error: unknown) {
  if (typeof error === 'object' && error !== null && 'response' in error) {
    const data = (error as { response?: { data?: { message?: unknown; error?: unknown } } }).response?.data;
    if (typeof data?.message === 'string') return data.message;
    if (typeof data?.error === 'string') return data.error;
  }
  if (error instanceof Error && error.message) return error.message;
  return 'Não foi possível salvar esta movimentação. Tente novamente.';
}

function outcomeLabel(row: ReviewRow, decision: RowDecision, kind: ImportKind) {
  if (row.outcome?.state === 'imported') return 'Importada';
  if (row.outcome?.state === 'reconciled') return 'Conciliada';
  if (row.outcome?.state === 'confirm-receipt') return 'Entrada salva · confirme o recebimento';
  if (row.outcome?.state === 'failed') return 'Falha ao salvar';
  if (row.duplicatedInFile) return 'Repetida no arquivo';
  if (row.importedBefore) return 'Importada anteriormente';
  if (row.matchCollision) return 'Conciliação disputada · escolha uma ação';
  if (isCardCredit(row, kind)) return 'Crédito para revisão manual';
  if (decision.startsWith('match:')) return 'Sugestão de conciliação';
  return 'Nova movimentação';
}

function isCardCredit(row: Pick<ParsedRow, 'transaction'>, kind: ImportKind) {
  return kind === 'card' && row.transaction.direction === 'credit';
}

function decisionFor(row: ReviewRow, kind: ImportKind, value: string) {
  if (row.duplicatedInFile || (row.importedBefore && !row.matches.some((match) => match.needsReceiptConfirmation))) {
    return 'ignore' as const;
  }
  if (isCardCredit(row, kind)) return 'ignore' as const;
  if (value === 'import' || value === 'ignore') return value;
  if (value.startsWith('match:')) {
    const match = findStatementMatch(row.matches, value);
    if (row.importedBefore && !match?.needsReceiptConfirmation) return 'ignore' as const;
    return value as RowDecision;
  }
  return 'ignore' as const;
}

function findStatementMatch(matches: StatementMatch[], decision: string) {
  const selected = matches.find((match) => statementMatchDecision(match) === decision);
  if (selected) return selected;
  const legacyMatches = matches.filter((match) => `match:${match.id}` === decision);
  return legacyMatches.length === 1 ? legacyMatches[0] : undefined;
}

function statementMonthLabel(month: string) {
  return `${month.slice(5, 7)}/${month.slice(0, 4)}`;
}

function makeExistingRecords(
  expenses: NonNullable<ReturnType<typeof useExpenses>['data']>,
  entries: NonNullable<ReturnType<typeof useEntries>['data']>,
): ExistingStatementRecord[] {
  return [
    ...expenses.map((expense) => ({
      id: expense.id,
      kind: 'expense' as const,
      name: expense.name,
      notes: expense.notes,
      amount: expense.amount,
      frequency: expense.frequency,
      cardId: expense.cardId ?? null,
      hasCashComponent: expense.splits?.length
        ? expense.splits.some((split) => split.kind === 'pix')
        : !expense.cardId,
      cashAmount: expense.splits?.length
        ? expense.splits
          .filter((split) => split.kind === 'pix')
          .reduce((sum, split) => sum + split.amount, 0)
        : expense.cardId ? 0 : expense.amount,
      occurredAt: expense.occurredAt ?? null,
      billingPeriodEnd: expense.billingPeriodEnd ?? null,
      payments: expense.payments?.map((payment) => ({
        month: payment.month,
        amount: payment.amount,
        paidAt: payment.paidAt,
        statementImportKey: payment.statementImportKey,
      })),
    })),
    ...entries.map((entry) => ({
      id: entry.id,
      kind: 'entry' as const,
      name: entry.name,
      notes: entry.notes,
      amount: entry.amount,
      frequency: entry.frequency,
      type: entry.type,
      date: entry.date ?? null,
      updatedAt: entry.updatedAt,
      salaryVersions: entry.salaryVersions?.map((version) => ({
        month: version.month,
        amount: version.amount,
      })),
      receipts: entry.receipts?.map((receipt) => ({
        month: receipt.month,
        amount: receipt.amount,
        receivedAt: receipt.receivedAt,
        statementImportKey: receipt.statementImportKey,
      })),
    })),
  ];
}

export function FileStatementImportDialog({
  open,
  onOpenChange,
  cards,
}: FileImportDialogProps) {
  const queryClient = useQueryClient();
  const expensesQuery = useExpenses(open);
  const entriesQuery = useEntries(open);
  const [kind, setKind] = useState<ImportKind>('bank');
  const [accountName, setAccountName] = useState('');
  const [cardId, setCardId] = useState('');
  const [cardPurchaseSign, setCardPurchaseSign] = useState<'positive' | 'negative'>('positive');
  const [fileName, setFileName] = useState('');
  const [visibleRowCount, setVisibleRowCount] = useState(50);
  const [parsedRows, setParsedRows] = useState<ParsedRow[]>([]);
  const [parseErrors, setParseErrors] = useState<Array<{ rowNumber: number; message: string }>>([]);
  const [decisions, setDecisions] = useState<Record<string, RowDecision>>({});
  const [outcomes, setOutcomes] = useState<Record<string, RowOutcome>>({});
  const [reading, setReading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [readError, setReadError] = useState('');
  const [billingWarning, setBillingWarning] = useState('');

  const expenses = expensesQuery.data;
  const entries = entriesQuery.data;
  const records = useMemo(
    () => makeExistingRecords(expenses ?? [], entries ?? []),
    [expenses, entries],
  );
  const reviewRows = useMemo(() => {
    const seen = new Set<string>();
    const candidates = parsedRows.map((row) => {
      const duplicatedInFile = seen.has(row.transaction.recordIdentity);
      seen.add(row.transaction.recordIdentity);
      const importedRecord = findStatementImportRecord(
        records,
        row.marker,
        row.transaction.date.slice(0, 7),
      );
      const matches = findStatementMatches(row.transaction, records, {
        kind,
        cardId: kind === 'card' ? cardId : undefined,
        importedRecordId: importedRecord?.id,
      });
      const markedOccurrenceMonth =
        importedRecord?.payments?.find((payment) => payment.statementImportKey === row.marker)?.month ??
        importedRecord?.receipts?.find((receipt) => receipt.statementImportKey === row.marker)?.month;
      const markedOccurrenceKey = importedRecord && markedOccurrenceMonth
        ? statementMatchOccurrenceKey({
          id: importedRecord.id,
          occurrenceMonth: markedOccurrenceMonth,
        })
        : undefined;
      const base = {
        ...row,
        matches,
        importedRecord,
        markedOccurrenceKey,
        duplicatedInFile,
        importedBefore: Boolean(importedRecord),
        outcome: outcomes[row.key],
      };
      return base;
    });
    const allocated = reserveStatementMatches(candidates, (row, matches, matchCollision) => {
      if (row.outcome?.state === 'reconciled' && row.outcome.recordId && row.outcome.occurrenceMonth) {
        return statementMatchOccurrenceKey({
          id: row.outcome.recordId,
          occurrenceMonth: row.outcome.occurrenceMonth,
        });
      }
      if (row.importedBefore) {
        const importedMatch = row.markedOccurrenceKey
          ? matches.find((match) => statementMatchOccurrenceKey(match) === row.markedOccurrenceKey)
          : matches[0];
        return importedMatch ? statementMatchOccurrenceKey(importedMatch) : undefined;
      }
      if (row.duplicatedInFile || isCardCredit(row, kind)) return undefined;
      const savedDecision = decisions[row.key];
      if (savedDecision?.startsWith('match:')) {
        const selectedMatch = findStatementMatch(matches, savedDecision);
        return selectedMatch ? statementMatchOccurrenceKey(selectedMatch) : undefined;
      }
      if (savedDecision) return undefined;
      const suggested = defaultStatementDecision({ ...row, matches, matchCollision });
      if (!suggested.startsWith('match:')) return undefined;
      const selectedMatch = findStatementMatch(matches, suggested);
      return selectedMatch ? statementMatchOccurrenceKey(selectedMatch) : undefined;
    }, (row) => {
      if (row.outcome?.state === 'reconciled' && row.outcome.recordId && row.outcome.occurrenceMonth) {
        return statementMatchOccurrenceKey({
          id: row.outcome.recordId,
          occurrenceMonth: row.outcome.occurrenceMonth,
        });
      }
      return row.markedOccurrenceKey;
    });
    return allocated.map((base): ReviewRow => {
      const savedDecision = decisions[base.key];
      const savedMatchIsAvailable = savedDecision?.startsWith('match:') &&
        Boolean(findStatementMatch(base.matches, savedDecision));
      const matchCollision = !base.importedBefore && base.matchCollision &&
        (!savedDecision || (savedDecision.startsWith('match:') && !savedMatchIsAvailable));
      const decision: RowDecision = base.duplicatedInFile || isCardCredit(base, kind)
        ? 'ignore'
        : savedDecision?.startsWith('match:')
          ? savedMatchIsAvailable ? savedDecision : 'ignore'
          : savedDecision ?? (matchCollision
            ? 'ignore'
            : defaultStatementDecision({ ...base, matchCollision }));
      const storedOutcome = outcomes[base.key];
      const receiptConfirmed =
        base.importedRecord?.kind === 'entry' &&
        base.importedRecord.receipts?.some(
          (receipt) =>
            receipt.month === base.transaction.date.slice(0, 7) &&
            receipt.statementImportKey === base.marker,
        );
      const outcome =
        base.importedRecord?.kind === 'entry'
          ? receiptConfirmed
            ? { state: 'imported' as const }
            : {
                ...(storedOutcome?.state === 'confirm-receipt' ? storedOutcome : {}),
                state: 'confirm-receipt' as const,
                entryId: base.importedRecord.id,
                ...(base.importedRecord.updatedAt
                  ? { expectedUpdatedAt: base.importedRecord.updatedAt }
                  : {}),
              }
          : base.importedBefore && storedOutcome?.state === 'failed'
            ? { state: 'imported' as const }
            : storedOutcome;
      return {
        ...base,
        matchCollision,
        decision,
        outcome,
      };
    });
  }, [parsedRows, records, kind, cardId, decisions, outcomes]);

  const canReadFile = expensesQuery.isSuccess && entriesQuery.isSuccess &&
    !expensesQuery.isFetching && !entriesQuery.isFetching;
  const dataLoadFailed = expensesQuery.isError || entriesQuery.isError;
  const visibleRows = reviewRows.slice(0, visibleRowCount);
  const visibleFinishedRows = visibleRows.filter((row) =>
    row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled',
  );
  const rowsToApply = getStatementRowsToApply(reviewRows, visibleRowCount);
  const importableRows = rowsToApply.filter(
    (row) => row.decision === 'import' && !isCardCredit(row, kind),
  );
  const rowsToReconcile = rowsToApply.filter((row) => row.decision.startsWith('match:'));
  const finishedRows = reviewRows.filter((row) =>
    row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled',
  );
  const ignoredCount = reviewRows.filter((row) => row.decision === 'ignore').length;
  const selectedRowsCount = visibleFinishedRows.length + importableRows.length + rowsToReconcile.length;
  const visibleActionCount = importableRows.length + rowsToReconcile.length;

  useEffect(() => {
    if (!open) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.expenses });
    void queryClient.invalidateQueries({ queryKey: queryKeys.entries });
  }, [open, queryClient]);

  useEffect(() => {
    if (open) return;
    setKind('bank');
    setAccountName('');
    setCardId('');
    setCardPurchaseSign('positive');
    setFileName('');
    setVisibleRowCount(50);
    setParsedRows([]);
    setParseErrors([]);
    setDecisions({});
    setOutcomes({});
    setReadError('');
    setBillingWarning('');
  }, [open]);

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setReadError('');
    setFileName('');
    setVisibleRowCount(50);
    setParsedRows([]);
    setParseErrors([]);
    setDecisions({});
    setOutcomes({});
    setBillingWarning('');

    const format = file.name.toLowerCase().endsWith('.ofx')
      ? 'ofx'
      : file.name.toLowerCase().endsWith('.csv')
        ? 'csv'
        : null;
    if (!format) {
      setReadError('Escolha um arquivo OFX ou CSV.');
      setParsedRows([]);
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setReadError('O arquivo deve ter até 5 MB.');
      setParsedRows([]);
      return;
    }
    if (!canReadFile) {
      setReadError(dataLoadFailed
        ? 'Não foi possível carregar os lançamentos existentes. Atualize a página e tente novamente.'
        : 'Aguarde o carregamento das despesas e entradas antes de importar.');
      return;
    }
    if (kind === 'card' && !cardId) {
      setReadError('Escolha o cartão desta fatura antes de importar.');
      return;
    }

    const stableAccountId = kind === 'card'
      ? cardId
      : accountName.trim().normalize('NFKC').toLowerCase();
    if (!stableAccountId) {
      setReadError('Informe um apelido estável para identificar a conta.');
      return;
    }

    setReading(true);
    setBillingWarning('');
    setParsedRows([]);
    setParseErrors([]);
    setDecisions({});
    setOutcomes({});
    try {
      const result = parseStatementFileBytes(new Uint8Array(await file.arrayBuffer()), {
        format,
        kind,
        accountId: stableAccountId,
        cardPurchaseSign,
      });
      const rows = await Promise.all(result.transactions.map(async (transaction) => ({
        key: `${transaction.recordIdentity}:${transaction.rowNumber}`,
        transaction,
        marker: await createStatementImportMarker(transaction),
      })));
      setFileName(file.name);
      setParsedRows(rows);
      setParseErrors(result.errors);
      if (rows.length === 0 && result.errors.length === 0) {
        setReadError('O arquivo não contém movimentações para importar.');
      }
    } catch (error) {
      setReadError(error instanceof Error
        ? error.message
        : 'Não foi possível ler este arquivo.');
    } finally {
      setReading(false);
    }
  }

  function setRowDecision(row: ReviewRow, value: string) {
    setDecisions((current) => ({
      ...current,
      [row.key]: decisionFor(row, kind, value),
    }));
  }

  async function confirmEntry(
    row: ReviewRow,
    entryId: string,
    receiptOptions: { receivedOn?: string; expectedUpdatedAt?: string },
  ) {
    await setEntryReceiptState(entryId, row.transaction.date.slice(0, 7), 'received', {
      ...receiptOptions,
      statementImportKey: row.marker,
      expectedAmountCents: toCents(Math.abs(Number(row.transaction.signedAmount))),
    });
  }

  async function applyImport() {
    setApplying(true);
    setBillingWarning('');
    let refreshExpenses = false;
    let refreshEntries = false;
    let addedCardPurchases = false;

    try {
      for (const row of rowsToApply) {
        const decision = row.decision;
        if (decision === 'ignore') continue;
        if (row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled') continue;

        const match = decision.startsWith('match:')
          ? findStatementMatch(row.matches, decision)
          : undefined;
        if (row.importedBefore && !match?.needsReceiptConfirmation) continue;

        if (row.outcome?.state === 'confirm-receipt' && row.outcome.entryId) {
          const latestMatch = row.matches.find((candidate) =>
            candidate.id === row.outcome?.entryId && candidate.needsReceiptConfirmation,
          );
          const receiptOptions = latestMatch?.receiptOptions ?? row.outcome.receiptOptions;
          const expectedUpdatedAt = receiptOptions?.expectedUpdatedAt ?? row.outcome.expectedUpdatedAt;
          if (!receiptOptions || (receiptOptions.receivedOn !== undefined && !expectedUpdatedAt)) {
            setOutcomes((current) => ({
              ...current,
              [row.key]: { ...row.outcome!, message: 'Atualize Entradas e tente confirmar novamente.' },
            }));
            refreshEntries = true;
            continue;
          }
          try {
            refreshEntries = true;
            await confirmEntry(row, row.outcome.entryId, {
              ...receiptOptions,
              ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
            });
            setOutcomes((current) => ({ ...current, [row.key]: { state: 'imported' } }));
          } catch (error) {
            setOutcomes((current) => ({
              ...current,
              [row.key]: {
                ...row.outcome!,
                expectedUpdatedAt,
                receiptOptions,
                message: apiErrorMessage(error),
              },
            }));
          }
          continue;
        }

        if (match) {
          if (
            match.needsReceiptConfirmation ||
            (match.kind === 'entry' && match.receiptOptions !== undefined)
          ) {
            if (
              !match.receiptOptions ||
              (match.receiptOptions.receivedOn !== undefined &&
                !match.receiptOptions.expectedUpdatedAt)
            ) {
              setOutcomes((current) => ({
                ...current,
                [row.key]: {
                  state: 'failed',
                  message: 'Atualize Entradas antes de confirmar este recebimento.',
                },
              }));
              refreshEntries = true;
              continue;
            }
            try {
              refreshEntries = true;
              await confirmEntry(row, match.id, match.receiptOptions);
              setOutcomes((current) => ({
                ...current,
                [row.key]: {
                  state: 'reconciled',
                  recordId: match.id,
                  occurrenceMonth: match.occurrenceMonth,
                },
              }));
            } catch (error) {
              setOutcomes((current) => ({
                ...current,
                [row.key]: { state: 'failed', message: apiErrorMessage(error) },
              }));
            }
          } else if (
            match.needsPaymentConfirmation ||
            match.needsPaymentAssociation ||
            match.needsCardStatementAssociation
          ) {
            try {
              refreshExpenses = true;
              const expectedAmountCents = toCents(Math.abs(Number(row.transaction.signedAmount)));
              if (match.needsCardStatementAssociation) {
                await linkCardPurchaseStatementKey(match.id, row.marker, expectedAmountCents, cardId);
              } else {
                await markExpensePaid(
                  match.id,
                  match.occurrenceMonth,
                  row.marker,
                  expectedAmountCents,
                );
              }
              setOutcomes((current) => ({
                ...current,
                [row.key]: {
                  state: 'reconciled',
                  recordId: match.id,
                  occurrenceMonth: match.occurrenceMonth,
                },
              }));
            } catch (error) {
              setOutcomes((current) => ({
                ...current,
                [row.key]: { state: 'failed', message: apiErrorMessage(error) },
              }));
            }
          } else {
            setOutcomes((current) => ({
              ...current,
              [row.key]: {
                state: 'reconciled',
                recordId: match.id,
                occurrenceMonth: match.occurrenceMonth,
              },
            }));
          }
          continue;
        }

        if (decision !== 'import' || row.importedBefore || isCardCredit(row, kind)) continue;

        const name = row.transaction.description.trim().slice(0, 100);
        const amount = Math.abs(Number(row.transaction.signedAmount));
        const notes = `Importado por arquivo · ${row.marker}`;
        if (row.transaction.direction === 'debit') {
          try {
            refreshExpenses = true;
            await createExpense({
              name,
              amount,
              category: 'outro',
              frequency: 'unica',
              date: row.transaction.date,
              notes,
              statementImportKey: row.marker,
              ...(kind === 'card' ? { cardId } : {}),
            });
            setOutcomes((current) => ({ ...current, [row.key]: { state: 'imported' } }));
            addedCardPurchases = kind === 'card';
          } catch (error) {
            setOutcomes((current) => ({
              ...current,
              [row.key]: { state: 'failed', message: apiErrorMessage(error) },
            }));
          }
        } else {
          try {
            refreshEntries = true;
            const created = await createEntry({
              name,
              amount,
              type: 'outro',
              frequency: 'unica',
              date: row.transaction.date,
              notes,
              statementImportKey: row.marker,
            });
            if (!created.updatedAt) {
              setOutcomes((current) => ({
                ...current,
                [row.key]: {
                  state: 'confirm-receipt',
                  entryId: created.id,
                  receiptOptions: { receivedOn: row.transaction.date },
                  message: 'A entrada foi salva, mas a versão necessária para confirmar o recebimento não veio na resposta. Atualize Entradas para concluir.',
                },
              }));
              continue;
            }
            try {
              await confirmEntry(row, created.id, {
                receivedOn: row.transaction.date,
                expectedUpdatedAt: created.updatedAt,
              });
              setOutcomes((current) => ({ ...current, [row.key]: { state: 'imported' } }));
            } catch (error) {
              setOutcomes((current) => ({
                ...current,
                [row.key]: {
                  state: 'confirm-receipt',
                  entryId: created.id,
                  expectedUpdatedAt: created.updatedAt,
                  receiptOptions: {
                    receivedOn: row.transaction.date,
                    expectedUpdatedAt: created.updatedAt,
                  },
                  message: `A entrada foi salva, mas o recebimento não foi confirmado: ${apiErrorMessage(error)}`,
                },
              }));
            }
          } catch (error) {
            setOutcomes((current) => ({
              ...current,
              [row.key]: { state: 'failed', message: apiErrorMessage(error) },
            }));
          }
        }
      }

      if (addedCardPurchases) {
        try {
          await processCardBilling();
        } catch {
          setBillingWarning('As compras foram salvas, mas não foi possível atualizar as faturas agora.');
        }
      }
      if (refreshExpenses) await invalidateDomain(queryClient, 'expenses');
      if (refreshEntries) await invalidateDomain(queryClient, 'entries');
    } finally {
      setApplying(false);
    }
  }

  async function retryReceipt(row: ReviewRow) {
    if (row.outcome?.state !== 'confirm-receipt' || !row.outcome.entryId)
      return;
    setApplying(true);
    try {
      const latest = await entriesQuery.refetch();
      const entry = latest.data?.find((candidate) => candidate.id === row.outcome?.entryId);
      if (!entry) throw new Error('Atualize Entradas para localizar o lançamento salvo.');
      if (!entry.updatedAt) throw new Error('A versão da entrada não está disponível. Atualize Entradas e tente novamente.');
      await confirmEntry(row, entry.id, {
        receivedOn: row.transaction.date,
        expectedUpdatedAt: entry.updatedAt,
      });
      setOutcomes((current) => ({ ...current, [row.key]: { state: 'imported' } }));
      await invalidateDomain(queryClient, 'entries');
    } catch (error) {
      setOutcomes((current) => ({
        ...current,
        [row.key]: { ...row.outcome!, message: apiErrorMessage(error) },
      }));
    } finally {
      setApplying(false);
    }
  }

  async function retryCardBilling() {
    setApplying(true);
    setBillingWarning('');
    try {
      await processCardBilling();
      await invalidateDomain(queryClient, 'expenses');
    } catch {
      setBillingWarning('As compras continuam salvas, mas as faturas ainda não foram atualizadas. Tente novamente.');
    } finally {
      setApplying(false);
    }
  }

  const loadMessage = dataLoadFailed
    ? 'Não foi possível carregar os lançamentos existentes. Atualize a página para conciliar com segurança.'
    : 'Carregando seus lançamentos para identificar possíveis duplicidades…';

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if ((applying || reading) && !nextOpen) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className='flex h-[92dvh] max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-6xl flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl'
        showCloseButton={!applying && !reading}
      >
        <div className='flex min-h-0 w-full flex-1 flex-col'>
          <DialogHeader className='shrink-0 border-b border-border/70 px-4 py-5 pr-14 sm:px-6'>
            <div className='mb-2 flex items-center gap-2 text-neon-amber'>
              <FileUp className='size-4' aria-hidden='true' />
              <span className='text-xs font-semibold uppercase tracking-[0.16em]'>Importação gratuita</span>
            </div>
            <DialogTitle className='text-xl sm:text-2xl'>Importar extrato ou fatura</DialogTitle>
            <DialogDescription>
              O arquivo é lido no navegador e não é enviado. Revise cada linha e escolha o que deve entrar no deManage.
            </DialogDescription>
          </DialogHeader>

          <div className='min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5'>
            <div className='grid gap-4 rounded-3xl border border-border/70 bg-card/60 p-4 sm:grid-cols-2 lg:grid-cols-4'>
              <div className='space-y-2'>
                <Label htmlFor='statement-kind'>Arquivo de</Label>
                <Select
                  value={kind}
                  onValueChange={(value) => {
                    setKind(value as ImportKind);
                    setParsedRows([]);
                    setFileName('');
                    setVisibleRowCount(50);
                    setParseErrors([]);
                    setDecisions({});
                    setOutcomes({});
                    setReadError('');
                    setBillingWarning('');
                  }}
                  disabled={applying || reading}
                >
                  <SelectTrigger id='statement-kind' aria-label='Tipo de arquivo' className='min-h-11'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='bank'>Extrato bancário</SelectItem>
                    <SelectItem value='card'>Fatura de cartão</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {kind === 'bank' ? (
                <div className='space-y-2'>
                  <Label htmlFor='statement-account'>Identificação da conta</Label>
                  <Input
                    id='statement-account'
                    value={accountName}
                    onChange={(event) => setAccountName(event.target.value)}
                    placeholder='Ex.: Conta principal'
                    maxLength={80}
                    disabled={applying || reading || parsedRows.length > 0}
                    className='min-h-11'
                  />
                  <p className='text-xs text-muted-foreground'>Use o mesmo apelido ao importar outros meses. Não informe número da conta.</p>
                </div>
              ) : (
                <div className='space-y-2'>
                  <Label htmlFor='statement-card'>Cartão da fatura</Label>
                  <Select
                    value={cardId}
                    onValueChange={(value) => {
                      setCardId(value);
                      setParsedRows([]);
                      setFileName('');
                      setVisibleRowCount(50);
                      setParseErrors([]);
                      setDecisions({});
                      setOutcomes({});
                      setReadError('');
                      setBillingWarning('');
                    }}
                    disabled={applying || reading || cards.length === 0 || parsedRows.length > 0}
                  >
                    <SelectTrigger id='statement-card' aria-label='Cartão da fatura' className='min-h-11'>
                      <SelectValue placeholder={cards.length ? 'Escolha um cartão' : 'Cadastre um cartão primeiro'} />
                    </SelectTrigger>
                    <SelectContent>
                      {cards.map((card) => (
                        <SelectItem key={card.id} value={card.id}>{card.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {cards.length === 0 ? <p className='text-xs text-muted-foreground'>Cadastre um cartão em Perfil para importar uma fatura.</p> : null}
                </div>
              )}

              {kind === 'card' ? (
                <div className='space-y-2'>
                  <Label htmlFor='statement-sign'>Compras aparecem como</Label>
                  <Select
                    value={cardPurchaseSign}
                    onValueChange={(value) => setCardPurchaseSign(value as 'positive' | 'negative')}
                    disabled={applying || reading || parsedRows.length > 0}
                  >
                    <SelectTrigger id='statement-sign' aria-label='Sinal das compras no arquivo' className='min-h-11'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='positive'>Valor positivo</SelectItem>
                      <SelectItem value='negative'>Valor negativo</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className='text-xs leading-relaxed text-muted-foreground'>Se o arquivo não indicar crédito ou débito, o sinal define compra ou crédito. Confira estornos antes de aplicar.</p>
                </div>
              ) : (
                <div className='flex items-start gap-2 rounded-2xl bg-background/70 p-3 text-xs text-muted-foreground'>
                  <ShieldCheck className='mt-0.5 size-4 shrink-0 text-neon-green' aria-hidden='true' />
                  <span>O arquivo permanece no navegador. Só as movimentações escolhidas são enviadas.</span>
                </div>
              )}

              <div className='space-y-2'>
                <Label htmlFor='statement-file'>Arquivo OFX ou CSV</Label>
                <Input
                  id='statement-file'
                  type='file'
                  accept='.ofx,.csv,text/csv,application/x-ofx'
                  aria-describedby={readError ? 'statement-file-hint statement-file-error' : 'statement-file-hint'}
                  aria-busy={reading}
                  onChange={(event) => void readFile(event)}
                  disabled={applying || reading || !canReadFile || (kind === 'card' && cards.length === 0)}
                  className='h-auto min-h-11 px-2 py-1.5 text-xs file:mr-2 file:rounded-2xl file:bg-secondary file:px-3 file:py-1.5'
                />
                <p id='statement-file-hint' className='text-xs text-muted-foreground'>Até 5 MB e 2.000 movimentações por arquivo.</p>
              </div>

              {kind === 'card' ? (
                <div className='flex items-start gap-2 rounded-2xl bg-neon-amber/5 p-3 text-xs text-muted-foreground sm:col-span-2 lg:col-span-4'>
                  <CircleHelp className='mt-0.5 size-4 shrink-0 text-neon-amber' aria-hidden='true' />
                  <span>Compras viram despesas no cartão. Créditos e estornos da fatura ficam para revisão manual, sem alterar o saldo da conta.</span>
                </div>
              ) : null}
            </div>

            {dataLoadFailed || !canReadFile ? (
              <div role={dataLoadFailed ? 'alert' : 'status'} className='flex items-start gap-2 rounded-2xl border border-border/70 bg-card/50 p-3 text-sm text-muted-foreground'>
                {dataLoadFailed ? <AlertCircle className='mt-0.5 size-4 shrink-0 text-destructive' aria-hidden='true' /> : <LoaderCircle className='mt-0.5 size-4 shrink-0 animate-spin' aria-hidden='true' />}
                <span>{loadMessage}</span>
                {dataLoadFailed ? (
                  <Button
                    variant='outline'
                    size='sm'
                    className='ml-auto min-h-11'
                    onClick={() => {
                      void expensesQuery.refetch();
                      void entriesQuery.refetch();
                    }}
                  >
                    <RefreshCw className='size-3.5' aria-hidden='true' />
                    Tentar de novo
                  </Button>
                ) : null}
              </div>
            ) : null}

            {readError ? (
              <div role='alert' className='flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive'>
                <AlertCircle className='mt-0.5 size-4 shrink-0' aria-hidden='true' />
                <span id='statement-file-error'>{readError}</span>
              </div>
            ) : null}

            {fileName ? (
              <div className='flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-background/70 px-4 py-3'>
                <div className='min-w-0'>
                  <p className='truncate text-sm font-medium text-foreground'>{fileName}</p>
                  <p className='text-xs text-muted-foreground'>Arquivo lido no navegador · {reviewRows.length} movimentações válidas</p>
                </div>
                <div className='flex flex-wrap gap-2 text-xs'>
                  <span className='rounded-full bg-neon-green/10 px-2.5 py-1 text-neon-green'>{importableRows.length} para importar</span>
                  <span className='rounded-full bg-neon-amber/10 px-2.5 py-1 text-neon-amber'>{rowsToReconcile.length} para conciliar</span>
                  <span className='rounded-full bg-secondary px-2.5 py-1 text-muted-foreground'>{ignoredCount} ignoradas</span>
                </div>
              </div>
            ) : null}

            {parseErrors.length > 0 ? (
              <div role='status' className='rounded-2xl border border-neon-amber/25 bg-neon-amber/5 p-3'>
                <p className='mb-2 flex items-center gap-2 text-sm font-medium text-neon-amber'>
                  <AlertCircle className='size-4' aria-hidden='true' />
                  {parseErrors.length} {parseErrors.length === 1 ? 'linha precisa' : 'linhas precisam'} de revisão
                </p>
                <ul className='space-y-1 text-xs text-muted-foreground'>
                  {parseErrors.slice(0, 6).map((error, index) => (
                    <li key={`${error.rowNumber}:${index}`}>
                      {error.rowNumber > 0 ? `Linha ${error.rowNumber}: ` : ''}{error.message}
                    </li>
                  ))}
                  {parseErrors.length > 6 ? <li>… e mais {parseErrors.length - 6} linhas.</li> : null}
                </ul>
              </div>
            ) : null}

            {reviewRows.length > 0 ? (
              <div className='space-y-3'>
                <div className='flex flex-wrap items-end justify-between gap-2'>
                  <div>
                    <h3 className='text-sm font-semibold text-foreground'>Conferir e conciliar</h3>
                    <p className='max-w-3xl text-xs leading-relaxed text-muted-foreground'>As sugestões usam valor, data e descrição. Ao conciliar, o lançamento existente é mantido e pagamentos ou recebimentos pendentes são registrados; só as linhas marcadas para importar criam novos lançamentos.</p>
                  </div>
                  <p className='text-xs text-muted-foreground' role='status' aria-live='polite'>
                    {finishedRows.length} de {reviewRows.length} concluídas · mostrando {visibleRows.length} linhas
                  </p>
                </div>

                <div className='hidden overflow-hidden rounded-3xl border border-border/70 md:block'>
                  <table className='w-full text-left text-sm'>
                    <thead className='bg-card/80 text-xs uppercase tracking-wide text-muted-foreground'>
                      <tr>
                        <th scope='col' className='px-4 py-3 font-medium'>Data</th>
                        <th scope='col' className='px-4 py-3 font-medium'>Movimentação</th>
                        <th scope='col' className='px-4 py-3 text-right font-medium'>Valor</th>
                        <th scope='col' className='px-4 py-3 font-medium'>Conciliação</th>
                      </tr>
                    </thead>
                    <tbody className='divide-y divide-border/60'>
                      {visibleRows.map((row) => (
                        <tr key={row.key} className='align-top hover:bg-card/50'>
                          <td className='whitespace-nowrap px-4 py-3 text-muted-foreground'>{dateLabel(row.transaction.date)}</td>
                          <td className='max-w-72 px-4 py-3'>
                            <span className='block truncate font-medium text-foreground'>{row.transaction.description}</span>
                            <span className='mt-1 inline-flex items-center gap-1 text-[11px] text-muted-foreground'>
                              {row.transaction.direction === 'debit' ? <ArrowUpRight className='size-3 text-neon-amber' aria-hidden='true' /> : <ArrowDownLeft className='size-3 text-neon-green' aria-hidden='true' />}
                              {row.transaction.direction === 'debit' ? 'Saída' : 'Entrada'}
                              {row.matches[0] ? ` · ${row.matches[0].reason}` : ''}
                            </span>
                          </td>
                          <td className={`whitespace-nowrap px-4 py-3 text-right font-semibold ${row.transaction.direction === 'debit' ? 'text-foreground' : 'text-neon-green'}`}>
                            {currency(row.transaction.signedAmount)}
                          </td>
                          <td className='min-w-64 px-4 py-3'>
                            <RowDecisionSelect
                              row={row}
                              kind={kind}
                              applying={applying || reading}
                              onChange={(value) => setRowDecision(row, value)}
                            />
                            <RowFeedback row={row} decision={row.decision} kind={kind} applying={applying} onRetry={retryReceipt} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className='space-y-3 md:hidden'>
                  {visibleRows.map((row) => (
                    <article key={row.key} className='space-y-3 rounded-3xl border border-border/70 bg-card/50 p-4'>
                      <div className='flex items-start justify-between gap-3'>
                        <div className='min-w-0'>
                          <p className='text-xs text-muted-foreground'>{dateLabel(row.transaction.date)}</p>
                          <p className='mt-1 break-words text-sm font-medium text-foreground'>{row.transaction.description}</p>
                        </div>
                        <p className={`shrink-0 text-sm font-semibold ${row.transaction.direction === 'debit' ? 'text-foreground' : 'text-neon-green'}`}>
                          {currency(row.transaction.signedAmount)}
                        </p>
                      </div>
                      <RowDecisionSelect
                        row={row}
                        kind={kind}
                        applying={applying || reading}
                        onChange={(value) => setRowDecision(row, value)}
                      />
                      <RowFeedback row={row} decision={row.decision} kind={kind} applying={applying} onRetry={retryReceipt} />
                    </article>
                  ))}
                </div>
                {visibleRows.length < reviewRows.length ? (
                  <Button
                    type='button'
                    variant='outline'
                    className='min-h-11 w-full sm:w-auto'
                    onClick={() => setVisibleRowCount((count) => Math.min(count + 50, reviewRows.length))}
                  >
                    Mostrar mais {Math.min(50, reviewRows.length - visibleRows.length)} linhas
                  </Button>
                ) : null}
              </div>
            ) : null}

            {billingWarning ? (
              <div role='status' className='flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-neon-amber/25 bg-neon-amber/5 p-3 text-sm text-neon-amber'>
                <span className='min-w-0 flex-1'>{billingWarning}</span>
                <Button variant='outline' className='min-h-11' onClick={() => void retryCardBilling()} disabled={applying}>
                  Tentar atualizar faturas
                </Button>
              </div>
            ) : null}
          </div>

          <DialogFooter className='shrink-0 border-t border-border/70 bg-background/70 px-4 py-3 sm:px-6'>
            <Button variant='outline' className='min-h-11' onClick={() => onOpenChange(false)} disabled={applying || reading}>
              {reviewRows.length > 0 && finishedRows.length === reviewRows.length ? 'Concluir' : 'Fechar'}
            </Button>
            <Button
              onClick={() => void applyImport()}
              disabled={applying || reading || visibleActionCount === 0}
              className='min-h-11 min-w-40'
            >
              {applying ? <LoaderCircle className='animate-spin' aria-hidden='true' /> : visibleFinishedRows.length ? <RefreshCw aria-hidden='true' /> : <Check aria-hidden='true' />}
              {applying
                ? `Salvando… ${visibleFinishedRows.length} de ${selectedRowsCount} exibidas`
                : visibleActionCount > 0
                  ? `Aplicar ${visibleActionCount} linhas exibidas`
                  : visibleFinishedRows.length > 0
                    ? 'Linhas exibidas concluídas'
                    : 'Nada para aplicar'}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RowDecisionSelect({
  row,
  kind,
  applying,
  onChange,
}: {
  row: ReviewRow;
  kind: ImportKind;
  applying: boolean;
  onChange: (value: string) => void;
}) {
  const availableMatches = row.importedBefore
    ? row.matches.filter((match) => match.needsReceiptConfirmation)
    : row.matches;
  const locked = row.duplicatedInFile || (row.importedBefore && availableMatches.length === 0) ||
    isCardCredit(row, kind) || row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled';
  const canImport = !row.duplicatedInFile && !row.importedBefore && !isCardCredit(row, kind);
  const value = row.decision;

  return (
    <select
      aria-label={`Ação para ${row.transaction.description} em ${dateLabel(row.transaction.date)}`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={applying || locked}
      className='min-h-11 w-full rounded-2xl border border-border/70 bg-background px-3 text-xs text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-70'
    >
      {row.importedBefore ? <option value='ignore'>Importada anteriormente</option> : null}
      {row.duplicatedInFile ? <option value='ignore'>Repetida neste arquivo</option> : null}
      {isCardCredit(row, kind) ? <option value='ignore'>Crédito · revisar manualmente</option> : null}
      {canImport ? <option value='import'>Importar como nova movimentação</option> : null}
      {availableMatches.map((match) => (
        <option key={statementMatchDecision(match)} value={statementMatchDecision(match)}>
          {match.needsReceiptConfirmation
            ? 'Registrar recebimento · '
            : match.needsPaymentConfirmation
              ? 'Registrar pagamento · '
              : match.needsPaymentAssociation
                ? 'Conciliar pagamento existente · '
                : match.needsCardStatementAssociation
                  ? 'Conciliar compra de cartão · '
                : 'Conciliar · '}{match.name} · {statementMonthLabel(match.occurrenceMonth)}
        </option>
      ))}
      {!locked ? <option value='ignore'>Ignorar linha</option> : null}
    </select>
  );
}

function RowFeedback({
  row,
  decision,
  kind,
  applying,
  onRetry,
}: {
  row: ReviewRow;
  decision: RowDecision;
  kind: ImportKind;
  applying: boolean;
  onRetry: (row: ReviewRow) => void | Promise<void>;
}) {
  const selectedMatch = decision.startsWith('match:')
    ? findStatementMatch(row.matches, decision)
    : undefined;
  const label = outcomeLabel(row, decision, kind);
  const message = row.outcome?.message;

  if (row.outcome?.state === 'confirm-receipt') {
    return (
      <div className='mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-neon-amber'>
        <span>{message ?? label}</span>
        {row.outcome.entryId ? (
          <Button variant='outline' size='xs' className='min-h-11' onClick={() => void onRetry(row)} disabled={applying}>
            Tentar confirmação
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className='mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground'>
      {row.outcome?.state === 'failed' && !row.importedBefore ? <AlertCircle className='size-3.5 text-destructive' aria-hidden='true' /> : null}
      {row.outcome?.state === 'imported' || row.outcome?.state === 'reconciled' ? <Check className='size-3.5 text-neon-green' aria-hidden='true' /> : null}
      <span className={row.outcome?.state === 'failed' && !row.importedBefore ? 'text-destructive' : undefined}>
        {row.importedBefore && row.outcome?.state === 'failed'
          ? 'Encontrada nos lançamentos; nova gravação bloqueada.'
          : message ?? (row.matchCollision
            ? 'Outra linha já reservou esta ocorrência. Escolha importar, ignorar ou conciliar com outro registro.'
            : label)}
      </span>
      {selectedMatch?.needsPaymentAssociation ? (
        <span>· conciliação usa o pagamento existente de {statementMonthLabel(selectedMatch.occurrenceMonth)}</span>
      ) : selectedMatch?.needsPaymentConfirmation ? (
        <span>· pagamento será registrado em {statementMonthLabel(selectedMatch.occurrenceMonth)}</span>
      ) : null}
      {selectedMatch && !selectedMatch.needsReceiptConfirmation ? (
        <span className='truncate'>· {selectedMatch.name}</span>
      ) : null}
      {isCardCredit(row, kind) ? <span>· estorno não altera o caixa</span> : null}
    </div>
  );
}
