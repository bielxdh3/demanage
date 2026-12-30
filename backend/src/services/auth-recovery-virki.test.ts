/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { hashRecoveryCode } from '@/lib/recovery-code';

import { recoverPasswordWithSession } from './auth';

// Quem vinculou a própria Virki com uma senha roubada não pode sobreviver à recuperação.
test('password recovery removes the linked Virki identity', async () => {
  const recoveryCode = '23456-789AB-CDEFG-HJKLM';
  let written: Record<string, unknown> | undefined;
  const user = {
    id: 'recover-virki',
    passwordHash: 'existing-local-password-hash',
    sessionVersion: 0,
    recoveryCodeHash: hashRecoveryCode(recoveryCode),
    virkiIssuer: 'https://virki.test',
    virkiSubject: 'verified-subject',
    virkiIdp: 'google',
  };
  const database = {
    user: { findUnique: async () => user },
    $transaction: (work: (tx: unknown) => Promise<unknown>) =>
      work({
        user: {
          updateMany: async ({ data }: { data: Record<string, unknown> }) => {
            written = data;
            return { count: 1 };
          },
        },
        trustedLoginDevice: { updateMany: async () => ({ count: 0 }) },
        oAuthConnection: {
          findMany: async () => [],
          updateMany: async () => ({ count: 0 }),
        },
        authEmailToken: { deleteMany: async () => ({ count: 0 }) },
      }),
  } as unknown as NonNullable<Parameters<typeof recoverPasswordWithSession>[1]>;

  await recoverPasswordWithSession(
    {
      email: 'recover@example.invalid',
      recoveryCode,
      newPassword: 'NewPassword123!',
    },
    database,
  );

  assert.equal(written?.virkiIssuer, null);
  assert.equal(written?.virkiSubject, null);
  assert.equal(written?.virkiIdp, null);
});
