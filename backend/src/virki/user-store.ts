import { isUniqueViolation } from '@/http/errors';
import { prisma } from '@/lib/prisma';

import type { VirkiAccount, VirkiUserStore } from './oidc';

const ACCOUNT_FIELDS = {
  id: true,
  email: true,
  name: true,
  sessionVersion: true,
  virkiIssuer: true,
  virkiSubject: true,
  virkiIdp: true,
} as const;

export function createVirkiUserStore(
  database: Pick<typeof prisma, 'user'> = prisma,
): VirkiUserStore {
  async function findByVirkiIdentity(issuer: string, subject: string) {
    return database.user.findUnique({
      where: {
        virkiIssuer_virkiSubject: {
          virkiIssuer: issuer,
          virkiSubject: subject,
        },
      },
      select: ACCOUNT_FIELDS,
    });
  }

  async function recordGoogleIdp(
    userId: string,
    sessionVersion: number,
    issuer: string,
    subject: string,
  ) {
    await database.user.updateMany({
      where: {
        id: userId,
        sessionVersion,
        virkiIssuer: issuer,
        virkiSubject: subject,
        virkiIdp: null,
      },
      data: { virkiIdp: 'google' },
    });
    const user = await findByVirkiIdentity(issuer, subject);
    return user?.id === userId && user.sessionVersion === sessionVersion
      ? user
      : null;
  }

  return {
    findByVirkiIdentity,
    recordGoogleIdp,

    async hasVerifiedEmailMatch(email) {
      return Boolean(
        await database.user.findUnique({
          where: { email, emailVerificationPending: false },
          select: { id: true },
        }),
      );
    },

    async createPasswordlessAccount({
      name,
      email,
      issuer,
      subject,
      virkiIdp,
    }) {
      try {
        return await database.user.create({
          data: {
            name,
            email,
            passwordHash: null,
            virkiIssuer: issuer,
            virkiSubject: subject,
            virkiIdp: virkiIdp ?? null,
          },
          select: ACCOUNT_FIELDS,
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const linked = await findByVirkiIdentity(issuer, subject);
        if (linked) {
          return virkiIdp === 'google'
            ? recordGoogleIdp(
                linked.id,
                linked.sessionVersion,
                issuer,
                subject,
              )
            : linked;
        }
        const emailMatch = await database.user.findUnique({
          where: { email },
          select: { id: true, emailVerificationPending: true },
        });
        if (emailMatch?.emailVerificationPending) {
          const converted = await database.user.updateMany({
            where: {
              id: emailMatch.id,
              emailVerificationPending: true,
            },
            data: {
              name,
              passwordHash: null,
              emailVerificationPending: false,
              recoveryCodeHash: null,
              recoveryCodeCreatedAt: null,
              virkiIssuer: issuer,
              virkiSubject: subject,
              virkiIdp: virkiIdp ?? null,
            },
          });
          if (converted.count === 1) {
            return findByVirkiIdentity(issuer, subject);
          }
          const linked = await findByVirkiIdentity(issuer, subject);
          if (linked) return linked;
        }
        if (emailMatch) return null;
        throw error;
      }
    },

    async linkVirkiIdentity(
      userId,
      sessionVersion,
      issuer,
      subject,
      virkiIdp,
    ) {
      try {
        const result = await database.user.updateMany({
          where: {
            id: userId,
            sessionVersion,
            // The route already confirmed the password, so a link left by the
            // other provider (Virki <-> Google) can be replaced.
            OR: [
              { virkiSubject: null },
              { virkiIssuer: null },
              { virkiIssuer: { not: issuer } },
            ],
          },
          data: {
            virkiIssuer: issuer,
            virkiSubject: subject,
            virkiIdp: virkiIdp ?? null,
          },
        });
        if (result.count !== 1) return null;
      } catch (error) {
        if (isUniqueViolation(error)) return null;
        throw error;
      }

      const user: VirkiAccount | null = await database.user.findUnique({
        where: {
          virkiIssuer_virkiSubject: {
            virkiIssuer: issuer,
            virkiSubject: subject,
          },
        },
        select: ACCOUNT_FIELDS,
      });
      return user?.id === userId ? user : null;
    },
  };
}
