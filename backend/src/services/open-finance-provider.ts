import { createHash } from 'node:crypto';

import {
  AppError,
  badRequest,
  conflict,
  notFound,
  serviceUnavailable,
} from '@/http/errors';
import { dayKeyInSaoPaulo, dayKeyOfDate } from '@/lib/civil-date';
import {
  type ExistingLedgerRecord,
  normalizePluggyTransaction,
  reconcileProviderTransaction,
} from '@/lib/open-finance-import';
import {
  isOpenFinanceProviderEnabled,
  isOpenFinanceProviderOwner,
  type PluggyAccount,
  PluggyApiError,
  pluggyClientFromEnv,
  type PluggyRecord,
  PluggyRequestCancelledError,
  type PluggySnapshot,
} from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';

type PluggyAccountMap = {
  userId: string;
  providerItemId: string;
  providerAccountId: string;
  accountType: string;
  cardId: string | null;
};

type EvaluatedProviderTransaction = {
  accountId: string;
  record: PluggyRecord;
  transaction: ReturnType<typeof normalizePluggyTransaction>;
  decision: ReturnType<typeof reconcileProviderTransaction>;
};

let providerClient: ReturnType<typeof pluggyClientFromEnv> | null = null;

function getProviderClient() {
  if (!providerClient) providerClient = pluggyClientFromEnv();
  return providerClient;
}

function assertProviderAccess(userId: string) {
  if (!isOpenFinanceProviderEnabled()) {
    throw serviceUnavailable('A sincronização Open Finance está desativada');
  }
  if (!isOpenFinanceProviderOwner(userId)) {
    throw notFound('Conexão Open Finance não encontrada');
  }
  const itemId = process.env.PLUGGY_ITEM_ID?.trim();
  if (!itemId) {
    throw serviceUnavailable('Item do provedor Open Finance não configurado');
  }
  return itemId;
}

const PAUSED_MESSAGE = 'A sincronização deste banco está pausada';

export class ProviderSyncAttemptLostError extends Error {
  constructor() {
    super('A tentativa de sincronização foi substituída');
  }
}

const PREVIEW_INVALIDATED_MESSAGE =
  'A conexão foi alterada ou a autorização venceu durante a prévia. Atualize e tente novamente.';
const SYNC_IN_PROGRESS_MESSAGE =
  'A sincronização diária está em andamento. Tente novamente após a conclusão.';
const MIN_SYNC_INTERVAL_MS = 60 * 60 * 1000;

export type ProviderConnectionVersion = {
  lastAttemptAt: Date | null;
  connectionRevision: number;
};

export function providerSyncDisposition(
  lastAttemptAt: Date | null | undefined,
  lastSyncedAt: Date | null | undefined,
  lastError: string | null | undefined,
  now: Date,
  consentCheckCompletedAt?: Date | null,
): 'fresh' | 'in_progress' | null {
  if (lastError) return null;

  const attemptIsRecent =
    lastAttemptAt !== null &&
    lastAttemptAt !== undefined &&
    dayKeyInSaoPaulo(lastAttemptAt) === dayKeyInSaoPaulo(now) &&
    now.getTime() - lastAttemptAt.getTime() < MIN_SYNC_INTERVAL_MS;
  const completedAttempt =
    lastAttemptAt !== null &&
    lastAttemptAt !== undefined &&
    ((lastSyncedAt !== null &&
      lastSyncedAt !== undefined &&
      lastAttemptAt.getTime() === lastSyncedAt.getTime()) ||
      (consentCheckCompletedAt !== null &&
        consentCheckCompletedAt !== undefined &&
        lastAttemptAt.getTime() === consentCheckCompletedAt.getTime()));
  const succeededToday =
    completedAttempt &&
    dayKeyInSaoPaulo(lastAttemptAt) === dayKeyInSaoPaulo(now);

  if (succeededToday) return 'fresh';
  return attemptIsRecent ? 'in_progress' : null;
}

export async function isProviderConnectionVersionCurrent(
  userId: string,
  providerItemId: string,
  expectedVersion: ProviderConnectionVersion | null,
) {
  const item = await prisma.openFinanceProviderItem.findUnique({
    where: { providerItemId },
    select: {
      userId: true,
      pausedAt: true,
      lastAttemptAt: true,
      connectionRevision: true,
    },
  });
  if (expectedVersion === null) return item === null;
  return Boolean(
    item &&
    item.userId === userId &&
    !item.pausedAt &&
    item.connectionRevision === expectedVersion.connectionRevision &&
    (item.lastAttemptAt?.getTime() ?? null) ===
      (expectedVersion.lastAttemptAt?.getTime() ?? null),
  );
}

/** Short reason code for a failed read; never carries provider payloads. */
export function providerFailureOf(error: unknown) {
  const status = error instanceof PluggyApiError ? error.status : null;
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'item_not_found';
  return 'unavailable';
}

/** Columns mirroring what the provider last confirmed about the item. */
function itemFields(item: PluggySnapshot['item']) {
  if (!item) return {};
  return {
    itemStatus: item.status,
    ...(item.consentExpiresAt
      ? { consentExpiresAt: new Date(item.consentExpiresAt) }
      : {}),
    consentCheckedAt: new Date(item.checkedAt),
    // Null means the provider has not listed the resources: keep what it last said.
    ...(typeof item.hasResourcesPendingAuthorization === 'boolean'
      ? {
          resourcesPendingAuthorization: item.hasResourcesPendingAuthorization,
        }
      : {}),
  };
}

export function providerConsentExpired(item: PluggySnapshot['item']) {
  if (!item?.consentExpiresAt) return false;
  const expiresAt = Date.parse(item.consentExpiresAt);
  const checkedAt = Date.parse(item.checkedAt);
  return (
    Number.isFinite(expiresAt) &&
    Number.isFinite(checkedAt) &&
    expiresAt <= checkedAt
  );
}

export type ProviderFailureRecordResult =
  'recorded' | 'stale' | 'persistence_error';

export async function recordProviderFailure(
  userId: string,
  providerItemId: string,
  error: unknown,
  expectedVersion: ProviderConnectionVersion | null,
): Promise<ProviderFailureRecordResult> {
  const expectedAttemptAt = expectedVersion?.lastAttemptAt ?? null;
  const data = {
    lastAttemptAt: new Date(
      Math.max(Date.now(), (expectedAttemptAt?.getTime() ?? -1) + 1),
    ),
    lastError: providerFailureOf(error),
    consentCheckCompletedAt: null,
    ...itemFields(error instanceof PluggyApiError ? error.item : null),
  };
  try {
    if (expectedVersion === null) {
      const created = await prisma.openFinanceProviderItem.createMany({
        data: { userId, providerItemId, connectionRevision: 0, ...data },
        skipDuplicates: true,
      });
      if (created.count === 1) return 'recorded';
    }
    // A read overtaken by a pause or disconnect leaves no trace on the item.
    const updated = await prisma.openFinanceProviderItem.updateMany({
      where: {
        providerItemId,
        userId,
        pausedAt: null,
        connectionRevision: expectedVersion?.connectionRevision ?? 0,
        lastAttemptAt: expectedAttemptAt,
      },
      data,
    });
    return updated.count === 1 ? 'recorded' : 'stale';
  } catch {
    return 'persistence_error';
  }
}

function centsOf(amount: { toFixed: (digits: number) => string }) {
  return Number(amount.toFixed(2).replace('.', ''));
}

function accountFields(account: PluggyAccount, mapping: PluggyAccountMap) {
  return {
    id: account.id,
    type: account.type,
    name: typeof account.name === 'string' ? account.name : null,
    balance: typeof account.balance === 'number' ? account.balance : null,
    currencyCode:
      typeof account.currencyCode === 'string' ? account.currencyCode : null,
    cardId: mapping.cardId,
  };
}

function billFields(record: PluggyRecord) {
  const financeCharges = Array.isArray(record.financeCharges)
    ? record.financeCharges
        .map((charge) => {
          if (!charge || typeof charge !== 'object' || Array.isArray(charge))
            return null;
          const row = charge as Record<string, unknown>;
          return {
            id: typeof row.id === 'string' ? row.id : null,
            type: typeof row.type === 'string' ? row.type : null,
            amount: typeof row.amount === 'number' ? row.amount : null,
            currencyCode:
              typeof row.currencyCode === 'string' ? row.currencyCode : null,
          };
        })
        .filter((charge) => charge !== null)
    : [];
  const payments = Array.isArray(record.payments)
    ? record.payments
        .map((payment) => {
          if (!payment || typeof payment !== 'object' || Array.isArray(payment))
            return null;
          const row = payment as Record<string, unknown>;
          return {
            id: typeof row.id === 'string' ? row.id : null,
            valueType: typeof row.valueType === 'string' ? row.valueType : null,
            paymentDate:
              typeof row.paymentDate === 'string' ? row.paymentDate : null,
            amount: typeof row.amount === 'number' ? row.amount : null,
            currencyCode:
              typeof row.currencyCode === 'string' ? row.currencyCode : null,
          };
        })
        .filter((payment) => payment !== null)
    : [];
  return {
    id: record.id,
    dueDate: typeof record.dueDate === 'string' ? record.dueDate : null,
    billClosingDate:
      typeof record.billClosingDate === 'string'
        ? record.billClosingDate
        : null,
    totalAmount:
      typeof record.totalAmount === 'number' ? record.totalAmount : null,
    totalAmountCurrencyCode:
      typeof record.totalAmountCurrencyCode === 'string'
        ? record.totalAmountCurrencyCode
        : null,
    minimumPaymentAmount:
      typeof record.minimumPaymentAmount === 'number'
        ? record.minimumPaymentAmount
        : null,
    allowsInstallments:
      typeof record.allowsInstallments === 'boolean'
        ? record.allowsInstallments
        : null,
    financeCharges,
    payments,
  };
}

function transactionCardFields(record: PluggyRecord) {
  const metadata = record.creditCardMetadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {
      installmentNumber: null,
      totalInstallments: null,
      totalAmount: null,
      purchaseDate: null,
    };
  }
  const card = metadata as Record<string, unknown>;
  return {
    installmentNumber:
      typeof card.installmentNumber === 'number'
        ? card.installmentNumber
        : null,
    totalInstallments:
      typeof card.totalInstallments === 'number'
        ? card.totalInstallments
        : null,
    totalAmount: typeof card.totalAmount === 'number' ? card.totalAmount : null,
    purchaseDate:
      typeof card.purchaseDate === 'string' ? card.purchaseDate : null,
  };
}

function transactionPreviewKey(
  record: PluggyRecord,
  transaction: ReturnType<typeof normalizePluggyTransaction>,
) {
  return JSON.stringify([
    transaction.date,
    transaction.description,
    transaction.signedAmount,
    transaction.currency,
    transaction.status,
    transaction.billId,
    typeof record.operationType === 'string' ? record.operationType : null,
    transactionCardFields(record),
  ]);
}

export async function getPluggyProviderPreview(userId: string) {
  const configuredItemId = assertProviderAccess(userId);
  const existingItem = await prisma.openFinanceProviderItem.findUnique({
    where: { providerItemId: configuredItemId },
    select: {
      userId: true,
      pausedAt: true,
      lastAttemptAt: true,
      lastSyncedAt: true,
      lastError: true,
      consentExpiresAt: true,
      consentCheckCompletedAt: true,
      connectionRevision: true,
    },
  });
  if (existingItem && existingItem.userId !== userId) {
    throw conflict('Este item já está vinculado a outro usuário');
  }
  if (existingItem?.pausedAt) throw conflict(PAUSED_MESSAGE);
  if (
    existingItem &&
    providerSyncDisposition(
      existingItem.lastAttemptAt,
      existingItem.lastSyncedAt,
      existingItem.lastError,
      new Date(),
      existingItem.consentCheckCompletedAt,
    ) === 'in_progress'
  ) {
    throw conflict(SYNC_IN_PROGRESS_MESSAGE);
  }
  const expectedVersion = existingItem
    ? {
        lastAttemptAt: existingItem.lastAttemptAt,
        connectionRevision: existingItem.connectionRevision,
      }
    : null;
  let client: ReturnType<typeof pluggyClientFromEnv>;
  try {
    client = getProviderClient();
  } catch {
    throw serviceUnavailable('Configuração server-side do Pluggy indisponível');
  }

  let snapshot: Awaited<ReturnType<typeof client.getSnapshot>>;
  try {
    snapshot = await client.getSnapshot({
      knownConsentExpiresAt: existingItem?.consentExpiresAt?.toISOString(),
      shouldContinue: () =>
        isProviderConnectionVersionCurrent(
          userId,
          configuredItemId,
          expectedVersion,
        ),
    });
  } catch (error) {
    if (error instanceof PluggyRequestCancelledError) {
      throw conflict(PREVIEW_INVALIDATED_MESSAGE);
    }
    await recordProviderFailure(
      userId,
      configuredItemId,
      error,
      expectedVersion,
    );
    throw serviceUnavailable(
      'Não foi possível consultar o provedor Open Finance',
    );
  }
  if (snapshot.itemId !== configuredItemId) {
    throw serviceUnavailable(
      'Item do provedor Open Finance não corresponde à configuração',
    );
  }
  try {
    return await createPluggyProviderPreview(
      userId,
      snapshot,
      prisma,
      expectedVersion,
    );
  } catch (error) {
    if (error instanceof ProviderSyncAttemptLostError) {
      throw conflict(PREVIEW_INVALIDATED_MESSAGE);
    }
    throw error;
  }
}

export async function createPluggyProviderPreview(
  userId: string,
  snapshot: PluggySnapshot,
  database: typeof prisma = prisma,
  expectedVersion?: ProviderConnectionVersion | null,
) {
  const expenses = await database.expense.findMany({
    where: {
      userId,
      OR: [
        { providerImportKey: { not: null } },
        { frequency: 'unica', archivedAt: null, voidedAt: null },
      ],
    },
    select: {
      id: true,
      amount: true,
      occurredAt: true,
      cardId: true,
      frequency: true,
      archivedAt: true,
      voidedAt: true,
      providerImportKey: true,
      isInvoice: true,
      splits: { select: { id: true } },
    },
  });
  const entries = await database.entry.findMany({
    where: {
      userId,
      OR: [
        { providerImportKey: { not: null } },
        { frequency: 'unica', archivedAt: null },
      ],
    },
    select: {
      id: true,
      amount: true,
      date: true,
      frequency: true,
      archivedAt: true,
      providerImportKey: true,
    },
  });
  const existing: ExistingLedgerRecord[] = [
    ...expenses.map((expense) => ({
      id: expense.id,
      kind: 'expense' as const,
      amountCents: centsOf(expense.amount),
      date: expense.occurredAt ? dayKeyOfDate(expense.occurredAt) : '',
      frequency: expense.frequency,
      cardId: expense.cardId,
      providerImportKey: expense.providerImportKey,
      isInvoice: expense.isInvoice,
      hasPaymentSplits: expense.splits.length > 0,
      archivedAt: expense.archivedAt?.toISOString() ?? null,
      voidedAt: expense.voidedAt?.toISOString() ?? null,
    })),
    ...entries.map((entry) => ({
      id: entry.id,
      kind: 'entry' as const,
      amountCents: centsOf(entry.amount),
      date: entry.date ? dayKeyOfDate(entry.date) : '',
      frequency: entry.frequency,
      cardId: null,
      providerImportKey: entry.providerImportKey,
      archivedAt: entry.archivedAt?.toISOString() ?? null,
    })),
  ];

  const syncedAt = new Date();
  const expectedAttemptAt = expectedVersion?.lastAttemptAt;
  const syncRecordedAt = expectedAttemptAt
    ? new Date(Math.max(syncedAt.getTime(), expectedAttemptAt.getTime() + 1))
    : syncedAt;
  const consentExpired = providerConsentExpired(snapshot.item);
  const accountMappings = new Map<string, PluggyAccountMap>();
  let evaluatedTransactions: EvaluatedProviderTransaction[] = [];
  try {
    await database.$transaction(async (tx) => {
      // Matching timestamps distinguish a completed read from an active
      // reservation without changing the provider's checkedAt value.
      const state = {
        ...(!consentExpired ? { lastSyncedAt: syncRecordedAt } : {}),
        lastAttemptAt: syncRecordedAt,
        lastError: null,
        consentCheckCompletedAt: consentExpired ? syncRecordedAt : null,
        ...itemFields(snapshot.item),
        ...(!consentExpired
          ? { billsUnavailable: Boolean(snapshot.billsUnavailable?.length) }
          : {}),
      };
      // Writing first locks the row, so a pause or disconnect either already
      // shows in the result or waits for this commit and then overwrites it.
      if (expectedVersion !== undefined) {
        if (expectedVersion === null) {
          const item = await tx.openFinanceProviderItem.createMany({
            data: {
              userId,
              providerItemId: snapshot.itemId,
              connectionRevision: 0,
              ...state,
            },
            skipDuplicates: true,
          });
          if (item.count !== 1) throw new ProviderSyncAttemptLostError();
        } else {
          const item = await tx.openFinanceProviderItem.updateMany({
            where: {
              providerItemId: snapshot.itemId,
              userId,
              pausedAt: null,
              connectionRevision: expectedVersion.connectionRevision,
              lastAttemptAt: expectedVersion.lastAttemptAt,
            },
            data: state,
          });
          if (item.count !== 1) throw new ProviderSyncAttemptLostError();
        }
      } else {
        const item = await tx.openFinanceProviderItem.upsert({
          where: { providerItemId: snapshot.itemId },
          create: {
            userId,
            providerItemId: snapshot.itemId,
            ...state,
          },
          update: state,
          select: { userId: true, pausedAt: true },
        });
        // Throwing rolls the write back.
        if (item.userId !== userId) {
          throw conflict('Este item já está vinculado a outro usuário');
        }
        if (item.pausedAt) throw conflict(PAUSED_MESSAGE);
      }
      for (const account of snapshot.accounts) {
        const mapping = await tx.openFinanceProviderAccount.upsert({
          where: {
            providerItemId_providerAccountId: {
              providerItemId: snapshot.itemId,
              providerAccountId: account.id,
            },
          },
          create: {
            userId,
            providerItemId: snapshot.itemId,
            providerAccountId: account.id,
            accountType: account.type,
          },
          update: { accountType: account.type },
          select: {
            userId: true,
            providerItemId: true,
            providerAccountId: true,
            accountType: true,
            cardId: true,
          },
        });
        if (mapping.userId !== userId) {
          throw conflict(
            'Esta conta do provedor já está vinculada a outro usuário',
          );
        }
        accountMappings.set(account.id, mapping);
      }

      const consolidatedTransactions = new Map<
        string,
        {
          accountId: string;
          record: PluggyRecord;
          transaction: ReturnType<typeof normalizePluggyTransaction>;
          previewKey: string;
          hasConflictingData: boolean;
        }
      >();
      for (const { accountId, records } of snapshot.transactions) {
        const mapping = accountMappings.get(accountId);
        if (!mapping) continue;
        for (const record of records) {
          const transaction = normalizePluggyTransaction(
            snapshot.itemId,
            accountId,
            record,
          );
          const previewKey = transactionPreviewKey(record, transaction);
          const current = consolidatedTransactions.get(
            transaction.providerImportKey,
          );
          if (!current) {
            consolidatedTransactions.set(transaction.providerImportKey, {
              accountId,
              record,
              transaction,
              previewKey,
              hasConflictingData: false,
            });
            continue;
          }

          const hasConflictingData =
            current.hasConflictingData || current.previewKey !== previewKey;
          if (previewKey < current.previewKey) {
            consolidatedTransactions.set(transaction.providerImportKey, {
              accountId,
              record,
              transaction,
              previewKey,
              hasConflictingData,
            });
          } else if (hasConflictingData && !current.hasConflictingData) {
            consolidatedTransactions.set(transaction.providerImportKey, {
              ...current,
              hasConflictingData: true,
            });
          }
        }
      }

      evaluatedTransactions = [...consolidatedTransactions.values()].map(
        ({ accountId, record, transaction, hasConflictingData }) => {
          const mapping = accountMappings.get(accountId);
          if (!mapping)
            throw serviceUnavailable('Conta do provedor incompleta');
          const decision = hasConflictingData
            ? { status: 'review' as const, candidates: [] }
            : mapping.accountType === 'BANK' || mapping.accountType === 'CREDIT'
              ? reconcileProviderTransaction(transaction, {
                  accountType: mapping.accountType,
                  cardId: mapping.cardId,
                  existing,
                })
              : { status: 'review' as const, candidates: [] };
          return { accountId, record, transaction, decision };
        },
      );
      const auditRows = evaluatedTransactions.map(
        ({ accountId, record, transaction, decision }) => {
          const candidate =
            decision.candidates.length === 1 ? decision.candidates[0] : null;
          return {
            id: `open_finance_${createHash('sha256')
              .update(
                JSON.stringify([
                  userId,
                  snapshot.itemId,
                  accountId,
                  transaction.providerImportKey,
                  transaction.fingerprint,
                  decision.status,
                  decision.candidates.map(({ kind, id }) => [kind, id]),
                ]),
              )
              .digest('hex')}`,
            userId,
            providerItemId: snapshot.itemId,
            providerAccountId: accountId,
            providerTransactionId: record.id,
            providerImportKey: transaction.providerImportKey,
            providerFingerprint: transaction.fingerprint,
            action: decision.status,
            ledgerKind: candidate?.kind ?? null,
            ledgerId: candidate?.id ?? null,
          };
        },
      );
      if (auditRows.length > 0) {
        await tx.openFinanceImportAudit.createMany({
          data: auditRows,
          skipDuplicates: true,
        });
      }
      if (!consentExpired) {
        await tx.openFinanceProviderItem.update({
          where: { providerItemId: snapshot.itemId },
          data: {
            pendingCount: evaluatedTransactions.filter(({ decision }) =>
              ['new', 'review_match', 'needs_card'].includes(decision.status),
            ).length,
          },
        });
      }
    });
  } catch (error) {
    if (
      error instanceof AppError ||
      error instanceof ProviderSyncAttemptLostError
    ) {
      throw error;
    }
    throw serviceUnavailable(
      'Não foi possível registrar a prévia Open Finance',
    );
  }

  const accounts = snapshot.accounts.map((account) => {
    const mapping = accountMappings.get(account.id);
    if (!mapping) throw serviceUnavailable('Conta do provedor incompleta');
    return accountFields(account, mapping);
  });
  const transactions = evaluatedTransactions.map(
    ({ accountId, record, transaction, decision }) => {
      return {
        id: record.id,
        accountId,
        date: transaction.date,
        description: transaction.description,
        amount: transaction.signedAmount,
        currencyCode: transaction.currency,
        status: transaction.status,
        billId: transaction.billId,
        operationType:
          typeof record.operationType === 'string'
            ? record.operationType
            : null,
        ...transactionCardFields(record),
        providerImportKey: transaction.providerImportKey,
        fingerprint: transaction.fingerprint,
        reconciliation: decision.status,
        candidates: decision.candidates,
      };
    },
  );

  return {
    provider: 'pluggy',
    providerItemId: snapshot.itemId,
    syncedAt: syncedAt.toISOString(),
    accounts,
    transactions,
    bills: snapshot.bills.map(({ accountId, records }) => ({
      accountId,
      records: records.map(billFields),
    })),
  };
}

export async function mapPluggyAccountToCard(
  userId: string,
  providerAccountId: string,
  cardId: unknown,
) {
  const providerItemId = assertProviderAccess(userId);
  if (cardId !== null && (typeof cardId !== 'string' || !cardId.trim())) {
    throw badRequest('Cartão inválido');
  }

  const mapping = await prisma.openFinanceProviderAccount.findUnique({
    where: {
      providerItemId_providerAccountId: { providerItemId, providerAccountId },
    },
  });
  if (!mapping || mapping.userId !== userId) {
    throw notFound('Conta do provedor não encontrada');
  }
  if (mapping.accountType !== 'CREDIT' && cardId !== null) {
    throw badRequest(
      'Somente contas de cartão podem ser vinculadas a um cartão',
    );
  }
  if (typeof cardId === 'string') {
    const card = await prisma.card.findFirst({
      where: { id: cardId, userId },
      select: { id: true },
    });
    if (!card) throw badRequest('Cartão não encontrado');
  }

  await prisma.$transaction([
    prisma.openFinanceProviderAccount.update({
      where: { id: mapping.id },
      data: { cardId },
    }),
    prisma.openFinanceImportAudit.create({
      data: {
        userId,
        providerItemId,
        providerAccountId,
        providerImportKey: `account:${providerAccountId}`,
        action: cardId === null ? 'card_unmapped' : 'card_mapped',
      },
    }),
  ]);
  return { providerAccountId, cardId };
}
