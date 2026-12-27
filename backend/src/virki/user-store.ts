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
} as const;

export function createVirkiUserStore(
  database: Pick<typeof prisma, 'user'> = prisma,
): VirkiUserStore {
  return {
    findByVirkiIdentity(issuer, subject) {
      return database.user.findUnique({
        where: {
          virkiIssuer_virkiSubject: {
            virkiIssuer: issuer,
            virkiSubject: subject,
          },
        },
        select: ACCOUNT_FIELDS,
      });
    },

    async hasVerifiedEmailMatch(email) {
      return Boolean(
        await database.user.findUnique({
          where: { email },
          select: { id: true },
        }),
      );
    },

    async createPasswordlessAccount({ name, email, issuer, subject }) {
      try {
        return await database.user.create({
          data: {
            name,
            email,
            passwordHash: null,
            virkiIssuer: issuer,
            virkiSubject: subject,
          },
          select: ACCOUNT_FIELDS,
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const linked = await database.user.findUnique({
          where: {
            virkiIssuer_virkiSubject: {
              virkiIssuer: issuer,
              virkiSubject: subject,
            },
          },
          select: ACCOUNT_FIELDS,
        });
        if (linked) return linked;
        const emailMatch = await database.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (emailMatch) return null;
        throw error;
      }
    },

    async linkVirkiIdentity(userId, sessionVersion, issuer, subject) {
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
          data: { virkiIssuer: issuer, virkiSubject: subject },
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
