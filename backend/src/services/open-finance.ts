import { Prisma } from '@/generated/prisma/client';
import { badRequest, conflict, serviceUnavailable } from '@/http/errors';
import {
  type FakePluggySnapshot,
  getFakePluggySnapshot,
} from '@/lib/fake-pluggy';
import {
  decryptFakePluggyCredentials,
  encryptFakePluggyCredentials,
  type FakePluggyCredentials,
  parseFakePluggyCredentials,
} from '@/lib/open-finance-credentials';
import { prisma } from '@/lib/prisma';

export type OpenFinanceState = {
  enabled: boolean;
  configured: boolean;
  syncedAt: string | null;
  snapshot: FakePluggySnapshot | null;
};

function emptyState(enabled: boolean): OpenFinanceState {
  return { enabled, configured: false, syncedAt: null, snapshot: null };
}

export function isOpenFinanceLocalDemoEnabled() {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED === 'true'
  );
}

export async function getOpenFinanceState(
  userId: string,
): Promise<OpenFinanceState> {
  if (!isOpenFinanceLocalDemoEnabled()) return emptyState(false);

  const connection = await prisma.openFinanceConnection.findUnique({
    where: { userId },
    select: { snapshot: true, syncedAt: true },
  });
  if (!connection) return emptyState(true);

  return {
    enabled: true,
    configured: true,
    syncedAt: connection.syncedAt?.toISOString() ?? null,
    snapshot: (connection.snapshot as FakePluggySnapshot | null) ?? null,
  };
}

export async function saveFakePluggyCredentials(
  userId: string,
  input: unknown,
): Promise<OpenFinanceState> {
  if (!isOpenFinanceLocalDemoEnabled()) {
    throw serviceUnavailable(
      'A demonstração Open Finance local está desativada',
    );
  }

  let credentials: FakePluggyCredentials;
  try {
    credentials = parseFakePluggyCredentials(input);
  } catch {
    throw badRequest('Use somente chaves sintéticas locais');
  }

  let credentialsCiphertext: string;
  try {
    credentialsCiphertext = encryptFakePluggyCredentials(userId, credentials);
  } catch {
    throw serviceUnavailable(
      'A chave de cifragem da demonstração local está ausente ou inválida',
    );
  }

  await prisma.openFinanceConnection.upsert({
    where: { userId },
    create: { userId, credentialsCiphertext },
    update: {
      credentialsCiphertext,
      snapshot: Prisma.DbNull,
      syncedAt: null,
    },
  });
  return getOpenFinanceState(userId);
}

export async function syncFakePluggy(
  userId: string,
): Promise<OpenFinanceState> {
  if (!isOpenFinanceLocalDemoEnabled()) {
    throw serviceUnavailable(
      'A demonstração Open Finance local está desativada',
    );
  }

  const connection = await prisma.openFinanceConnection.findUnique({
    where: { userId },
  });
  if (!connection) {
    throw conflict('Configure as chaves sintéticas antes de sincronizar');
  }

  let snapshot: FakePluggySnapshot;
  try {
    const credentials = decryptFakePluggyCredentials(
      userId,
      connection.credentialsCiphertext,
    );
    snapshot = getFakePluggySnapshot(credentials);
  } catch {
    throw serviceUnavailable(
      'Não foi possível verificar as chaves locais; salve-as novamente',
    );
  }

  const syncedAt = new Date();
  await prisma.openFinanceConnection.update({
    where: { userId },
    data: {
      snapshot: snapshot as Prisma.InputJsonValue,
      syncedAt,
    },
  });

  return {
    enabled: true,
    configured: true,
    syncedAt: syncedAt.toISOString(),
    snapshot,
  };
}

export async function disconnectOpenFinance(
  userId: string,
): Promise<OpenFinanceState> {
  await prisma.openFinanceConnection.deleteMany({ where: { userId } });
  return getOpenFinanceState(userId);
}
