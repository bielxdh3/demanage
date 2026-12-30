import type { Prisma } from '@/generated/prisma/client';
import {
  badRequest,
  conflict,
  forbidden,
  isUniqueViolation,
  unauthorized,
} from '@/http/errors';
import { parseAbnt2Text, sanitizeAbnt2 } from '@/lib/abnt2';
import { comparePassword, hashPassword } from '@/lib/auth';
import { createAuthEmailToken } from '@/lib/auth-email-token';
import { passwordPolicyError } from '@/lib/password-policy';
import { prisma } from '@/lib/prisma';
import {
  generateRecoveryCode,
  hashRecoveryCode,
  verifyRecoveryCode,
} from '@/lib/recovery-code';
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';

const ABNT2_PASSWORD_MESSAGE =
  'Use apenas caracteres do teclado ABNT2 na senha';
const EMAIL_TAKEN_MESSAGE = 'E-mail já cadastrado';
const INVALID_RECOVERY_MESSAGE = 'E-mail ou código de recuperação inválidos';
// bcrypt cost 10, generated once offline. No request ever hashes a dummy
// password at runtime; missing and existing accounts both compare one hash.
const DUMMY_LOGIN_PASSWORD_HASH =
  '$2b$10$X.PHm9ikr7jqfq5BRg096emZR7SXrSmVLLYBol4HTz75XO30hQu4K';

const VIRKI_REAUTH_WINDOW_SECONDS = 10 * 60;

/** A passwordless account has no password to re-type, so sensitive actions
 * need a Virki login made moments ago, not just a live session cookie. */
function assertRecentVirkiAuth(virkiAuthAt: number | undefined) {
  if (
    virkiAuthAt === undefined ||
    Date.now() / 1000 - virkiAuthAt > VIRKI_REAUTH_WINDOW_SECONDS
  ) {
    throw forbidden(
      'Confirme sua identidade: entre novamente com a conta vinculada e repita a ação',
      'VIRKI_REAUTH_REQUIRED',
    );
  }
}

/** String do corpo, ou `''` quando ausente/não-string (nunca lança). */
function stringField(value: unknown) {
  return typeof value === 'string' ? value : '';
}

/** Senha nova: apenas teclado ABNT2 e política de tamanho. */
export function assertValidNewPassword(password: string) {
  if (!sanitizeAbnt2(password) || sanitizeAbnt2(password) !== password) {
    throw badRequest(ABNT2_PASSWORD_MESSAGE);
  }
  const policyError = passwordPolicyError(password);
  if (policyError) throw badRequest(policyError);
}

export type RegisterInput = { name: string; email: string };

export function parseRegister(body: Record<string, unknown>): RegisterInput {
  const name = parseAbnt2Text(body.name, { maxLength: 100, required: true });
  const email = parseAbnt2Text(body.email, { required: true })?.toLowerCase();
  if (!name || !email) {
    throw badRequest('Campos obrigatórios: name, email');
  }

  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw badRequest('E-mail inválido');
  }

  return { name, email };
}

/** Senha do cadastro direto (sem SMTP). */
export function parseRegisterPassword(body: Record<string, unknown>) {
  const password = body.password;
  // codeql[js/user-controlled-bypass] -- This validates required fields on intentionally public registration; it grants no existing-user permission.
  if (typeof password !== 'string' || !password) {
    throw badRequest('Campos obrigatórios: name, email, password');
  }
  assertValidNewPassword(password);
  return password;
}

/** Cadastro direto, usado quando não há SMTP para confirmar o e-mail. */
export async function registerUser(input: RegisterInput, password: string) {
  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, emailVerificationPending: true },
  });
  if (existing && !existing.emailVerificationPending) {
    throw conflict(EMAIL_TAKEN_MESSAGE);
  }

  const recoveryCode = generateRecoveryCode();
  const data = {
    name: input.name,
    passwordHash: await hashPassword(password),
    recoveryCodeHash: hashRecoveryCode(recoveryCode),
    recoveryCodeCreatedAt: new Date(),
    emailVerificationPending: false,
  };
  try {
    const user = await prisma.$transaction(async (tx) => {
      if (!existing) {
        return tx.user.create({ data: { ...data, email: input.email } });
      }
      // Pendente de quando havia SMTP: ninguém mais consegue confirmar.
      const { count } = await tx.user.updateMany({
        where: { id: existing.id, emailVerificationPending: true },
        data,
      });
      if (count !== 1) throw conflict(EMAIL_TAKEN_MESSAGE);
      await tx.authEmailToken.deleteMany({ where: { userId: existing.id } });
      return tx.user.findUniqueOrThrow({ where: { id: existing.id } });
    });
    return { user, recoveryCode };
  } catch (error) {
    // Cadastro concorrente com o mesmo e-mail passa pelo pré-check acima.
    if (isUniqueViolation(error)) throw conflict(EMAIL_TAKEN_MESSAGE);
    throw error;
  }
}

/** Cadastro com SMTP: a conta só vale depois da confirmação por e-mail. */
export async function registerPendingUser(input: RegisterInput) {
  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, emailVerificationPending: true },
  });
  if (existing && !existing.emailVerificationPending) return null;

  if (existing?.emailVerificationPending) {
    const expired = await withUserWriteLockTransaction(
      existing.id,
      async (tx) => {
        const stillPending = await tx.user.findUnique({
          where: { id: existing.id },
          select: { emailVerificationPending: true },
        });
        if (!stillPending?.emailVerificationPending) return false;

        const activeToken = await tx.authEmailToken.findFirst({
          where: {
            userId: existing.id,
            purpose: 'EMAIL_VERIFICATION',
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        });
        if (activeToken) return false;

        await tx.user.delete({ where: { id: existing.id } });
        return true;
      },
    );
    if (!expired) return null;
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const token = createAuthEmailToken('EMAIL_VERIFICATION');
      const user = await tx.user.create({
        data: {
          name: input.name,
          email: input.email,
          emailVerificationPending: true,
        },
      });
      await tx.authEmailToken.create({
        data: {
          userId: user.id,
          purpose: 'EMAIL_VERIFICATION',
          tokenHash: token.tokenHash,
          expiresAt: token.expiresAt,
        },
      });
      return { user, verificationToken: token.token };
    });
  } catch (error) {
    // Cadastro concorrente é indistinguível do cadastro já iniciado.
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

export function parseLogin(body: Record<string, unknown>) {
  const email = stringField(body.email).trim().toLowerCase();
  const password = stringField(body.password);
  if (!email || !password) {
    throw badRequest('Campos obrigatórios: email, password');
  }
  return { email, password };
}

export async function authenticate(
  email: string,
  password: string,
  userStore: Pick<typeof prisma.user, 'findUnique'> = prisma.user,
) {
  const user = await userStore.findUnique({ where: { email } });
  const matches = await comparePassword(
    password,
    user?.passwordHash ?? DUMMY_LOGIN_PASSWORD_HASH,
  );
  if (!user?.passwordHash || user.emailVerificationPending || !matches) {
    throw unauthorized('E-mail ou senha inválidos');
  }
  return user;
}

export function parseCurrentPassword(body: Record<string, unknown>) {
  const password = body.currentPassword;
  if (typeof password !== 'string' || !password) {
    throw badRequest('Informe a senha atual');
  }
  return password;
}

export function parseChangePassword(body: Record<string, unknown>) {
  const currentPassword = parseCurrentPassword(body);
  const newPassword = body.newPassword;
  if (typeof newPassword !== 'string' || !newPassword) {
    throw badRequest('Informe a nova senha');
  }
  assertValidNewPassword(newPassword);
  return { currentPassword, newPassword };
}

export function parseOptionalCurrentPassword(body: Record<string, unknown>) {
  return typeof body.currentPassword === 'string' && body.currentPassword
    ? body.currentPassword
    : undefined;
}

export function parseDeleteAccount(body: Record<string, unknown>) {
  if (
    typeof body.confirmation !== 'string' ||
    body.confirmation.trim().toUpperCase() !== 'EXCLUIR'
  ) {
    throw badRequest('Digite EXCLUIR para confirmar a exclusão');
  }

  return parseOptionalCurrentPassword(body);
}

/**
 * Validate and publish one recovery-code rotation against the same credential
 * snapshot. A password reset or session revocation between read and write
 * makes the CAS fail instead of publishing a code from stale authentication.
 */
export async function rotateRecoveryCodeInTransaction(
  userId: string,
  currentPassword: string | undefined,
  userStore: Pick<typeof prisma.user, 'findUnique' | 'updateMany'>,
  virkiAuthAt?: number,
) {
  const user = await userStore.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      sessionVersion: true,
      recoveryCodeHash: true,
    },
  });
  if (
    !user ||
    (user.passwordHash !== null &&
      (!currentPassword ||
        !(await comparePassword(currentPassword, user.passwordHash))))
  ) {
    throw unauthorized('Senha atual inválida');
  }
  if (user.passwordHash === null) assertRecentVirkiAuth(virkiAuthAt);

  const recoveryCode = generateRecoveryCode();
  const { count } = await userStore.updateMany({
    // The snapshot is authenticated but may already have been superseded.
    // All credential/session fields must still match when this update commits.
    where: {
      id: userId,
      passwordHash: user.passwordHash,
      sessionVersion: user.sessionVersion,
      recoveryCodeHash: user.recoveryCodeHash,
    },
    data: {
      recoveryCodeHash: hashRecoveryCode(recoveryCode),
      recoveryCodeCreatedAt: new Date(),
    },
  });
  if (count !== 1) throw unauthorized('Senha atual inválida');

  return recoveryCode;
}

export async function rotateRecoveryCode(
  userId: string,
  currentPassword: string | undefined,
  virkiAuthAt?: number,
) {
  const recoveryCode = await prisma.$transaction(
    (tx) =>
      rotateRecoveryCodeInTransaction(
        userId,
        currentPassword,
        tx.user,
        virkiAuthAt,
      ),
    { maxWait: 10_000, timeout: 15_000 },
  );

  console.info('[security] recovery_code_rotated', {
    userId,
    at: new Date().toISOString(),
  });
  return recoveryCode;
}

type AccountDeletionTx = Pick<
  typeof prisma,
  | 'user'
  | 'oAuthConnection'
  | 'oAuthArtifact'
  | 'piggyTransaction'
  | 'assetTransaction'
  | 'entryReceipt'
  | 'salaryVersion'
  | 'salaryHold'
  | 'expensePayment'
  | 'expenseSplit'
>;

/**
 * Remove the user and every row they own inside one transaction. Children
 * guarded by ON DELETE RESTRICT (receipts, payments, salary history, splits)
 * and ledger rows whose SET NULL would break CHECK constraints are removed
 * explicitly first; the User delete then cascades through the rest.
 */
export async function deleteAccountInTransaction(
  userId: string,
  currentPassword: string | undefined,
  tx: AccountDeletionTx,
  virkiAuthAt?: number,
) {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true, sessionVersion: true },
  });
  if (!user) throw unauthorized();
  // 403, not 401: a typo must not look like an expired session to the client.
  if (
    user.passwordHash !== null &&
    (!currentPassword ||
      !(await comparePassword(currentPassword, user.passwordHash)))
  ) {
    throw forbidden('Senha atual inválida', 'INVALID_PASSWORD');
  }

  if (user.passwordHash === null) assertRecentVirkiAuth(virkiAuthAt);

  // Lock the row against a concurrent password reset or deletion; a stale
  // snapshot makes the CAS fail and the whole transaction roll back.
  const { count } = await tx.user.updateMany({
    where: {
      id: userId,
      passwordHash: user.passwordHash,
      sessionVersion: user.sessionVersion,
    },
    data: { sessionVersion: { increment: 1 } },
  });
  if (count !== 1) throw unauthorized('Senha atual inválida');

  const connections = await tx.oAuthConnection.findMany({
    where: { userId },
    select: { grantId: true },
  });
  const grantIds = connections.map((connection) => connection.grantId);
  if (grantIds.length) {
    await tx.oAuthArtifact.deleteMany({
      where: {
        OR: [
          { grantId: { in: grantIds } },
          { model: 'Grant', id: { in: grantIds } },
        ],
      },
    });
  }

  await tx.piggyTransaction.deleteMany({ where: { userId } });
  await tx.assetTransaction.deleteMany({ where: { userId } });
  await tx.entryReceipt.deleteMany({ where: { entry: { userId } } });
  await tx.salaryVersion.deleteMany({ where: { entry: { userId } } });
  await tx.salaryHold.deleteMany({ where: { entry: { userId } } });
  await tx.expensePayment.deleteMany({ where: { expense: { userId } } });
  await tx.expenseSplit.deleteMany({ where: { expense: { userId } } });
  await tx.user.delete({ where: { id: userId } });
}

export async function deleteAccount(
  userId: string,
  currentPassword: string | undefined,
  virkiAuthAt?: number,
) {
  await prisma.$transaction(
    (tx) =>
      deleteAccountInTransaction(userId, currentPassword, tx, virkiAuthAt),
    { maxWait: 10_000, timeout: 30_000 },
  );

  console.info('[security] account_deleted', {
    userId,
    at: new Date().toISOString(),
  });
}

type CredentialSnapshot = {
  id: string;
  passwordHash: string | null;
  sessionVersion: number;
};

type PasswordRotationOptions = {
  failureMessage: string;
  expectedRecoveryCodeHash?: string;
  nextRecoveryCodeHash?: string;
  emailVerificationPending?: boolean;
  clearVirkiIdentity?: boolean;
};

/** Reuse one transaction for every password change and account-wide revocation. */
export async function rotatePasswordInTransaction(
  tx: Prisma.TransactionClient,
  user: CredentialSnapshot,
  nextPasswordHash: string,
  options: PasswordRotationOptions,
) {
  const where: Prisma.UserWhereInput = {
    id: user.id,
    passwordHash: user.passwordHash,
    sessionVersion: user.sessionVersion,
    ...(options.expectedRecoveryCodeHash !== undefined
      ? { recoveryCodeHash: options.expectedRecoveryCodeHash }
      : {}),
    ...(options.emailVerificationPending !== undefined
      ? { emailVerificationPending: options.emailVerificationPending }
      : {}),
  };
  const data: Prisma.UserUpdateManyMutationInput = {
    passwordHash: nextPasswordHash,
    sessionVersion: { increment: 1 },
    trustedDeviceVersion: { increment: 1 },
    trustedProofFailures: 0,
    trustedProofWindowAt: null,
    ...(options.nextRecoveryCodeHash !== undefined
      ? {
          recoveryCodeHash: options.nextRecoveryCodeHash,
          recoveryCodeCreatedAt: new Date(),
        }
      : {}),
    ...(options.emailVerificationPending === false
      ? { emailVerificationPending: false }
      : {}),
    ...(options.clearVirkiIdentity
      ? { virkiIssuer: null, virkiSubject: null, virkiIdp: null }
      : {}),
  };
  const { count } = await tx.user.updateMany({ where, data });
  if (count !== 1) throw unauthorized(options.failureMessage);

  await tx.trustedLoginDevice.updateMany({
    where: { userId: user.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  const connections = await tx.oAuthConnection.findMany({
    where: { userId: user.id },
    select: { grantId: true },
  });
  await tx.oAuthConnection.updateMany({
    where: { userId: user.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const grantIds = connections.map((connection) => connection.grantId);
  if (grantIds.length) {
    await tx.oAuthArtifact.deleteMany({
      where: {
        OR: [
          { grantId: { in: grantIds } },
          { model: 'Grant', id: { in: grantIds } },
        ],
      },
    });
  }

  await tx.authEmailToken.deleteMany({
    where: { userId: user.id, purpose: 'PASSWORD_RESET' },
  });
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
) {
  assertValidNewPassword(newPassword);
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw unauthorized();
  if (!user.passwordHash) {
    throw forbidden('Esta conta não possui uma senha local', 'NO_LOCAL_PASSWORD');
  }
  if (!(await comparePassword(currentPassword, user.passwordHash))) {
    throw forbidden('Senha atual inválida', 'INVALID_PASSWORD');
  }

  const passwordHash = await hashPassword(newPassword);
  await prisma.$transaction(
    (tx) =>
      rotatePasswordInTransaction(tx, user, passwordHash, {
        failureMessage: 'Senha atual inválida',
        emailVerificationPending: false,
      }),
    { maxWait: 10_000, timeout: 30_000 },
  );

  return {
    ...user,
    passwordHash,
    sessionVersion: user.sessionVersion + 1,
    trustedDeviceVersion: user.trustedDeviceVersion + 1,
    trustedProofFailures: 0,
    trustedProofWindowAt: null,
  };
}

export type RecoverPasswordInput = {
  email: string;
  recoveryCode: string;
  newPassword: string;
};

export function parseRecoverPassword(
  body: Record<string, unknown>,
): RecoverPasswordInput {
  const email = stringField(body.email).trim().toLowerCase();
  const recoveryCode = stringField(body.recoveryCode).trim();
  const newPassword = body.newPassword;

  if (
    // codeql[js/user-controlled-bypass] -- These are request-shape checks; the password change is authorized by verifyRecoveryCode below.
    !email ||
    // codeql[js/user-controlled-bypass] -- These are request-shape checks; the password change is authorized by verifyRecoveryCode below.
    !recoveryCode ||
    typeof newPassword !== 'string' ||
    // codeql[js/user-controlled-bypass] -- These are request-shape checks; the password change is authorized by verifyRecoveryCode below.
    !newPassword
  ) {
    throw badRequest('Campos obrigatórios: email, recoveryCode, newPassword');
  }

  assertValidNewPassword(newPassword);
  return { email, recoveryCode, newPassword };
}

/**
 * Consumes the offline recovery proof exactly once. The returned session
 * version is tied to the successful CAS, never a later read: a concurrent
 * logout/recovery must invalidate this token instead of minting a newer one.
 */
export async function recoverPasswordWithSession(
  input: RecoverPasswordInput,
  database: Pick<typeof prisma, 'user' | '$transaction'> = prisma,
) {
  const user = await database.user.findUnique({
    where: { email: input.email },
  });
  if (
    !user?.recoveryCodeHash ||
    user.emailVerificationPending ||
    !verifyRecoveryCode(input.recoveryCode, user.recoveryCodeHash)
  ) {
    throw unauthorized(INVALID_RECOVERY_MESSAGE);
  }

  const hadLocalPassword = Boolean(user.passwordHash);
  const passwordHash = await hashPassword(input.newPassword);
  const nextRecoveryCode = generateRecoveryCode();
  const nextRecoveryCodeHash = hashRecoveryCode(nextRecoveryCode);
  const nextSessionVersion = user.sessionVersion + 1;
  await database.$transaction((tx) =>
    rotatePasswordInTransaction(tx, user, passwordHash, {
      failureMessage: INVALID_RECOVERY_MESSAGE,
      expectedRecoveryCodeHash: user.recoveryCodeHash!,
      nextRecoveryCodeHash,
      emailVerificationPending: false,
      clearVirkiIdentity: hadLocalPassword,
    }),
  );
  return {
    recoveryCode: nextRecoveryCode,
    user: {
      ...user,
      passwordHash,
      recoveryCodeHash: nextRecoveryCodeHash,
      emailVerificationPending: false,
      sessionVersion: nextSessionVersion,
      trustedDeviceVersion: user.trustedDeviceVersion + 1,
      trustedProofFailures: 0,
      trustedProofWindowAt: null,
      virkiIssuer: hadLocalPassword ? null : user.virkiIssuer,
      virkiSubject: hadLocalPassword ? null : user.virkiSubject,
      virkiIdp: hadLocalPassword ? null : user.virkiIdp,
    },
  };
}

/** Backward-compatible password recovery for service and OAuth callers. */
export async function recoverPassword(
  input: RecoverPasswordInput,
  database: Pick<typeof prisma, 'user' | '$transaction'> = prisma,
) {
  const result = await recoverPasswordWithSession(input, database);
  return result.recoveryCode;
}
