import { createHash } from 'node:crypto';

import { prisma } from '@/lib/prisma';
import { JWT_SECRET } from '@/utils/var';

import { decryptVirkiFlow, encryptVirkiFlow } from './flow-crypto';
import type { VirkiFlowStore } from './oidc';

const FLOW_TTL_MS = 10 * 60 * 1000;

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

type ConsumedFlow = {
  iv: Uint8Array;
  ciphertext: Uint8Array;
  authTag: Uint8Array;
};

export function createVirkiFlowStore(): VirkiFlowStore {
  return {
    async create(state, binding, data) {
      const stateHash = digest(state);
      const encrypted = encryptVirkiFlow(stateHash, data, JWT_SECRET);
      const now = new Date();

      await prisma.virkiOidcFlow.deleteMany({
        where: { expiresAt: { lte: now } },
      });
      await prisma.virkiOidcFlow.create({
        data: {
          stateHash,
          browserBindingHash: digest(binding),
          iv: new Uint8Array(encrypted.iv),
          ciphertext: new Uint8Array(encrypted.ciphertext),
          authTag: new Uint8Array(encrypted.authTag),
          expiresAt: new Date(now.getTime() + FLOW_TTL_MS),
        },
      });
    },

    async consume(state, binding) {
      const stateHash = digest(state);
      const rows = await prisma.$queryRaw<ConsumedFlow[]>`
        DELETE FROM "VirkiOidcFlow"
        WHERE "stateHash" = ${stateHash}
          AND "browserBindingHash" = ${digest(binding)}
          AND "expiresAt" > clock_timestamp()
        RETURNING "iv", "ciphertext", "authTag"
      `;
      const row = rows[0];
      if (!row) return null;
      return decryptVirkiFlow(
        stateHash,
        {
          iv: Buffer.from(row.iv),
          ciphertext: Buffer.from(row.ciphertext),
          authTag: Buffer.from(row.authTag),
        },
        JWT_SECRET,
      );
    },
  };
}
