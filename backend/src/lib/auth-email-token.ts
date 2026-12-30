import { createHash, randomBytes } from 'node:crypto';

export type AuthEmailTokenPurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

export function hashAuthEmailToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function createAuthEmailToken(
  purpose: AuthEmailTokenPurpose,
  now = new Date(),
) {
  const token = randomBytes(32).toString('base64url');
  const ttlMs =
    purpose === 'EMAIL_VERIFICATION'
      ? EMAIL_VERIFICATION_TTL_MS
      : PASSWORD_RESET_TTL_MS;

  return {
    token,
    tokenHash: hashAuthEmailToken(token),
    expiresAt: new Date(now.getTime() + ttlMs),
  };
}
