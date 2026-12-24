import { conflict, notFound } from '@/http/errors';
import { dayKeyInSaoPaulo } from '@/lib/civil-date';
import {
  isOpenFinanceProviderEnabled,
  isOpenFinanceProviderOwner,
  pluggyClientFromEnv,
  PluggyRequestCancelledError,
  type PluggySnapshot,
} from '@/lib/pluggy-adapter';
import { prisma } from '@/lib/prisma';
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';
import {
  createPluggyProviderPreview,
  isPendingReview,
  isProviderConnectionVersionCurrent,
  type ProviderConnectionVersion,
  providerConsentExpired,
  providerFailureOf,
  ProviderSyncAttemptLostError,
  providerSyncDisposition,
  recordProviderFailure,
} from '@/services/open-finance-provider';

// Re-reads a week so movements posted late or changed by the bank show up.
const OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;

export function shouldSkipProviderSync(
  lastAttemptAt: Date | null | undefined,
  lastSyncedAt: Date | null | undefined,
  lastError: string | null | undefined,
  now: Date,
  consentCheckCompletedAt?: Date | null,
) {
  return (
    providerSyncDisposition(
      lastAttemptAt,
      lastSyncedAt,
      lastError,
      now,
      consentCheckCompletedAt,
    ) !== null
  );
}

function configuredItemId(userId: string) {
  if (!isOpenFinanceProviderEnabled() || !isOpenFinanceProviderOwner(userId)) {
    return null;
  }
  return process.env.PLUGGY_ITEM_ID?.trim() || null;
}

/** The caller's item row, or null when the caller cannot use this connection. */
async function ownItem(userId: string) {
  const providerItemId = configuredItemId(userId);
  if (!providerItemId) return null;
  const item = await prisma.openFinanceProviderItem.findUnique({
    where: { providerItemId },
  });
  if (item && item.userId !== userId) return null;
  return { providerItemId, item };
}

export async function getProviderConnection(userId: string) {
  const own = await ownItem(userId);
  if (!own) return { available: false as const };
  const { item } = own;
  return {
    available: true as const,
    paused: Boolean(item?.pausedAt),
    lastSyncedAt: item?.lastSyncedAt?.toISOString() ?? null,
    lastAttemptAt: item?.lastAttemptAt?.toISOString() ?? null,
    lastError: item?.lastError ?? null,
    itemStatus: item?.itemStatus ?? null,
    hasResourcesPendingAuthorization:
      item?.resourcesPendingAuthorization ?? null,
    consentExpiresAt: item?.consentExpiresAt?.toISOString() ?? null,
    consentCheckedAt: item?.consentCheckedAt?.toISOString() ?? null,
    consentExpired: Boolean(
      item?.consentExpiresAt && item.consentExpiresAt.getTime() < Date.now(),
    ),
    billsUnavailable: item?.billsUnavailable ?? false,
    pendingCount: item?.pendingCount ?? 0,
  };
}

async function writeConnection(
  userId: string,
  action: 'paused' | 'resumed' | 'disconnected',
) {
  const own = await ownItem(userId);
  if (!own) throw notFound('Conexão Open Finance não encontrada');
  const { providerItemId } = own;
  const data = {
    pausedAt: action === 'resumed' ? null : new Date(),
    ...(action === 'resumed'
      ? { lastAttemptAt: null, consentCheckCompletedAt: null }
      : {}),
    ...(action === 'disconnected'
      ? {
          lastSyncedAt: null,
          lastAttemptAt: null,
          lastError: null,
          itemStatus: null,
          resourcesPendingAuthorization: null,
          consentExpiresAt: null,
          consentCheckedAt: null,
          consentCheckCompletedAt: null,
          billsUnavailable: false,
          pendingCount: 0,
        }
      : {}),
  };
  // Same lock order as the preview and the import: user first, then the item.
  await withUserWriteLockTransaction(userId, async (tx) => {
    const saved = await tx.openFinanceProviderItem.upsert({
      where: { providerItemId },
      create: { userId, providerItemId, ...data, connectionRevision: 1 },
      update: { ...data, connectionRevision: { increment: 1 } },
    });
    if (saved.userId !== userId) {
      throw conflict('Este item já está vinculado a outro usuário');
    }
    // Removal forgets accounts and card links; ledger and audit stay.
    if (action === 'disconnected') {
      await tx.openFinanceProviderAccount.deleteMany({
        where: { userId, providerItemId },
      });
    }
    await tx.openFinanceImportAudit.create({
      data: {
        userId,
        providerItemId,
        providerImportKey: 'connection',
        action,
      },
    });
  });
  return getProviderConnection(userId);
}

export function setProviderPaused(userId: string, paused: boolean) {
  return writeConnection(userId, paused ? 'paused' : 'resumed');
}

export function removeProviderConnection(userId: string) {
  return writeConnection(userId, 'disconnected');
}

async function reserveProviderSync(
  userId: string,
  providerItemId: string,
  observedVersion: ProviderConnectionVersion,
  createItem: boolean,
) {
  if (createItem) {
    await prisma.openFinanceProviderItem.createMany({
      data: { userId, providerItemId },
      skipDuplicates: true,
    });
  }

  const attemptAt = new Date(
    Math.max(Date.now(), (observedVersion.lastAttemptAt?.getTime() ?? -1) + 1),
  );
  const reserved = await prisma.openFinanceProviderItem.updateMany({
    where: {
      providerItemId,
      userId,
      pausedAt: null,
      lastAttemptAt: observedVersion.lastAttemptAt,
      connectionRevision: observedVersion.connectionRevision,
    },
    data: {
      lastAttemptAt: attemptAt,
      lastError: null,
      consentCheckCompletedAt: null,
    },
  });
  if (reserved.count === 1) {
    return {
      status: 'reserved' as const,
      attemptAt,
      connectionRevision: observedVersion.connectionRevision,
    };
  }

  const current = await prisma.openFinanceProviderItem.findUnique({
    where: { providerItemId },
    select: {
      userId: true,
      pausedAt: true,
      lastAttemptAt: true,
      lastSyncedAt: true,
      lastError: true,
      consentCheckCompletedAt: true,
    },
  });
  if (!current || current.userId !== userId) {
    return { status: 'unavailable' as const };
  }
  if (current.pausedAt) return { status: 'paused' as const };
  if (current.lastError) {
    return { status: 'failed' as const, reason: current.lastError };
  }
  const disposition = providerSyncDisposition(
    current.lastAttemptAt,
    current.lastSyncedAt,
    current.lastError,
    new Date(),
    current.consentCheckCompletedAt,
  );
  return disposition
    ? { status: disposition }
    : { status: 'failed' as const, reason: 'unavailable' as const };
}

async function releaseProviderSyncReservation(
  userId: string,
  providerItemId: string,
  expectedVersion: ProviderConnectionVersion,
) {
  try {
    await prisma.openFinanceProviderItem.updateMany({
      where: {
        providerItemId,
        userId,
        pausedAt: null,
        connectionRevision: expectedVersion.connectionRevision,
        lastAttemptAt: expectedVersion.lastAttemptAt,
      },
      data: { lastAttemptAt: null },
    });
  } catch {
    // Preserve the provider failure response if persistence is still unavailable.
  }
}

/**
 * Daily read of the provider: records status and suggestions, never writes the
 * ledger. Importing stays a reviewed, row by row action.
 */
export async function syncProviderConnection(
  userId: string,
  fetchSnapshot: (
    since?: string,
    shouldContinue?: () => boolean | Promise<boolean>,
    knownConsentExpiresAt?: string,
  ) => Promise<PluggySnapshot> = (
    since,
    shouldContinue,
    knownConsentExpiresAt,
  ) =>
    pluggyClientFromEnv().getSnapshot({
      since,
      shouldContinue,
      knownConsentExpiresAt,
    }),
) {
  const own = await ownItem(userId);
  if (!own) return { status: 'unavailable' as const };
  const { providerItemId, item } = own;
  if (item?.pausedAt) return { status: 'paused' as const };
  const existingSync = providerSyncDisposition(
    item?.lastAttemptAt,
    item?.lastSyncedAt,
    item?.lastError,
    new Date(),
    item?.consentCheckCompletedAt,
  );
  if (existingSync) return { status: existingSync };

  const reservation = await reserveProviderSync(
    userId,
    providerItemId,
    {
      lastAttemptAt: item?.lastAttemptAt ?? null,
      connectionRevision: item?.connectionRevision ?? 0,
    },
    !item,
  );
  if (reservation.status !== 'reserved') return reservation;
  const expectedVersion = {
    lastAttemptAt: reservation.attemptAt,
    connectionRevision: reservation.connectionRevision,
  };
  const shouldContinue = () =>
    isProviderConnectionVersionCurrent(userId, providerItemId, expectedVersion);

  try {
    const snapshot = await fetchSnapshot(
      item?.lastSyncedAt
        ? dayKeyInSaoPaulo(new Date(item.lastSyncedAt.getTime() - OVERLAP_MS))
        : undefined,
      shouldContinue,
      item?.consentExpiresAt?.toISOString(),
    );
    if (snapshot.itemId !== providerItemId) {
      throw new Error('Unexpected provider item');
    }
    const preview = await createPluggyProviderPreview(
      userId,
      snapshot,
      prisma,
      expectedVersion,
    );
    const pendingCount = providerConsentExpired(snapshot.item)
      ? (item?.pendingCount ?? 0)
      : preview.transactions.filter(({ reconciliation }) =>
          isPendingReview(reconciliation),
        ).length;
    return { status: 'synced' as const, pendingCount };
  } catch (error) {
    if (error instanceof ProviderSyncAttemptLostError) {
      return { status: 'fresh' as const };
    }
    if (error instanceof PluggyRequestCancelledError) {
      await releaseProviderSyncReservation(
        userId,
        providerItemId,
        expectedVersion,
      );
      return { status: 'fresh' as const };
    }
    const failureRecord = await recordProviderFailure(
      userId,
      providerItemId,
      error,
      expectedVersion,
    );
    if (failureRecord === 'stale') return { status: 'fresh' as const };
    if (failureRecord === 'persistence_error') {
      await releaseProviderSyncReservation(
        userId,
        providerItemId,
        expectedVersion,
      );
    }
    return { status: 'failed' as const, reason: providerFailureOf(error) };
  }
}
