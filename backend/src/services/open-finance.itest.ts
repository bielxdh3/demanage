import '@/test-support/require-disposable-database';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '@/app';
import { AUTH_COOKIE_NAME, signAuthToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

const syntheticCredentials = {
  clientId: 'fake_client_12345678',
  clientSecret: 'fake_secret_87654321',
};

test('local fake Pluggy state is private, redacted, repeatable, and separate from the ledger', async () => {
  const previousFlag = process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED;
  const previousKey = process.env.OPEN_FINANCE_ENCRYPTION_KEY;
  process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED = 'true';
  process.env.OPEN_FINANCE_ENCRYPTION_KEY = 'c3'.repeat(32);

  const createdUserIds: string[] = [];
  let server: ReturnType<ReturnType<typeof createApp>['listen']> | undefined;
  const originalLog = console.log;
  const originalError = console.error;
  const logLines: string[] = [];
  const collectLog = (...values: unknown[]) => {
    logLines.push(values.map(String).join(' '));
  };
  console.log = collectLog;
  console.error = collectLog;

  try {
    const owner = await prisma.user.create({
      data: {
        name: 'Synthetic Open Finance owner',
        email: `open-finance-owner-${randomUUID()}@example.invalid`,
        passwordHash: 'test-only-not-a-login-hash',
      },
    });
    createdUserIds.push(owner.id);
    const other = await prisma.user.create({
      data: {
        name: 'Synthetic Open Finance other',
        email: `open-finance-other-${randomUUID()}@example.invalid`,
        passwordHash: 'test-only-not-a-login-hash',
      },
    });
    createdUserIds.push(other.id);

    await prisma.entry.create({
      data: {
        userId: owner.id,
        name: 'Synthetic ledger income',
        amount: 20,
        type: 'outro',
        frequency: 'unica',
      },
    });
    await prisma.expense.create({
      data: {
        userId: owner.id,
        name: 'Synthetic ledger expense',
        amount: 10,
        category: 'outro',
        frequency: 'unica',
      },
    });
    const ledgerBefore = {
      entries: await prisma.entry.count({ where: { userId: owner.id } }),
      expenses: await prisma.expense.count({ where: { userId: owner.id } }),
    };

    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    const ownerCookie = `${AUTH_COOKIE_NAME}=${signAuthToken(owner.id, owner.sessionVersion)}`;
    const otherCookie = `${AUTH_COOKIE_NAME}=${signAuthToken(other.id, other.sessionVersion)}`;
    const request = async (
      path: string,
      cookie?: string,
      method = 'GET',
      body?: unknown,
    ) => {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          Origin: 'http://localhost:5180',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        data: (await response.json()) as unknown,
      };
    };

    assert.equal((await request('/open-finance')).status, 401);
    const initial = await request('/open-finance', ownerCookie);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data, {
      enabled: true,
      configured: false,
      syncedAt: null,
      snapshot: null,
    });

    const invalid = await request(
      '/open-finance/credentials',
      ownerCookie,
      'PUT',
      {
        clientId: 'real-looking-client-id',
        clientSecret: 'real-looking-client-secret',
      },
    );
    assert.equal(invalid.status, 400);

    const saved = await request(
      '/open-finance/credentials',
      ownerCookie,
      'PUT',
      syntheticCredentials,
    );
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data, {
      enabled: true,
      configured: true,
      syncedAt: null,
      snapshot: null,
    });
    assert.doesNotMatch(JSON.stringify(saved.data), /fake_(client|secret)_/);

    const otherState = await request('/open-finance', otherCookie);
    assert.equal(otherState.status, 200);
    assert.equal(
      (otherState.data as { configured: boolean }).configured,
      false,
    );
    assert.equal(
      (await request('/open-finance/sync', otherCookie, 'POST', {})).status,
      409,
    );

    const firstSync = await request(
      '/open-finance/sync',
      ownerCookie,
      'POST',
      {},
    );
    assert.equal(firstSync.status, 200);
    const snapshot = (
      firstSync.data as {
        snapshot: {
          provider: string;
          accounts: unknown[];
          transactions: unknown[];
          bills: unknown[];
        };
      }
    ).snapshot;
    assert.equal(snapshot.provider, 'fake-pluggy-local');
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(snapshot.transactions.length, 3);
    assert.equal(snapshot.bills.length, 1);
    assert.doesNotMatch(
      JSON.stringify(firstSync.data),
      /fake_(client|secret)_/,
    );

    const secondSync = await request(
      '/open-finance/sync',
      ownerCookie,
      'POST',
      {},
    );
    assert.equal(secondSync.status, 200);
    assert.deepEqual(
      (secondSync.data as { snapshot: unknown }).snapshot,
      snapshot,
    );
    const savedRows = await prisma.$queryRaw<
      Array<{ credentialsCiphertext: string }>
    >`
      SELECT "credentialsCiphertext"
      FROM "OpenFinanceConnection"
      WHERE "userId" = ${owner.id}
    `;
    assert.equal(savedRows.length, 1);
    assert.doesNotMatch(
      savedRows[0]?.credentialsCiphertext ?? '',
      /fake_(client|secret)_/,
    );

    process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED = 'false';
    const disabled = await request('/open-finance', ownerCookie);
    assert.deepEqual(disabled.data, {
      enabled: false,
      configured: false,
      syncedAt: null,
      snapshot: null,
    });
    assert.equal(
      (
        await request(
          '/open-finance/credentials',
          otherCookie,
          'PUT',
          syntheticCredentials,
        )
      ).status,
      503,
    );

    const disconnected = await request(
      '/open-finance/credentials',
      ownerCookie,
      'DELETE',
    );
    assert.equal(disconnected.status, 200);
    assert.deepEqual(disconnected.data, {
      enabled: false,
      configured: false,
      syncedAt: null,
      snapshot: null,
    });

    assert.deepEqual(
      {
        entries: await prisma.entry.count({ where: { userId: owner.id } }),
        expenses: await prisma.expense.count({ where: { userId: owner.id } }),
      },
      ledgerBefore,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(logLines.join('\n'), /fake_(client|secret)_/);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (previousFlag === undefined)
      delete process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED;
    else process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED = previousFlag;
    if (previousKey === undefined)
      delete process.env.OPEN_FINANCE_ENCRYPTION_KEY;
    else process.env.OPEN_FINANCE_ENCRYPTION_KEY = previousKey;
  }
});
