/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { AUTH_COOKIE_NAME } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { enrollTrustedDevice } from '@/lib/trusted-device-login';
import { createRequireAuth } from '@/middlewares/require-auth';
import { JWT_SECRET } from '@/utils/var';

import authRoutes from './auth';

/** A request `requireAuth` accepted whose token expired before the handler ran. */
async function requestThatExpiredMidway(body: Record<string, unknown>) {
  const expired = jwt.sign(
    { userId: 'u1', sessionVersion: 2, exp: 1 },
    JWT_SECRET,
  );
  const req = {
    cookies: { [AUTH_COOKIE_NAME]: expired },
    body,
    hostname: 'localhost',
  } as unknown as Request;
  await createRequireAuth({
    // Still valid when the middleware checked it.
    verifyToken: () => ({ userId: 'u1', sessionVersion: 2, virkiAuthAt: 123 }),
    findUser: async () => ({ id: 'u1', sessionVersion: 2, salary: 0 }) as never,
  })(req, {} as Response, (error?: unknown) => assert.equal(error, undefined));
  assert.deepEqual(req.authSession, { sessionVersion: 2, virkiAuthAt: 123 });
  return req;
}

/** The client is a proxy, which `t.mock.method` cannot wrap. */
function stubTransaction(result: unknown) {
  Object.defineProperty(prisma, '$transaction', {
    value: async () => result,
    configurable: true,
    writable: true,
  });
}

type Layer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{
      handle: (req: Request, res: Response) => Promise<void>;
    }>;
  };
};

function handlerOf(method: string, path: string) {
  const layer = (authRoutes.stack as unknown as Layer[]).find(
    ({ route }) => route?.path === path && route.methods[method],
  );
  const handle = layer?.route?.stack.at(-1)?.handle;
  assert.ok(handle);
  return handle;
}

const response = () => {
  const res = { json: () => res, clearCookie: () => res };
  return res as unknown as Response;
};

test('sensitive routes use the session requireAuth validated, without reading the token again', async (t) => {
  stubTransaction('code');
  t.mock.method(console, 'info', () => {});

  for (const [method, path, body] of [
    ['post', '/auth/recovery-code', {}],
    ['delete', '/auth/me', { confirmation: 'EXCLUIR' }],
  ] as const) {
    await handlerOf(method, path)(
      await requestThatExpiredMidway(body),
      response(),
    );
  }
});

test('trusted device enrollment does not read the token again either', async () => {
  stubTransaction({ kind: 'denied' });

  await assert.rejects(
    enrollTrustedDevice(
      await requestThatExpiredMidway({ currentPassword: 'x', label: 'PC' }),
    ),
    (error: Error) => error.name !== 'TokenExpiredError',
  );
});
