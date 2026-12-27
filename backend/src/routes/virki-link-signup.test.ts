/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';

import { AUTH_COOKIE_NAME, comparePassword, hashPassword, signAuthToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

import virkiRoutes from './virki';

const ISSUER = 'https://accounts.google.com';
const HOST = 'app.test';

function json(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
  });
}

function stub(name: string, value: unknown) {
  Object.defineProperty(prisma, name, {
    value,
    configurable: true,
    writable: true,
  });
}

test('a Google link started with auto signup on completes, with one discovery', async (t) => {
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'client',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_REDIRECT_URI: `https://${HOST}/api/auth/google/callback`,
    GOOGLE_AUTO_SIGNUP: 'true',
  });

  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  let nonce = '';
  let discoveries = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const { pathname } = new URL(input);
    if (pathname === '/.well-known/openid-configuration') {
      discoveries += 1;
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: 'https://oauth2.googleapis.com/token',
        jwks_uri: 'https://www.googleapis.com/jwks',
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (pathname === '/jwks') {
      return json({
        keys: [
          { ...keys.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256' },
        ],
      });
    }
    const now = Math.floor(Date.now() / 1000);
    const body = `${encode({ alg: 'RS256', kid: 'k' })}.${encode({
      iss: ISSUER,
      aud: 'client',
      sub: 'subject-1',
      iat: now,
      exp: now + 120,
      nonce,
    })}`;
    return json({
      access_token: 'synthetic',
      token_type: 'Bearer',
      id_token: `${body}.${sign('sha256', Buffer.from(body), keys.privateKey).toString('base64url')}`,
    });
  });

  const passwordHash = await hashPassword('senha-atual');
  assert.ok(await comparePassword('senha-atual', passwordHash));
  const account = {
    id: 'u1',
    sessionVersion: 0,
    salary: 0,
    passwordHash,
    virkiIssuer: null as string | null,
    virkiSubject: null as string | null,
  };
  stub('user', {
    findUnique: async () => account,
    updateMany: async ({ data }: { data: Partial<typeof account> }) => {
      Object.assign(account, data);
      return { count: 1 };
    },
  });
  // Like the table: the flow outlives the service that created it.
  const flows = new Map<string, Record<string, unknown>>();
  stub('virkiOidcFlow', {
    deleteMany: async () => ({ count: 0 }),
    create: async ({ data }: { data: { stateHash: string } }) => {
      flows.set(data.stateHash, data);
    },
  });
  stub('$queryRaw', async (_sql: unknown, stateHash: string) => {
    const row = flows.get(stateHash);
    flows.delete(stateHash);
    return row ? [row] : [];
  });

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json(), cookieParser(), virkiRoutes);
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  const call = (
    method: string,
    path: string,
    headers: Record<string, string>,
    body = '',
  ) =>
    new Promise<{ headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        request(
          {
            port,
            method,
            path,
            headers: { host: HOST, 'x-forwarded-proto': 'https', ...headers },
          },
          (res) => {
            let text = '';
            res.on('data', (chunk) => (text += chunk));
            res.on('end', () => resolve({ headers: res.headers, body: text }));
          },
        )
          .on('error', reject)
          .end(body);
      },
    );

  const session = `${AUTH_COOKIE_NAME}=${signAuthToken('u1', 0)}`;
  const started = await call(
    'POST',
    '/auth/virki/link/start',
    {
      cookie: session,
      origin: 'http://localhost:5180',
      'content-type': 'application/json',
    },
    JSON.stringify({ currentPassword: 'senha-atual' }),
  );
  const authorization = new URL(JSON.parse(started.body).authorizationUrl);
  nonce = authorization.searchParams.get('nonce') ?? '';
  const [preauth] = started.headers['set-cookie'] as string[];

  const finished = await call(
    'GET',
    `/auth/google/callback?code=c&state=${authorization.searchParams.get('state')}`,
    // nginx strips the /api prefix before the request gets here.
    { cookie: `${session}; ${preauth?.split(';')[0]}` },
  );

  assert.match(String(finished.headers.location), /\/perfil\?virki=vinculada$/);
  assert.equal(account.virkiSubject, 'subject-1');
  assert.equal(discoveries, 1);
});
