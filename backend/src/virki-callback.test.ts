/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import (define DATABASE_URL antes de carregar @/lib/prisma) */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { type IncomingMessage, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

import { createApp } from '@/app';
import {
  AUTH_COOKIE_NAME,
  signAuthToken,
  verifyAuthToken,
} from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import * as virkiRouteModule from '@/routes/virki';
import { virkiResultUrl } from '@/routes/virki';
import { JWT_SECRET } from '@/utils/var';
import { encryptVirkiFlow } from '@/virki/flow-crypto';

const env = {
  VIRKI_ISSUER: 'https://virki.test',
  VIRKI_CLIENT_ID: 'demanage',
  VIRKI_CLIENT_SECRET: 'test-only-client-secret',
  VIRKI_REDIRECT_URI: 'https://demanage.test/auth/virki/callback',
};

// A decisão de aceitar o callback é do servidor (hash do binding no banco),
// nunca da presença de um cookie enviado pelo cliente.
test('Virki callback leaves the browser binding decision to the server-side flow match', async () => {
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  // Prisma 7 expõe $queryRaw por proxy: mock.method não o enxerga, então troca direto.
  const originalQueryRaw = prisma.$queryRaw;
  const consume = mock.fn(async (..._args: unknown[]) => []);
  prisma.$queryRaw = consume as never;
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const cookies = [
      undefined,
      '__Host-demanage-virki-preauth=a; __Host-demanage-virki-preauth=b',
    ];
    for (const cookie of cookies) {
      consume.mock.resetCalls();
      const req = request({
        port: (server.address() as AddressInfo).port,
        host: '127.0.0.1',
        path: '/auth/virki/callback?state=s&code=c',
        headers: {
          Host: 'demanage.test',
          'X-Forwarded-Proto': 'https',
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      req.end();
      const [response] = (await once(req, 'response')) as [IncomingMessage];
      response.resume();

      assert.equal(response.statusCode, 303);
      assert.match(response.headers.location ?? '', /\/login\?virki=erro$/);
      assert.doesNotMatch(
        String(response.headers['set-cookie']),
        /demanage-token=/,
      );
      assert.equal(consume.mock.callCount(), 1);
      const [, , bindingHash] = consume.mock.calls[0]!.arguments as unknown[];
      assert.equal(bindingHash, createHash('sha256').update('').digest('hex'));
    }
  } finally {
    prisma.$queryRaw = originalQueryRaw;
    server.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});

// Um início mais novo troca o cookie preauth; o retorno antigo (ou qualquer
// retorno que não casa com o fluxo) não pode apagar o cookie dessa tentativa.
test('Virki callback that matches no flow keeps the newer attempt cookie', async () => {
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  const originalQueryRaw = prisma.$queryRaw;
  prisma.$queryRaw = (async () => []) as never;
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const paths = [
      '/auth/virki/callback?state=old&code=c',
      '/auth/virki/callback?state=old&error=access_denied',
      '/auth/virki/callback',
    ];
    for (const path of paths) {
      const req = request({
        port: (server.address() as AddressInfo).port,
        host: '127.0.0.1',
        path,
        headers: {
          Host: 'demanage.test',
          'X-Forwarded-Proto': 'https',
          Cookie: '__Host-demanage-virki-preauth=newer-binding',
        },
      });
      req.end();
      const [response] = (await once(req, 'response')) as [IncomingMessage];
      response.resume();

      assert.match(response.headers.location ?? '', /\/login\?virki=erro$/);
      assert.doesNotMatch(
        String(response.headers['set-cookie']),
        /demanage-virki-preauth=/,
        path,
      );
    }
  } finally {
    prisma.$queryRaw = originalQueryRaw;
    server.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});

// O login volta pela tela de login: é ela que desfaz um logout local anterior.
test('Virki callback results reach the screen that handles them', () => {
  assert.match(virkiResultUrl({ kind: 'login' }), /\/login\?virki=entrou$/);
  assert.match(virkiResultUrl({ kind: 'linked' }), /\/perfil\?virki=vinculada$/);
  assert.match(
    virkiResultUrl({ kind: 'unlinked', emailMatch: true }),
    /\/login\?virki=nao-vinculada&sugestao=conta-existente$/,
  );
});

// O nginx do frontend publica a API em /api e remove o prefixo antes do backend.
test('Virki callback accepts a redirect URI published under the /api proxy prefix', async () => {
  const proxied = {
    ...env,
    VIRKI_REDIRECT_URI: 'https://demanage.test/api/auth/virki/callback',
  };
  const previous = Object.keys(proxied).map((key) => [key, process.env[key]]);
  Object.assign(process.env, proxied);
  const originalQueryRaw = prisma.$queryRaw;
  const consume = mock.fn(async (..._args: unknown[]) => []);
  prisma.$queryRaw = consume as never;
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const req = request({
      port: (server.address() as AddressInfo).port,
      host: '127.0.0.1',
      path: '/auth/virki/callback?state=s&code=c',
      headers: {
        Host: 'demanage.test',
        'X-Forwarded-Proto': 'https',
        Cookie: '__Host-demanage-virki-preauth=binding',
      },
    });
    req.end();
    const [response] = (await once(req, 'response')) as [IncomingMessage];
    response.resume();

    assert.equal(consume.mock.callCount(), 1);
  } finally {
    prisma.$queryRaw = originalQueryRaw;
    server.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});

test('reauthentication needs a session and its failures return to the profile', async () => {
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  const originalQueryRaw = prisma.$queryRaw;
  const state = 'reauth-state';
  const stateHash = createHash('sha256').update(state).digest('hex');
  const flow = encryptVirkiFlow(
    stateHash,
    {
      nonce: 'n',
      codeVerifier: 'v',
      mode: 'login',
      userId: 'user-1',
      sessionVersion: 0,
      reauthAt: Math.floor(Date.now() / 1000),
    },
    JWT_SECRET,
  );
  prisma.$queryRaw = (async () => [flow]) as never;
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  try {
    const start = await fetch(`http://127.0.0.1:${port}/auth/virki/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reauth: true }),
    });
    assert.equal(start.status, 401);

    const req = request({
      port,
      host: '127.0.0.1',
      // The person cancelled at Virki.
      path: `/auth/virki/callback?state=${state}&error=access_denied`,
      headers: { Host: 'demanage.test', 'X-Forwarded-Proto': 'https' },
    });
    req.end();
    const [response] = (await once(req, 'response')) as [IncomingMessage];
    response.resume();
    assert.match(
      response.headers.location ?? '',
      /\/perfil\?virki=reauth-erro$/,
    );
    assert.doesNotMatch(
      String(response.headers['set-cookie']),
      /demanage-token=/,
    );
  } finally {
    prisma.$queryRaw = originalQueryRaw;
    server.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});

test('the session is signed with the version the flow validated, or not at all', async () => {
  const issue = Reflect.get(virkiRouteModule, 'virkiSessionToken');
  assert.equal(typeof issue, 'function');
  const account = { id: 'user-1', sessionVersion: 3 };
  const cookie = (sessionVersion: number) =>
    ({
      cookies: {
        [AUTH_COOKIE_NAME]: signAuthToken('user-1', sessionVersion),
      },
    }) as never;

  for (const reauth of [true, false]) {
    const result = { kind: 'login', user: account, authTime: 1, reauth };
    const token = await issue(cookie(3), result, async () => account);
    assert.equal(verifyAuthToken(String(token)).sessionVersion, 3);
    assert.equal(verifyAuthToken(String(token)).virkiAuthAt, 1);
    // A password reset or revocation landed after the flow was validated.
    assert.equal(
      await issue(cookie(3), result, async () => ({
        ...account,
        sessionVersion: 4,
      })),
      null,
    );
    assert.equal(await issue(cookie(3), result, async () => null), null);
  }
  // A reauthentication also needs the browser to still hold that session.
  assert.equal(
    await issue(
      cookie(2),
      { user: account, reauth: true },
      async () => account,
    ),
    null,
  );
});
