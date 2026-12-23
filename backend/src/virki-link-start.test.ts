/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import (define DATABASE_URL antes de carregar @/lib/prisma) */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '@/app';
import { AUTH_COOKIE_NAME, hashPassword, signAuthToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

const env = {
  VIRKI_ISSUER: 'https://virki.test',
  VIRKI_CLIENT_ID: 'demanage',
  VIRKI_CLIENT_SECRET: 'test-only-client-secret',
  VIRKI_REDIRECT_URI: 'https://demanage.test/auth/virki/callback',
};

// 401 é reservado a sessão inválida: o frontend encerra a sessão ao recebê-lo.
test('Virki link start separates a wrong password (403) from an invalid session (401)', async () => {
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  const user = {
    id: 'link-user',
    name: 'Link user',
    email: 'link@example.invalid',
    passwordHash: await hashPassword('CorrectPassword123!'),
    sessionVersion: 0,
    salary: 0,
  };
  const originalFindUnique = prisma.user.findUnique;
  prisma.user.findUnique = (async () => user) as never;
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  const linkStart = (cookie?: string) =>
    fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/virki/link/start`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:3000',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify({ currentPassword: 'wrong-password' }),
      },
    );

  try {
    const wrongPassword = await linkStart(
      `${AUTH_COOKIE_NAME}=${signAuthToken(user.id, user.sessionVersion)}`,
    );
    assert.equal(wrongPassword.status, 403);
    assert.deepEqual(await wrongPassword.json(), {
      error: 'Senha atual inválida',
      code: 'INVALID_PASSWORD',
    });

    const revoked = await linkStart(
      `${AUTH_COOKIE_NAME}=${signAuthToken(user.id, user.sessionVersion + 1)}`,
    );
    assert.equal(revoked.status, 401);
    assert.equal((await linkStart()).status, 401);
  } finally {
    prisma.user.findUnique = originalFindUnique;
    server.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});
