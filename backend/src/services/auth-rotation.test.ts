/* eslint-disable simple-import-sort/imports -- db-env must initialize before Prisma imports. */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { comparePassword, hashPassword } from '@/lib/auth';
import { hashRecoveryCode } from '@/lib/recovery-code';

import { recoverPassword, rotateRecoveryCodeInTransaction } from './auth';

const initialCode = '23456-789AB-CDEFG-HJKLM';
const email = 'rotate-race@example.invalid';
const userId = 'rotate-race-user';
const originalPassword = 'ValidOldPassword123!';
const resetPassword = 'ValidResetPassword123!';

type State = {
  passwordHash: string | null;
  recoveryCodeHash: string | null;
  recoveryCodeCreatedAt: Date | null;
  sessionVersion: number;
};

type Conditions = {
  id: string;
  passwordHash?: string | null;
  recoveryCodeHash?: string | null;
  sessionVersion?: number;
};

type Changes = {
  passwordHash?: string | null;
  recoveryCodeHash?: string;
  recoveryCodeCreatedAt?: Date;
  sessionVersion?: { increment: number };
};

function applyConditionalUpdate(
  state: State,
  where: Conditions,
  data: Changes,
) {
  if (
    where.id !== userId ||
    (where.passwordHash !== undefined &&
      where.passwordHash !== state.passwordHash) ||
    (where.recoveryCodeHash !== undefined &&
      where.recoveryCodeHash !== state.recoveryCodeHash) ||
    (where.sessionVersion !== undefined &&
      where.sessionVersion !== state.sessionVersion)
  ) {
    return { count: 0 };
  }
  if (data.passwordHash !== undefined) state.passwordHash = data.passwordHash;
  if (data.recoveryCodeHash !== undefined)
    state.recoveryCodeHash = data.recoveryCodeHash;
  if (data.recoveryCodeCreatedAt !== undefined)
    state.recoveryCodeCreatedAt = data.recoveryCodeCreatedAt;
  if (data.sessionVersion !== undefined)
    state.sessionVersion += data.sessionVersion.increment;
  return { count: 1 };
}

test('S01: password recovery wins after rotation reads old credentials; rotation must not publish', async () => {
  const state: State = {
    passwordHash: await hashPassword(originalPassword),
    recoveryCodeHash: hashRecoveryCode(initialCode),
    recoveryCodeCreatedAt: new Date('2026-10-01T12:00:00.000Z'),
    sessionVersion: 7,
  };
  let resumeRotation = () => {};
  const rotationCanContinue = new Promise<void>((resolve) => {
    resumeRotation = resolve;
  });
  let rotationHasRead = () => {};
  const rotationRead = new Promise<void>((resolve) => {
    rotationHasRead = resolve;
  });

  const rotatingStore = {
    async findUnique() {
      const snapshot = { id: userId, ...state };
      rotationHasRead();
      await rotationCanContinue;
      return snapshot;
    },
    async updateMany({ where, data }: { where: Conditions; data: Changes }) {
      return applyConditionalUpdate(state, where, data);
    },
  } as unknown as Parameters<typeof rotateRecoveryCodeInTransaction>[2];

  const recoveringStore = {
    user: {
      async findUnique() {
        return { id: userId, email, ...state };
      },
    },
    async $transaction(
      run: (tx: {
        user: {
          updateMany: (args: {
            where: Conditions;
            data: Changes;
          }) => Promise<{ count: number }>;
        };
        oAuthConnection: {
          findMany: () => Promise<{ grantId: string }[]>;
          updateMany: () => Promise<{ count: number }>;
        };
        oAuthArtifact: { deleteMany: () => Promise<{ count: number }> };
        trustedLoginDevice: { updateMany: () => Promise<{ count: number }> };
        authEmailToken: { deleteMany: () => Promise<{ count: number }> };
      }) => Promise<unknown>,
    ) {
      return run({
        user: {
          async updateMany({ where, data }) {
            return applyConditionalUpdate(state, where, data);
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

  const pendingRotation = rotateRecoveryCodeInTransaction(
    userId,
    originalPassword,
    rotatingStore,
  );
  try {
    await rotationRead;
    const nextRecoveryCode = await recoverPassword(
      {
        email,
        recoveryCode: initialCode,
        newPassword: resetPassword,
      },
      recoveringStore,
    );
    const timestampAfterRecovery = state.recoveryCodeCreatedAt;
    resumeRotation();

    await assert.rejects(pendingRotation, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 401);
      assert.equal(error.message, 'Senha atual inválida');
      return true;
    });
    assert.equal(state.sessionVersion, 8);
    assert.equal(state.recoveryCodeHash, hashRecoveryCode(nextRecoveryCode));
    assert.equal(state.recoveryCodeCreatedAt, timestampAfterRecovery);
    assert.equal(
      await comparePassword(resetPassword, state.passwordHash),
      true,
    );
    assert.equal(
      await comparePassword(originalPassword, state.passwordHash),
      false,
    );
  } finally {
    resumeRotation();
  }
});

test('S01: each changed credential/version independently rejects stale rotation CAS', async () => {
  for (const changed of [
    'passwordHash',
    'sessionVersion',
    'recoveryCodeHash',
  ] as const) {
    const state: State = {
      passwordHash: await hashPassword(originalPassword),
      recoveryCodeHash: hashRecoveryCode(initialCode),
      recoveryCodeCreatedAt: new Date('2026-10-01T12:00:00.000Z'),
      sessionVersion: 4,
    };
    let expectedAfterInterleaving: State | null = null;
    const store = {
      async findUnique() {
        const snapshot = { id: userId, ...state };
        if (changed === 'passwordHash')
          state.passwordHash = await hashPassword('OtherPassword123!');
        if (changed === 'sessionVersion') state.sessionVersion += 1;
        if (changed === 'recoveryCodeHash')
          state.recoveryCodeHash = hashRecoveryCode('BCDEF-23456-789AB-CDEFG');
        expectedAfterInterleaving = { ...state };
        return snapshot;
      },
      async updateMany({ where, data }: { where: Conditions; data: Changes }) {
        return applyConditionalUpdate(state, where, data);
      },
    } as unknown as Parameters<typeof rotateRecoveryCodeInTransaction>[2];
    await assert.rejects(
      rotateRecoveryCodeInTransaction(userId, originalPassword, store),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.status, 401);
        return true;
      },
      `rotation should reject a changed ${changed}`,
    );
    assert.deepEqual(
      state,
      expectedAfterInterleaving,
      `failed rotation mutated ${changed}`,
    );
  }
});

test('S01: valid current password rotates exactly once without revoking the session', async () => {
  const state: State = {
    passwordHash: await hashPassword(originalPassword),
    recoveryCodeHash: hashRecoveryCode(initialCode),
    recoveryCodeCreatedAt: null,
    sessionVersion: 10,
  };
  const store = {
    async findUnique() {
      return { id: userId, ...state };
    },
    async updateMany({ where, data }: { where: Conditions; data: Changes }) {
      return applyConditionalUpdate(state, where, data);
    },
  } as unknown as Parameters<typeof rotateRecoveryCodeInTransaction>[2];
  const code = await rotateRecoveryCodeInTransaction(
    userId,
    originalPassword,
    store,
  );
  assert.notEqual(code, initialCode);
  assert.equal(state.recoveryCodeHash, hashRecoveryCode(code));
  assert.equal(state.sessionVersion, 10);
  assert.ok(state.recoveryCodeCreatedAt instanceof Date);
});

test('passwordless Virki accounts can create a recovery code from their authenticated session', async () => {
  const state: State = {
    passwordHash: null,
    recoveryCodeHash: null,
    recoveryCodeCreatedAt: null,
    sessionVersion: 10,
  };
  const store = {
    async findUnique() {
      return { id: userId, ...state };
    },
    async updateMany({ where, data }: { where: Conditions; data: Changes }) {
      return applyConditionalUpdate(state, where, data);
    },
  } as unknown as Parameters<typeof rotateRecoveryCodeInTransaction>[2];

  // A week-old session cookie is not enough: a recent Virki login is required.
  for (const virkiAuthAt of [undefined, Math.floor(Date.now() / 1000) - 3600]) {
    await assert.rejects(
      rotateRecoveryCodeInTransaction(userId, '', store, virkiAuthAt),
      (error: unknown) =>
        error instanceof AppError &&
        error.status === 403 &&
        error.code === 'VIRKI_REAUTH_REQUIRED',
    );
  }
  assert.equal(state.recoveryCodeHash, null);

  const code = await rotateRecoveryCodeInTransaction(
    userId,
    '',
    store,
    Math.floor(Date.now() / 1000),
  );

  assert.match(code, /^[A-Z0-9-]+$/);
  assert.equal(state.passwordHash, null);
  assert.equal(state.recoveryCodeHash, hashRecoveryCode(code));
  assert.equal(state.sessionVersion, 10);
  assert.ok(state.recoveryCodeCreatedAt instanceof Date);
});

test('local accounts still require their current password to rotate a recovery code', async () => {
  let updated = false;
  const store = {
    async findUnique() {
      return {
        passwordHash: 'existing-local-password-hash',
        recoveryCodeHash: hashRecoveryCode(initialCode),
        sessionVersion: 10,
      };
    },
    async updateMany() {
      updated = true;
      return { count: 1 };
    },
  } as unknown as Parameters<typeof rotateRecoveryCodeInTransaction>[2];

  await assert.rejects(
    rotateRecoveryCodeInTransaction(userId, undefined, store),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 401);
      return true;
    },
  );
  assert.equal(updated, false);
});
