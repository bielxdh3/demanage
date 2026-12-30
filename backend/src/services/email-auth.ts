import { badRequest } from '@/http/errors';
import { hashPassword } from '@/lib/auth';
import { createAuthEmailToken, hashAuthEmailToken } from '@/lib/auth-email-token';
import { prisma } from '@/lib/prisma';
import { generateRecoveryCode, hashRecoveryCode } from '@/lib/recovery-code';
import {
  createAuthEmailLink,
  isAuthEmailEnabled,
  sendAuthEmail,
  type AuthEmailMessage,
} from '@/lib/smtp-mailer';
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';

import { assertValidNewPassword, rotatePasswordInTransaction } from './auth';

const INVALID_EMAIL_TOKEN_MESSAGE = 'Link inválido ou expirado';

type AuthEmailSender = (message: AuthEmailMessage) => Promise<void>;

function parseEmail(value: unknown) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw badRequest('E-mail inválido');
  }
  return email;
}

export function parseEmailRequest(body: Record<string, unknown>) {
  return { email: parseEmail(body.email) };
}

export function parseEmailToken(body: Record<string, unknown>) {
  const token = typeof body.token === 'string' ? body.token : '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
  }
  return token;
}

export function parseEmailFlowPassword(body: Record<string, unknown>) {
  const password = body.newPassword;
  if (typeof password !== 'string' || !password) {
    throw badRequest('Informe a nova senha');
  }
  assertValidNewPassword(password);
  return password;
}

async function deliverTokenEmail(
  userId: string,
  email: string,
  token: string,
  purpose: 'verification' | 'password-reset',
  sender: AuthEmailSender,
) {
  const verifying = purpose === 'verification';
  try {
    const path = verifying ? '/confirmar-email' : '/redefinir-senha';
    const link = createAuthEmailLink(path, token);
    const subject = verifying
      ? 'Confirme seu e-mail no deManage'
      : 'Redefina sua senha no deManage';
    const text = verifying
      ? `Para confirmar seu e-mail e escolher sua senha, abra este link:\n\n${link}\n\nSe você não pediu o cadastro, ignore esta mensagem; nenhuma senha será ativada sem a confirmação. O link expira em 24 horas.`
      : `Para redefinir sua senha, abra este link:\n\n${link}\n\nO link expira em 1 hora.`;
    await sender({ to: email, subject, text });
  } catch {
    console.warn('[security] auth_email_delivery_failed', {
      purpose,
      userId,
      at: new Date().toISOString(),
    });
  }
}

export async function sendVerificationEmail(
  userId: string,
  email: string,
  token: string,
  sender: AuthEmailSender = sendAuthEmail,
) {
  if (!isAuthEmailEnabled()) return;
  await deliverTokenEmail(userId, email, token, 'verification', sender);
}

export async function resendVerificationEmail(
  email: string,
  sender: AuthEmailSender = sendAuthEmail,
) {
  if (!isAuthEmailEnabled()) return;
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (!user) return;

  const issued = await withUserWriteLockTransaction(user.id, async (tx) => {
    const current = await tx.user.findUnique({
      where: { id: user.id },
      select: { email: true, emailVerificationPending: true },
    });
    if (!current?.emailVerificationPending) return null;

    const token = createAuthEmailToken('EMAIL_VERIFICATION');
    await tx.authEmailToken.deleteMany({
      where: { userId: user.id, purpose: 'EMAIL_VERIFICATION' },
    });
    await tx.authEmailToken.create({
      data: {
        userId: user.id,
        purpose: 'EMAIL_VERIFICATION',
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      },
    });
    return { email: current.email, token: token.token };
  });

  if (issued) {
    void deliverTokenEmail(
      user.id,
      issued.email,
      issued.token,
      'verification',
      sender,
    );
  }
}

export async function requestPasswordReset(
  email: string,
  sender: AuthEmailSender = sendAuthEmail,
) {
  if (!isAuthEmailEnabled()) return;
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (!user) return;

  const issued = await withUserWriteLockTransaction(user.id, async (tx) => {
    const current = await tx.user.findUnique({
      where: { id: user.id },
      select: {
        email: true,
        passwordHash: true,
        emailVerificationPending: true,
      },
    });
    if (!current?.passwordHash || current.emailVerificationPending) return null;

    const token = createAuthEmailToken('PASSWORD_RESET');
    await tx.authEmailToken.deleteMany({
      where: { userId: user.id, purpose: 'PASSWORD_RESET' },
    });
    await tx.authEmailToken.create({
      data: {
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      },
    });
    return { email: current.email, token: token.token };
  });

  if (issued) {
    void deliverTokenEmail(
      user.id,
      issued.email,
      issued.token,
      'password-reset',
      sender,
    );
  }
}

export async function verifyEmailToken(token: string, newPassword: string) {
  assertValidNewPassword(newPassword);
  const tokenHash = hashAuthEmailToken(token);
  const now = new Date();
  const stored = await prisma.authEmailToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });
  if (
    !stored ||
    stored.purpose !== 'EMAIL_VERIFICATION' ||
    stored.expiresAt <= now ||
    !stored.user.emailVerificationPending
  ) {
    throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
  }

  const passwordHash = await hashPassword(newPassword);
  const recoveryCode = generateRecoveryCode();
  const recoveryCodeHash = hashRecoveryCode(recoveryCode);
  const verifiedAt = new Date();
  await withUserWriteLockTransaction(stored.userId, async (tx) => {
    const consumed = await tx.authEmailToken.deleteMany({
      where: {
        id: stored.id,
        purpose: 'EMAIL_VERIFICATION',
        expiresAt: { gt: verifiedAt },
      },
    });
    if (consumed.count !== 1) {
      throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
    }
    const updated = await tx.user.updateMany({
      where: {
        id: stored.userId,
        sessionVersion: stored.user.sessionVersion,
        emailVerificationPending: true,
      },
      data: {
        passwordHash,
        emailVerificationPending: false,
        recoveryCodeHash,
        recoveryCodeCreatedAt: verifiedAt,
      },
    });
    if (updated.count !== 1) {
      throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
    }
  });

  return {
    user: {
      ...stored.user,
      passwordHash,
      emailVerificationPending: false,
      recoveryCodeHash,
      recoveryCodeCreatedAt: verifiedAt,
    },
    recoveryCode,
  };
}

export async function resetPasswordWithEmail(
  token: string,
  newPassword: string,
) {
  const tokenHash = hashAuthEmailToken(token);
  const now = new Date();
  const stored = await prisma.authEmailToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });
  if (
    !stored ||
    stored.purpose !== 'PASSWORD_RESET' ||
    stored.expiresAt <= now ||
    !stored.user.passwordHash ||
    stored.user.emailVerificationPending
  ) {
    throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
  }

  const passwordHash = await hashPassword(newPassword);
  const recoveryCode = generateRecoveryCode();
  const recoveryCodeHash = hashRecoveryCode(recoveryCode);
  const sessionVersion = stored.user.sessionVersion + 1;
  await withUserWriteLockTransaction(stored.userId, async (tx) => {
    const consumed = await tx.authEmailToken.deleteMany({
      where: {
        id: stored.id,
        purpose: 'PASSWORD_RESET',
        expiresAt: { gt: now },
      },
    });
    if (consumed.count !== 1) {
      throw badRequest(INVALID_EMAIL_TOKEN_MESSAGE);
    }
    await rotatePasswordInTransaction(
      tx,
      stored.user,
      passwordHash,
      {
        failureMessage: INVALID_EMAIL_TOKEN_MESSAGE,
        nextRecoveryCodeHash: recoveryCodeHash,
        emailVerificationPending: false,
        clearVirkiIdentity: true,
      },
    );
  });

  return {
    user: {
      ...stored.user,
      passwordHash,
      recoveryCodeHash,
      emailVerificationPending: false,
      sessionVersion,
      trustedDeviceVersion: stored.user.trustedDeviceVersion + 1,
      trustedProofFailures: 0,
      trustedProofWindowAt: null,
      virkiIssuer: null,
      virkiSubject: null,
      virkiIdp: null,
    },
    recoveryCode,
  };
}
