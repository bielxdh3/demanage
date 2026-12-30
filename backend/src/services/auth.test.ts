/* eslint-disable simple-import-sort/imports -- db-env must initialize before Prisma imports. */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { comparePassword } from '@/lib/auth';
import { hashRecoveryCode } from '@/lib/recovery-code';

import {
  deleteAccountInTransaction,
  parseDeleteAccount,
  recoverPassword,
  recoverPasswordWithSession,
} from './auth';

const initialCode = '23456-789AB-CDEFG-HJKLM';
const email = 'recovery-test@example.invalid';

function recoveryStore(waitForBothReads = false) {
  const state = {
    recoveryCodeHash: hashRecoveryCode(initialCode),
    passwordHash: 'old-password-hash',
    sessionVersion: 0,
    activeGrants: new Set(['grant-a', 'grant-b']),
    deletedGrants: new Set<string>(),
  };
  let reads = 0;
  let releaseReads: () => void = () => {};
  const bothRead = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });

  type Write = {
    passwordHash: string;
    recoveryCodeHash: string;
    sessionVersion: { increment: number };
  };
  const apply = (data: Write) => {
    state.passwordHash = data.passwordHash;
    state.recoveryCodeHash = data.recoveryCodeHash;
    state.sessionVersion += data.sessionVersion.increment;
  };

  const findUnique = async ({ where }: { where: { email: string } }) => {
    if (where.email !== email) return null;
    const snapshot = {
      id: 'test-user',
      recoveryCodeHash: state.recoveryCodeHash,
      sessionVersion: state.sessionVersion,
    };
    if (waitForBothReads) {
      reads += 1;
      if (reads === 2) releaseReads();
      await bothRead;
    }
    return snapshot;
  };
  const updateMany = async ({
    where,
    data,
  }: {
    where: { id: string; recoveryCodeHash: string; sessionVersion: number };
    data: Write;
  }) => {
    if (
      where.id !== 'test-user' ||
      where.recoveryCodeHash !== state.recoveryCodeHash ||
      where.sessionVersion !== state.sessionVersion
    ) {
      return { count: 0 };
    }
    apply(data);
    return { count: 1 };
  };
  const store = {
    user: { findUnique },
    async $transaction(operation: (tx: unknown) => Promise<unknown>) {
      return operation({
        user: { updateMany },
        oAuthConnection: {
          async findMany() {
            return [...state.activeGrants].map((grantId) => ({ grantId }));
          },
          async updateMany() {
            state.activeGrants.clear();
            return { count: 2 };
          },
        },
        oAuthArtifact: {
          async deleteMany({
            where,
          }: {
            where: { OR: [{ grantId: { in: string[] } }] };
          }) {
            for (const grantId of where.OR[0].grantId.in)
              state.deletedGrants.add(grantId);
            return { count: state.deletedGrants.size };
          },
        },
        trustedLoginDevice: {
          async updateMany() {
            return { count: 0 };
          },
        },
        authEmailToken: {
          async deleteMany() {
            return { count: 0 };
          },
        },
      });
    },
  } as unknown as NonNullable<Parameters<typeof recoverPassword>[1]>;

  return { state, store };
}

test('simultaneous recovery requests consume a code exactly once', async () => {
  const { state, store } = recoveryStore(true);
  const results = await Promise.allSettled([
    recoverPassword(
      { email, recoveryCode: initialCode, newPassword: 'ValidPassword123!' },
      store,
    ),
    recoverPassword(
      { email, recoveryCode: initialCode, newPassword: 'OtherPassword123!' },
      store,
    ),
  ]);

  const winners = results.filter((result) => result.status === 'fulfilled');
  const losers = results.filter((result) => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const rejected = losers[0] as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof AppError);
  assert.equal(rejected.reason.status, 401);
  assert.equal(
    rejected.reason.message,
    'E-mail ou código de recuperação inválidos',
  );
  assert.equal(state.sessionVersion, 1);
  assert.equal(state.activeGrants.size, 0);
  assert.deepEqual([...state.deletedGrants].sort(), ['grant-a', 'grant-b']);
  assert.equal(
    state.recoveryCodeHash,
    hashRecoveryCode((winners[0] as PromiseFulfilledResult<string>).value),
  );
});

test('a recovery code is rejected on sequential reuse', async () => {
  const { state, store } = recoveryStore();
  const input = {
    email,
    recoveryCode: initialCode,
    newPassword: 'ValidPassword123!',
  };
  await recoverPassword(input, store);
  await assert.rejects(recoverPassword(input, store), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 401);
    return true;
  });
  assert.equal(state.sessionVersion, 1);
  assert.equal(state.activeGrants.size, 0);
});

test('valid recovery rotates the code and revokes previous sessions', async () => {
  const { state, store } = recoveryStore();
  const nextCode = await recoverPassword(
    { email, recoveryCode: initialCode, newPassword: 'ValidPassword123!' },
    store,
  );
  assert.notEqual(hashRecoveryCode(nextCode), hashRecoveryCode(initialCode));
  assert.equal(state.recoveryCodeHash, hashRecoveryCode(nextCode));
  assert.equal(
    await comparePassword('ValidPassword123!', state.passwordHash),
    true,
  );
  assert.equal(state.sessionVersion, 1);
  assert.equal(state.activeGrants.size, 0);
});

test('account deletion requires the confirmation phrase and preserves an optional local password', () => {
  assert.equal(parseDeleteAccount({ confirmation: 'EXCLUIR' }), undefined);
  assert.equal(
    parseDeleteAccount({
      confirmation: ' excluir ',
      currentPassword: 'LocalPassword123!',
    }),
    'LocalPassword123!',
  );

  for (const confirmation of [undefined, '', 'APAGAR', 42]) {
    assert.throws(
      () => parseDeleteAccount({ confirmation }),
      (error: unknown) => error instanceof AppError && error.status === 400,
    );
  }
});

test('recovery from a passwordless Virki account keeps the verified identity linked', async () => {
  const state = {
    id: 'passwordless-user',
    email: 'passwordless@example.invalid',
    name: 'Passwordless user',
    passwordHash: null as string | null,
    recoveryCodeHash: hashRecoveryCode(initialCode),
    recoveryCodeCreatedAt: null as Date | null,
    sessionVersion: 2,
    trustedDeviceVersion: 0,
    virkiIssuer: 'https://virki.test' as string | null,
    virkiSubject: 'verified-subject' as string | null,
    virkiIdp: 'google' as string | null,
  };
  const tx = {
    user: {
      async updateMany({
        where,
        data,
      }: {
        where: { id: string; recoveryCodeHash: string; sessionVersion: number };
        data: Record<string, unknown>;
      }) {
        if (
          where.id !== state.id ||
          where.recoveryCodeHash !== state.recoveryCodeHash ||
          where.sessionVersion !== state.sessionVersion
        )
          return { count: 0 };
        state.passwordHash = data.passwordHash as string;
        state.recoveryCodeHash = data.recoveryCodeHash as string;
        state.recoveryCodeCreatedAt = data.recoveryCodeCreatedAt as Date;
        state.sessionVersion += (
          data.sessionVersion as { increment: number }
        ).increment;
        if ('virkiIssuer' in data)
          state.virkiIssuer = data.virkiIssuer as string | null;
        if ('virkiSubject' in data)
          state.virkiSubject = data.virkiSubject as string | null;
        if ('virkiIdp' in data)
          state.virkiIdp = data.virkiIdp as string | null;
        return { count: 1 };
      },
    },
    trustedLoginDevice: {
      async updateMany() {
        return { count: 0 };
      },
    },
    oAuthConnection: {
      async findMany() {
        return [];
      },
      async updateMany() {
        return { count: 0 };
      },
    },
    oAuthArtifact: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    authEmailToken: {
      async deleteMany() {
        return { count: 0 };
      },
    },
  };
  const database = {
    user: {
      async findUnique() {
        return { ...state };
      },
    },
    async $transaction(operation: (value: unknown) => Promise<unknown>) {
      return operation(tx);
    },
  } as unknown as NonNullable<Parameters<typeof recoverPasswordWithSession>[1]>;

  const result = await recoverPasswordWithSession(
    {
      email: state.email,
      recoveryCode: initialCode,
      newPassword: 'RecoveredPassword123!',
    },
    database,
  );

  assert.equal(
    state.passwordHash &&
      (await comparePassword('RecoveredPassword123!', state.passwordHash)),
    true,
  );
  assert.equal(state.virkiIssuer, 'https://virki.test');
  assert.equal(state.virkiSubject, 'verified-subject');
  assert.equal(state.virkiIdp, 'google');
  assert.equal(result.user.virkiIssuer, 'https://virki.test');
});

test('an authenticated passwordless account can be deleted without a nonexistent local password', async () => {
  let deleted = false;
  const tx = {
    user: {
      async findUnique() {
        return { passwordHash: null, sessionVersion: 3 };
      },
      async updateMany() {
        return { count: 1 };
      },
      async delete() {
        deleted = true;
        return {};
      },
    },
    oAuthConnection: {
      async findMany() {
        return [];
      },
    },
    oAuthArtifact: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    piggyTransaction: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    assetTransaction: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    entryReceipt: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    salaryVersion: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    salaryHold: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    expensePayment: {
      async deleteMany() {
        return { count: 0 };
      },
    },
    expenseSplit: {
      async deleteMany() {
        return { count: 0 };
      },
    },
  } as unknown as Parameters<typeof deleteAccountInTransaction>[2];

  await assert.rejects(
    deleteAccountInTransaction('passwordless-user', '', tx),
    (error: unknown) =>
      error instanceof AppError &&
      error.status === 403 &&
      error.code === 'VIRKI_REAUTH_REQUIRED',
  );
  assert.equal(deleted, false);

  await deleteAccountInTransaction(
    'passwordless-user',
    '',
    tx,
    Math.floor(Date.now() / 1000),
  );

  assert.equal(deleted, true);
});

test('a local account still needs its current password before deletion', async () => {
  const tx = {
    user: {
      async findUnique() {
        return {
          passwordHash: 'existing-local-password-hash',
          sessionVersion: 3,
        };
      },
    },
  } as unknown as Parameters<typeof deleteAccountInTransaction>[2];

  await assert.rejects(
    deleteAccountInTransaction('local-user', undefined, tx),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 403);
      return true;
    },
  );
});
