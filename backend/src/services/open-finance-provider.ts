import { createHash } from 'node:crypto';

import type { Prisma } from '@/generated/prisma/client';
import {
  AppError,
  badRequest,
  conflict,
  notFound,
  serviceUnavailable,
} from '@/http/errors';
import { parseObligationVersions } from '@/lib/billing/obligation-versions';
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
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';
import { createEntry, parseCreateEntry } from '@/services/entries';
import { parseCreateExpense } from '@/services/expense-input';
import { createExpense } from '@/services/expenses';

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

// Keep the reviewed bank snapshot for row confirmations and decision refreshes.
const REVIEW_TTL_MS = 10 * 60 * 1000;
const reviewedSnapshots = new Map<
  string,
  {
    snapshot: PluggySnapshot;
    syncedAt: Date;
    expiresAt: number;
    queryGeneration: number;
    connectionRevision: number;
    /** The read time stored on the item, set once the preview is recorded. */
    recordedAt?: Date;
  }
>();
const snapshotQueryGenerations = new Map<string, number>();

let providerClient: ReturnType<typeof pluggyClientFromEnv> | null = null;

function getProviderClient() {
  // The client outlives a request, so it looks up fetch on each call.
  if (!providerClient) {
    providerClient = pluggyClientFromEnv(process.env, (input, init) =>
      fetch(input, init),
    );
  }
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

const SUPERSEDED_MESSAGE =
  'Uma leitura mais recente do banco substituiu esta prévia. Revise a importação';

/** Whether the item records a read newer than the one a snapshot came from. */
function hasNewerRead(
  item: {
    lastSyncedAt?: Date | null;
    consentCheckCompletedAt?: Date | null;
  },
  held: { syncedAt: Date; recordedAt?: Date },
) {
  const readAt = (held.recordedAt ?? held.syncedAt).getTime();
  return [item.lastSyncedAt, item.consentCheckCompletedAt].some(
    (at) => at && at.getTime() > readAt,
  );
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

/** Movements still waiting for the owner's decision. */
export function isPendingReview(status: string) {
  return [
    'new',
    'review_match',
    'review_possible_bill',
    'review_possible_duplicate',
    'needs_card',
  ].includes(status);
}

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
  database: typeof prisma = prisma,
) {
  const item = await database.openFinanceProviderItem.findUnique({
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
  database: typeof prisma = prisma,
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
      const created = await database.openFinanceProviderItem.createMany({
        data: { userId, providerItemId, connectionRevision: 0, ...data },
        skipDuplicates: true,
      });
      if (created.count === 1) return 'recorded';
    }
    // A read overtaken by a pause or disconnect leaves no trace on the item.
    const updated = await database.openFinanceProviderItem.updateMany({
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

export async function getPluggyProviderPreview(
  userId: string,
  refresh = false,
  database: typeof prisma = prisma,
) {
  const configuredItemId = assertProviderAccess(userId);
  const existingItem = await database.openFinanceProviderItem.findUnique({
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
  const connectionRevision = existingItem?.connectionRevision ?? 0;
  const reviewed = reviewedSnapshots.get(userId);
  const validReviewed =
    !refresh &&
    reviewed &&
    reviewed.expiresAt > Date.now() &&
    reviewed.snapshot.itemId === configuredItemId &&
    // A pause or disconnect since the query drops the held snapshot.
    reviewed.connectionRevision === connectionRevision &&
    !(existingItem && hasNewerRead(existingItem, reviewed))
      ? reviewed
      : undefined;
  let snapshot: PluggySnapshot;
  let syncedAt: Date;
  let snapshotQueryGeneration: number | undefined;
  let expectedVersion: ProviderConnectionVersion | null | undefined;
  if (validReviewed) {
    ({ snapshot, syncedAt } = validReviewed);
    snapshotQueryGeneration = validReviewed.queryGeneration;
  } else {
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
    const observed = existingItem
      ? {
          lastAttemptAt: existingItem.lastAttemptAt,
          connectionRevision: existingItem.connectionRevision,
        }
      : null;
    expectedVersion = observed;
    let client: ReturnType<typeof pluggyClientFromEnv>;
    try {
      client = getProviderClient();
    } catch {
      throw serviceUnavailable(
        'Configuração server-side do Pluggy indisponível',
      );
    }

    snapshotQueryGeneration = (snapshotQueryGenerations.get(userId) ?? 0) + 1;
    snapshotQueryGenerations.set(userId, snapshotQueryGeneration);
    try {
      snapshot = await client.getSnapshot({
        knownConsentExpiresAt: existingItem?.consentExpiresAt?.toISOString(),
        shouldContinue: () =>
          isProviderConnectionVersionCurrent(
            userId,
            configuredItemId,
            observed,
            database,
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
        observed,
        database,
      );
      throw serviceUnavailable(
        'Não foi possível consultar o provedor Open Finance',
      );
    }
    syncedAt = new Date();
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
      database,
      expectedVersion,
      {
        syncedAt,
        queryGeneration: snapshotQueryGeneration,
        connectionRevision,
        rebuild: Boolean(validReviewed),
        // A new read becomes reviewable in the same lock that records it.
        publish: validReviewed
          ? undefined
          : (recordedAt) => {
              reviewedSnapshots.set(userId, {
                snapshot,
                syncedAt,
                recordedAt,
                expiresAt: syncedAt.getTime() + REVIEW_TTL_MS,
                queryGeneration: snapshotQueryGeneration!,
                connectionRevision,
              });
            },
      },
    );
  } catch (error) {
    // A read that was not committed is never offered for confirmation.
    if (
      !validReviewed &&
      reviewedSnapshots.get(userId)?.queryGeneration === snapshotQueryGeneration
    ) {
      reviewedSnapshots.delete(userId);
    }
    if (error instanceof ProviderSyncAttemptLostError) {
      throw conflict(PREVIEW_INVALIDATED_MESSAGE);
    }
    throw error;
  }
}

export function getPluggyProviderStatus(userId: string) {
  return {
    available: Boolean(
      isOpenFinanceProviderEnabled() &&
      isOpenFinanceProviderOwner(userId) &&
      process.env.PLUGGY_ITEM_ID?.trim(),
    ),
  };
}

/** Ledger rows a provider movement can be matched against. */
async function loadLedger(
  database: Prisma.TransactionClient,
  userId: string,
): Promise<ExistingLedgerRecord[]> {
  const expenses = await database.expense.findMany({
    where: {
      userId,
      OR: [
        { providerImportKey: { not: null } },
        { frequency: 'unica', archivedAt: null, voidedAt: null },
        { frequency: { not: 'unica' }, archivedAt: null, voidedAt: null },
      ],
    },
    select: {
      id: true,
      name: true,
      amount: true,
      occurredAt: true,
      cardId: true,
      frequency: true,
      dueDay: true,
      startsAt: true,
      endsAt: true,
      createdAt: true,
      archivedAt: true,
      voidedAt: true,
      providerImportKey: true,
      providerFingerprint: true,
      isInvoice: true,
      splits: { select: { id: true, amount: true, cardId: true } },
      payments: { select: { month: true, amount: true, paidAt: true } },
      obligationVersions: {
        select: {
          id: true,
          expenseId: true,
          sequence: true,
          effectiveMonth: true,
          amount: true,
          cardId: true,
          splits: true,
          createdAt: true,
        },
        orderBy: { sequence: 'asc' },
      },
    },
  });
  const entries = await database.entry.findMany({
    where: {
      userId,
      OR: [
        { providerImportKey: { not: null } },
        { frequency: 'unica', archivedAt: null },
        { frequency: { not: 'unica' }, archivedAt: null },
      ],
    },
    select: {
      id: true,
      name: true,
      amount: true,
      date: true,
      frequency: true,
      archivedAt: true,
      providerImportKey: true,
      providerFingerprint: true,
      receipts: { select: { month: true, amount: true, receivedAt: true } },
    },
  });
  return [
    ...expenses.map((expense) => ({
      id: expense.id,
      kind: 'expense' as const,
      name: expense.name,
      amountCents: centsOf(expense.amount),
      date: expense.occurredAt ? dayKeyOfDate(expense.occurredAt) : '',
      frequency: expense.frequency,
      cardId: expense.cardId,
      dueDay: expense.dueDay,
      startsAt: expense.startsAt,
      endsAt: expense.endsAt,
      createdAt: expense.createdAt,
      providerImportKey: expense.providerImportKey,
      providerFingerprint: expense.providerFingerprint,
      // Keep single allocations to match historical charges to their card.
      splitParts:
        expense.splits.length > 0
          ? expense.splits.map(({ amount, cardId }) => ({
              amountCents: centsOf(amount),
              cardId,
            }))
          : [],
      splitVersions: parseObligationVersions(expense.obligationVersions).map(
        ({ effectiveMonth, sequence, amount, cardId, splits }) => ({
          effectiveMonth,
          sequence,
          // As in billing, a version without split rows charges its whole
          // amount to its card (or to cash when it has none).
          splitParts: (splits.length > 0 ? splits : [{ amount, cardId }]).map(
            (part) => ({
              amountCents: Math.round(Number(part.amount) * 100),
              cardId: part.cardId,
            }),
          ),
        }),
      ),
      payments: expense.payments.map(({ month, amount, paidAt }) => ({
        month,
        amountCents: centsOf(amount),
        paidAt,
      })),
      isInvoice: expense.isInvoice,
      hasPaymentSplits: expense.splits.length > 0,
      archivedAt: expense.archivedAt?.toISOString() ?? null,
      voidedAt: expense.voidedAt?.toISOString() ?? null,
    })),
    ...entries.map((entry) => {
      const receipt = entry.frequency === 'unica' ? entry.receipts[0] : null;
      return {
        id: entry.id,
        kind: 'entry' as const,
        name: entry.name,
        amountCents: centsOf(receipt?.amount ?? entry.amount),
        date: receipt
          ? dayKeyOfDate(receipt.receivedAt)
          : entry.date
            ? dayKeyOfDate(entry.date)
            : '',
        frequency: entry.frequency,
        cardId: null,
        providerImportKey: entry.providerImportKey,
        providerFingerprint: entry.providerFingerprint,
        receiptRecorded: entry.receipts.length > 0,
        receiptAmountsByMonth: entry.receipts.map(
          ({ month, amount, receivedAt }) => ({
            month,
            amountCents: centsOf(amount),
            receivedAt,
          }),
        ),
        archivedAt: entry.archivedAt?.toISOString() ?? null,
      };
    }),
  ];
}

function billAmountsOf(bills: PluggyRecord[]) {
  return bills.flatMap(({ totalAmount }) =>
    typeof totalAmount === 'number' ? [Math.round(totalAmount * 100)] : [],
  );
}

export async function createPluggyProviderPreview(
  userId: string,
  snapshot: PluggySnapshot,
  database: typeof prisma = prisma,
  expectedVersion?: ProviderConnectionVersion | null,
  /** A snapshot kept by the manual review, with its original query time. */
  held?: {
    syncedAt: Date;
    queryGeneration?: number;
    connectionRevision?: number;
    recordedAt?: Date;
    rebuild?: boolean;
    publish?: (recordedAt: Date) => void;
  },
) {
  const snapshotQueryGeneration = held?.queryGeneration;
  const syncedAt = held?.syncedAt ?? new Date();
  const expectedAttemptAt = expectedVersion?.lastAttemptAt;
  const syncRecordedAt = expectedAttemptAt
    ? new Date(Math.max(syncedAt.getTime(), expectedAttemptAt.getTime() + 1))
    : syncedAt;
  const consentExpired = providerConsentExpired(snapshot.item);
  const billAmountsCents = billAmountsOf(
    snapshot.bills.flatMap(({ records }) => records),
  );

  const accountMappings = new Map<string, PluggyAccountMap>();
  let evaluatedTransactions: EvaluatedProviderTransaction[] = [];
  try {
    await withUserWriteLockTransaction(
      userId,
      async (tx) => {
        if (
          held?.publish &&
          snapshotQueryGenerations.get(userId) !== snapshotQueryGeneration
        ) {
          throw conflict(
            'Uma consulta mais recente substituiu esta prévia. Revise a importação',
          );
        }
        const existing = await loadLedger(tx, userId);
        // A cached preview can finish after a newer query became current.
        const isCurrentSnapshot =
          !held?.rebuild ||
          snapshotQueryGeneration === undefined ||
          reviewedSnapshots.get(userId)?.queryGeneration ===
            snapshotQueryGeneration;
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
            // A held snapshot never rewrites what a later read recorded.
            update: held?.rebuild ? {} : state,
            select: {
              userId: true,
              pausedAt: true,
              lastSyncedAt: true,
              consentCheckCompletedAt: true,
              connectionRevision: true,
            },
          });
          // Throwing rolls the write back.
          if (item.userId !== userId) {
            throw conflict('Este item já está vinculado a outro usuário');
          }
          if (item.pausedAt) throw conflict(PAUSED_MESSAGE);
          if (
            held?.connectionRevision !== undefined &&
            (item.connectionRevision ?? 0) !== held.connectionRevision
          ) {
            throw conflict(PREVIEW_INVALIDATED_MESSAGE);
          }
          // A query still waiting to publish has already replaced the cache.
          if (held?.rebuild && isCurrentSnapshot && hasNewerRead(item, held)) {
            throw conflict(SUPERSEDED_MESSAGE);
          }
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
            update: isCurrentSnapshot ? { accountType: account.type } : {},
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

        const providerKeys = new Set(consolidatedTransactions.keys());
        evaluatedTransactions = [...consolidatedTransactions.values()].map(
          ({ accountId, record, transaction, hasConflictingData }) => {
            const mapping = accountMappings.get(accountId);
            if (!mapping)
              throw serviceUnavailable('Conta do provedor incompleta');
            const decision = hasConflictingData
              ? { status: 'review' as const, candidates: [] }
              : mapping.accountType === 'BANK' ||
                  mapping.accountType === 'CREDIT'
                ? reconcileProviderTransaction(transaction, {
                    accountType: mapping.accountType,
                    cardId: mapping.cardId,
                    existing,
                    billAmountsCents,
                    providerKeys,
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
        if (!consentExpired && isCurrentSnapshot) {
          await tx.openFinanceProviderItem.update({
            where: { providerItemId: snapshot.itemId },
            data: {
              pendingCount: evaluatedTransactions.filter(({ decision }) =>
                isPendingReview(decision.status),
              ).length,
            },
          });
        }
        held?.publish?.(syncRecordedAt);
      },
      {},
      database,
    );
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
        // The import decides again under the lock and needs the same input.
        ...('legacy' in transaction ? { legacy: transaction.legacy } : {}),
        reconciliation: decision.status,
        candidates: decision.candidates,
      };
    },
  );

  return {
    provider: 'pluggy',
    providerItemId: snapshot.itemId,
    syncedAt: syncedAt.toISOString(),
    // Nothing was read from the bank: the empty lists below mean only that.
    consentExpired,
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

  // Same lock as the import, so a confirmation never races a card change.
  await withUserWriteLockTransaction(userId, async (tx) => {
    await tx.openFinanceProviderAccount.update({
      where: { id: mapping.id },
      data: { cardId },
    });
    await tx.openFinanceImportAudit.create({
      data: {
        userId,
        providerItemId,
        providerAccountId,
        providerImportKey: `account:${providerAccountId}`,
        action: cardId === null ? 'card_unmapped' : 'card_mapped',
      },
    });
  });
  return { providerAccountId, cardId };
}

/** A candidate added or removed since the screen was drawn needs a new review. */
export function sameCandidatesAsShown(
  current: ReadonlyArray<{ id: string }>,
  candidateIds: unknown,
  reconciliation?: string,
) {
  // A tab opened before candidateIds existed sends only candidateId, which
  // names all it could show: one record at most, never a possible duplicate.
  if (
    candidateIds === undefined &&
    reconciliation !== undefined &&
    reconciliation !== 'review_possible_duplicate'
  )
    return current.length <= 1;
  if (!Array.isArray(candidateIds) || candidateIds.length !== current.length)
    return false;
  const shown = new Set<unknown>(candidateIds);
  return current.every(({ id }) => shown.has(id));
}

/**
 * Writes one reviewed movement to the ledger. The client names the movement and
 * the action it was shown; amount, date and account come from the provider
 * snapshot held by the server.
 */
export async function importPluggyTransaction(
  userId: string,
  input: Record<string, unknown>,
) {
  const configuredItemId = assertProviderAccess(userId);
  const {
    providerImportKey,
    fingerprint,
    reconciliation,
    candidateId,
    candidateIds,
    cardId,
  } = input;
  if (
    typeof providerImportKey !== 'string' ||
    typeof fingerprint !== 'string' ||
    (reconciliation !== 'new' &&
      reconciliation !== 'review_possible_bill' &&
      reconciliation !== 'review_possible_duplicate' &&
      reconciliation !== 'review_match') ||
    (candidateId !== null && typeof candidateId !== 'string') ||
    (cardId !== null && typeof cardId !== 'string')
  ) {
    throw badRequest('Movimentação inválida');
  }
  let reviewed = reviewedSnapshots.get(userId);
  if (
    !reviewed ||
    reviewed.expiresAt <= Date.now() ||
    reviewed.snapshot.itemId !== configuredItemId
  ) {
    await getPluggyProviderPreview(userId);
    reviewed = reviewedSnapshots.get(userId);
  }
  if (
    !reviewed ||
    reviewed.expiresAt <= Date.now() ||
    reviewed.snapshot.itemId !== configuredItemId
  ) {
    throw conflict('A movimentação mudou no banco. Revise a importação');
  }
  const reviewedForConfirmation = reviewed;
  const preview = await createPluggyProviderPreview(
    userId,
    reviewedForConfirmation.snapshot,
    prisma,
    undefined,
    { ...reviewedForConfirmation, rebuild: true },
  );
  const transaction = preview.transactions.find(
    (row) => row.providerImportKey === providerImportKey,
  );
  if (!transaction || transaction.fingerprint !== fingerprint) {
    throw conflict('A movimentação mudou no banco. Revise a importação');
  }
  if (transaction.reconciliation === 'duplicate') {
    return { result: 'already_imported' as const };
  }

  const provider = { providerImportKey, providerFingerprint: fingerprint };
  // The ledger write and its audit event commit together or not at all.
  const result = await withUserWriteLockTransaction(userId, async (tx) => {
    if (
      reviewedSnapshots.get(userId) !== reviewedForConfirmation ||
      reviewedForConfirmation.expiresAt <= Date.now()
    ) {
      throw conflict('A movimentação mudou no banco. Revise a importação');
    }
    // Pause and disconnect take the same user lock.
    const item = await tx.openFinanceProviderItem.findUnique({
      where: { providerItemId: preview.providerItemId },
      select: {
        pausedAt: true,
        connectionRevision: true,
        lastSyncedAt: true,
        consentCheckCompletedAt: true,
      },
    });
    if (
      !item ||
      item.pausedAt ||
      item.connectionRevision !== reviewedForConfirmation.connectionRevision
    ) {
      throw conflict(PREVIEW_INVALIDATED_MESSAGE);
    }
    // The daily sync records under this lock too.
    if (hasNewerRead(item, reviewedForConfirmation)) {
      throw conflict(SUPERSEDED_MESSAGE);
    }
    // Checked under the lock: a concurrent confirmation may have just won.
    const imported = {
      where: { userId, providerImportKey },
      select: { id: true },
    };
    if (
      (await tx.expense.findFirst(imported)) ||
      (await tx.entry.findFirst(imported))
    ) {
      return 'already_imported' as const;
    }

    // The preview was read before the lock: decide again on what is true now.
    const mapping = await tx.openFinanceProviderAccount.findUnique({
      where: {
        providerItemId_providerAccountId: {
          providerItemId: preview.providerItemId,
          providerAccountId: transaction.accountId,
        },
      },
    });
    if (
      !mapping ||
      (mapping.accountType !== 'BANK' && mapping.accountType !== 'CREDIT')
    ) {
      throw conflict('Conta do provedor não encontrada');
    }
    const current = reconcileProviderTransaction(
      {
        ...transaction,
        currency: transaction.currencyCode,
        direction: transaction.amount.startsWith('-') ? 'debit' : 'credit',
        signedAmount: transaction.amount,
      },
      {
        accountType: mapping.accountType,
        cardId: mapping.cardId,
        existing: await loadLedger(tx, userId),
        billAmountsCents: billAmountsOf(
          preview.bills.flatMap(({ records }) => records),
        ),
        providerKeys: new Set(
          preview.transactions.map((row) => row.providerImportKey),
        ),
      },
    );
    const candidate = current.candidates[0];
    // "review" from the preview also covers conflicting provider data.
    if (
      transaction.reconciliation !== reconciliation ||
      current.status !== reconciliation ||
      (candidate?.id ?? null) !== candidateId ||
      !sameCandidatesAsShown(
        current.candidates,
        candidateIds,
        reconciliation,
      ) ||
      mapping.cardId !== cardId
    ) {
      throw conflict('A conciliação mudou. Revise a importação');
    }

    let ledger: { kind: 'expense' | 'entry'; id: string };
    let action: 'imported' | 'linked';

    // Only a match links; a possible duplicate the user accepts is a new record.
    if (candidate && reconciliation === 'review_match') {
      await linkLedgerRecord(tx, userId, candidate, provider);
      ledger = candidate;
      action = 'linked';
    } else {
      const amount = Math.abs(Number(transaction.amount));
      const name = transaction.description?.trim().slice(0, 100) || 'Banco';
      const notes = 'Importado do banco';
      if (Number(transaction.amount) < 0) {
        const expense = await createExpense(
          userId,
          {
            ...parseCreateExpense({
              name,
              amount,
              category: 'outro',
              frequency: 'unica',
              notes,
              date: transaction.date,
              ...(mapping.accountType === 'CREDIT'
                ? { cardId: mapping.cardId }
                : {}),
            }),
            provider,
          },
          tx,
        );
        ledger = { kind: 'expense', id: expense.id };
      } else {
        const entry = await createEntry(
          userId,
          {
            ...parseCreateEntry({
              name,
              amount,
              type: 'outro',
              frequency: 'unica',
              notes,
              date: transaction.date,
            }),
            provider,
          },
          tx,
        );
        ledger = { kind: 'entry', id: entry.id };
      }
      action = 'imported';
    }

    await tx.openFinanceImportAudit.create({
      data: {
        userId,
        providerItemId: preview.providerItemId,
        providerAccountId: transaction.accountId,
        providerTransactionId: transaction.id,
        providerImportKey,
        providerFingerprint: fingerprint,
        action,
        ledgerKind: ledger.kind,
        ledgerId: ledger.id,
      },
    });
    return action;
  });
  return { result };
}

/** Marks an existing manual record as this provider movement; values stay untouched. */
async function linkLedgerRecord(
  tx: Prisma.TransactionClient,
  userId: string,
  candidate: { kind: 'expense' | 'entry'; id: string },
  provider: { providerImportKey: string; providerFingerprint: string },
) {
  const args = {
    where: { id: candidate.id, userId, providerImportKey: null },
    data: provider,
  };
  const { count } =
    candidate.kind === 'expense'
      ? await tx.expense.updateMany(args)
      : await tx.entry.updateMany(args);
  if (count !== 1) {
    throw conflict('O lançamento mudou. Revise a importação');
  }
}
