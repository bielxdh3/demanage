/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { AppError } from '@/http/errors';
import { comparePassword, hashPassword } from '@/lib/auth';
import { createAuthEmailToken } from '@/lib/auth-email-token';
import { hashRecoveryCode } from '@/lib/recovery-code';
import { prisma } from '@/lib/prisma';

import { changePassword } from './auth';
import { resetPasswordWithEmail, verifyEmailToken } from './email-auth';

test('email confirmation consumes one expiring hash and issues recovery once', async () => {
  const email = `email-verify-${randomUUID()}@example.invalid`;
  const user = await prisma.user.create({
    data: {
      name: 'Email verification test',
      email,
      emailVerificationPending: true,
    },
  });
  const token = createAuthEmailToken('EMAIL_VERIFICATION');

  try {
    await prisma.authEmailToken.create({
      data: {
        userId: user.id,
        purpose: 'EMAIL_VERIFICATION',
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      },
    });

    const stored = await prisma.authEmailToken.findUniqueOrThrow({
      where: { tokenHash: token.tokenHash },
    });
    assert.notEqual(stored.tokenHash, token.token);

    const verified = await verifyEmailToken(
      token.token,
      'UpdatedPassword123!',
    );
    assert.equal(verified.user.emailVerificationPending, false);
    assert.equal(verified.user.passwordHash !== null, true);
    assert.equal(
      await comparePassword('UpdatedPassword123!', verified.user.passwordHash),
      true,
    );
    assert.ok(verified.recoveryCode);
    assert.equal(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
        .recoveryCodeHash,
      hashRecoveryCode(verified.recoveryCode),
    );
    assert.equal(
      await prisma.authEmailToken.count({ where: { userId: user.id } }),
      0,
    );
    await assert.rejects(
      verifyEmailToken(token.token, 'AnotherPassword123!'),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.status, 400);
        return true;
      },
    );
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});

test('an expired email token cannot confirm an account or reset its password', async () => {
  const email = `email-expired-${randomUUID()}@example.invalid`;
  const user = await prisma.user.create({
    data: {
      name: 'Expired email token',
      email,
      passwordHash: await hashPassword('OriginalPassword123!'),
      emailVerificationPending: true,
    },
  });
  const verifyToken = createAuthEmailToken('EMAIL_VERIFICATION');
  const resetToken = createAuthEmailToken('PASSWORD_RESET');

  try {
    await prisma.authEmailToken.createMany({
      data: [
        {
          userId: user.id,
          purpose: 'EMAIL_VERIFICATION',
          tokenHash: verifyToken.tokenHash,
          expiresAt: new Date(Date.now() - 1_000),
        },
        {
          userId: user.id,
          purpose: 'PASSWORD_RESET',
          tokenHash: resetToken.tokenHash,
          expiresAt: new Date(Date.now() - 1_000),
        },
      ],
    });

    await assert.rejects(
      verifyEmailToken(verifyToken.token, 'UpdatedPassword123!'),
    );
    await assert.rejects(
      resetPasswordWithEmail(resetToken.token, 'UpdatedPassword123!'),
    );

    const unchanged = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    assert.equal(unchanged.emailVerificationPending, true);
    assert.equal(unchanged.sessionVersion, user.sessionVersion);
    assert.equal(
      await comparePassword('OriginalPassword123!', unchanged.passwordHash),
      true,
    );
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});

test('email reset is one-use and revokes sessions, trusted devices and OAuth grants', async () => {
  const email = `email-reset-${randomUUID()}@example.invalid`;
  const recoveryCode = '23456-789AB-CDEFG-HJKLM';
  const user = await prisma.user.create({
    data: {
      name: 'Email reset test',
      email,
      passwordHash: await hashPassword('OriginalPassword123!'),
      recoveryCodeHash: hashRecoveryCode(recoveryCode),
    },
  });
  const token = createAuthEmailToken('PASSWORD_RESET');
  const grantId = `grant-${randomUUID()}`;
  const accessTokenId = `access-${randomUUID()}`;
  const refreshTokenId = `refresh-${randomUUID()}`;

  try {
    await prisma.authEmailToken.create({
      data: {
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      },
    });
    const device = await prisma.trustedLoginDevice.create({
      data: {
        userId: user.id,
        label: 'Browser test',
        secretHash: 'a'.repeat(64),
        credentialVersion: user.trustedDeviceVersion,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.oAuthConnection.create({
      data: {
        userId: user.id,
        clientId: `client-${randomUUID()}`,
        clientName: 'Test client',
        grantId,
        scopes: 'finance:read',
      },
    });
    await prisma.oAuthArtifact.createMany({
      data: [
        { model: 'Grant', id: grantId, payload: { accountId: user.id } },
        {
          model: 'AccessToken',
          id: accessTokenId,
          grantId,
          payload: { grantId },
        },
        {
          model: 'RefreshToken',
          id: refreshTokenId,
          grantId,
          payload: { grantId },
        },
      ],
    });

    const result = await resetPasswordWithEmail(
      token.token,
      'UpdatedPassword123!',
    );
    const updated = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });

    assert.equal(result.user.sessionVersion, user.sessionVersion + 1);
    assert.equal(updated.trustedDeviceVersion, user.trustedDeviceVersion + 1);
    assert.equal(
      await comparePassword('UpdatedPassword123!', updated.passwordHash),
      true,
    );
    assert.equal(updated.recoveryCodeHash, hashRecoveryCode(result.recoveryCode));
    assert.ok(
      (await prisma.trustedLoginDevice.findUniqueOrThrow({
        where: { id: device.id },
      })).revokedAt,
    );
    assert.equal(
      await prisma.oAuthConnection.count({
        where: { userId: user.id, revokedAt: null },
      }),
      0,
    );
    assert.equal(
      await prisma.oAuthArtifact.count({ where: { grantId } }),
      0,
    );
    assert.equal(
      await prisma.authEmailToken.count({ where: { userId: user.id } }),
      0,
    );
    await assert.rejects(
      resetPasswordWithEmail(token.token, 'AnotherPassword123!'),
    );
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});

test('password change requires the current password and revokes other credentials', async () => {
  const email = `password-change-${randomUUID()}@example.invalid`;
  const currentPassword = 'OriginalPassword123!';
  const recoveryCode = '23456-789AB-CDEFG-HJKLM';
  const user = await prisma.user.create({
    data: {
      name: 'Password change test',
      email,
      passwordHash: await hashPassword(currentPassword),
      recoveryCodeHash: hashRecoveryCode(recoveryCode),
    },
  });
  const token = createAuthEmailToken('PASSWORD_RESET');
  const grantId = `grant-${randomUUID()}`;

  try {
    await prisma.authEmailToken.create({
      data: {
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      },
    });
    const device = await prisma.trustedLoginDevice.create({
      data: {
        userId: user.id,
        label: 'Browser test',
        secretHash: 'b'.repeat(64),
        credentialVersion: user.trustedDeviceVersion,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.oAuthConnection.create({
      data: {
        userId: user.id,
        clientId: `client-${randomUUID()}`,
        clientName: 'Test client',
        grantId,
        scopes: 'finance:read',
      },
    });

    await assert.rejects(
      changePassword(user.id, 'WrongPassword123!', 'UpdatedPassword123!'),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.status, 403);
        return true;
      },
    );
    assert.equal(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
        .sessionVersion,
      user.sessionVersion,
    );

    const updated = await changePassword(
      user.id,
      currentPassword,
      'UpdatedPassword123!',
    );
    assert.equal(updated.sessionVersion, user.sessionVersion + 1);
    assert.equal(updated.recoveryCodeHash, hashRecoveryCode(recoveryCode));
    assert.equal(
      await comparePassword('UpdatedPassword123!', updated.passwordHash),
      true,
    );
    assert.ok(
      (await prisma.trustedLoginDevice.findUniqueOrThrow({
        where: { id: device.id },
      })).revokedAt,
    );
    assert.equal(
      await prisma.oAuthConnection.count({
        where: { userId: user.id, revokedAt: null },
      }),
      0,
    );
    assert.equal(
      await prisma.authEmailToken.count({ where: { userId: user.id } }),
      0,
      'a previously issued reset link must not survive a password change',
    );
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});
