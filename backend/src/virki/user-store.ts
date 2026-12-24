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

export function createVirkiUserStore(): VirkiUserStore {
  return {
    findByVirkiIdentity(issuer, subject) {
      return prisma.user.findUnique({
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
        await prisma.user.findUnique({
          where: { email },
          select: { id: true },
        }),
      );
    },

    async linkVirkiIdentity(userId, sessionVersion, issuer, subject) {
      try {
        const result = await prisma.user.updateMany({
          where: {
            id: userId,
            sessionVersion,
            OR: [{ virkiSubject: null }, { virkiIssuer: null }],
          },
          data: { virkiIssuer: issuer, virkiSubject: subject },
        });
        if (result.count !== 1) return null;
      } catch (error) {
        if (isUniqueViolation(error)) return null;
        throw error;
      }

      const user: VirkiAccount | null = await prisma.user.findUnique({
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
