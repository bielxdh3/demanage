/* eslint-disable simple-import-sort/imports -- db-env must load before Prisma. */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Prisma } from '@/generated/prisma/client';

import { createVirkiUserStore } from './user-store';
import type { VirkiAccount } from './oidc';

type PasswordlessUserStore = ReturnType<typeof createVirkiUserStore> & {
  createPasswordlessAccount(input: {
    name: string;
    email: string;
    issuer: string;
    subject: string;
    virkiIdp?: 'google';
  }): Promise<VirkiAccount | null>;
};

test('persists a passwordless account with its issuer and subject', async () => {
  const created: Array<Record<string, unknown>> = [];
  const userDelegate = {
    async create({ data }: { data: Record<string, unknown> }) {
      created.push(data);
      return {
        id: 'virki-user',
        email: String(data.email),
        name: String(data.name),
        sessionVersion: 0,
        virkiIssuer: String(data.virkiIssuer),
        virkiSubject: String(data.virkiSubject),
        virkiIdp: typeof data.virkiIdp === 'string' ? data.virkiIdp : null,
      };
    },
    async findUnique() {
      return null;
    },
    async updateMany() {
      return { count: 0 };
    },
  };
  const createStore = createVirkiUserStore as unknown as (database: {
    user: typeof userDelegate;
  }) => PasswordlessUserStore;
  const store = createStore({ user: userDelegate });

  const user = await store.createPasswordlessAccount({
    name: 'Nova Pessoa',
    email: 'nova@example.test',
    issuer: 'https://virki.test',
    subject: 'new-subject',
    virkiIdp: 'google',
  });

  assert.equal(user?.id, 'virki-user');
  assert.deepEqual(created, [
    {
      name: 'Nova Pessoa',
      email: 'nova@example.test',
      passwordHash: null,
      virkiIssuer: 'https://virki.test',
      virkiSubject: 'new-subject',
      virkiIdp: 'google',
    },
  ]);
});

test('records Google for an existing Virki identity after a verified login', async () => {
  const identity: Record<string, unknown> = {
    id: 'virki-user',
    email: 'pessoa@example.test',
    name: 'Pessoa',
    sessionVersion: 0,
    virkiIssuer: 'https://virki.test',
    virkiSubject: 'virki-subject',
    virkiIdp: null,
  };
  let update: unknown;
  const userDelegate = {
    async findUnique() {
      return identity;
    },
    async updateMany(args: { where: unknown; data: Record<string, unknown> }) {
      update = args;
      Object.assign(identity, args.data);
      return { count: 1 };
    },
    async create() {
      throw new Error('create should not run');
    },
  };
  const store = createVirkiUserStore({ user: userDelegate } as never);

  const user = await store.recordGoogleIdp(
    'virki-user',
    0,
    'https://virki.test',
    'virki-subject',
  );

  assert.deepEqual(update, {
    where: {
      id: 'virki-user',
      sessionVersion: 0,
      virkiIssuer: 'https://virki.test',
      virkiSubject: 'virki-subject',
      virkiIdp: null,
    },
    data: { virkiIdp: 'google' },
  });
  assert.equal(user?.virkiIdp, 'google');
});

test('returns the identity created by a concurrent Virki callback', async () => {
  const uniqueViolation = new Prisma.PrismaClientKnownRequestError(
    'unique constraint',
    { code: 'P2002', clientVersion: '7.10.1' },
  );
  const identity = {
    id: 'created-by-first-callback',
    name: 'Nova Pessoa',
    email: 'nova@example.test',
    sessionVersion: 0,
    virkiIssuer: 'https://virki.test',
    virkiSubject: 'new-subject',
  };
  let lookups = 0;
  const userDelegate = {
    async create() {
      throw uniqueViolation;
    },
    async findUnique() {
      lookups += 1;
      return identity;
    },
    async updateMany() {
      return { count: 0 };
    },
  };
  const createStore = createVirkiUserStore as unknown as (database: {
    user: typeof userDelegate;
  }) => PasswordlessUserStore;
  const store = createStore({ user: userDelegate });

  const user = await store.createPasswordlessAccount({
    name: identity.name,
    email: identity.email,
    issuer: identity.virkiIssuer,
    subject: identity.virkiSubject,
  });

  assert.equal(user?.id, identity.id);
  assert.equal(lookups, 1);
});

test('does not link a concurrent signup to an account that claimed the email', async () => {
  const uniqueViolation = new Prisma.PrismaClientKnownRequestError(
    'unique constraint',
    { code: 'P2002', clientVersion: '7.10.1' },
  );
  const lookups: Array<Record<string, unknown>> = [];
  const userDelegate = {
    async create() {
      throw uniqueViolation;
    },
    async findUnique({ where }: { where: Record<string, unknown> }) {
      lookups.push(where);
      return 'email' in where ? { id: 'local-account' } : null;
    },
    async updateMany() {
      return { count: 0 };
    },
  };
  const createStore = createVirkiUserStore as unknown as (database: {
    user: typeof userDelegate;
  }) => PasswordlessUserStore;
  const store = createStore({ user: userDelegate });

  const user = await store.createPasswordlessAccount({
    name: 'Nova Pessoa',
    email: 'nova@example.test',
    issuer: 'https://virki.test',
    subject: 'new-subject',
  });

  assert.equal(user, null);
  assert.equal(lookups.length, 2);
  assert.equal('virkiIssuer_virkiSubject' in lookups[0]!, true);
  assert.equal('email' in lookups[1]!, true);
});

test('a password-confirmed link may replace the identity of another provider', async () => {
  let where: unknown;
  const userDelegate = {
    async updateMany(args: { where: unknown }) {
      where = args.where;
      return { count: 0 };
    },
  };
  const store = createVirkiUserStore({ user: userDelegate } as never);

  await store.linkVirkiIdentity('u', 0, 'https://virki.test', 'subject');

  assert.deepEqual(where, {
    id: 'u',
    sessionVersion: 0,
    OR: [
      { virkiSubject: null },
      { virkiIssuer: null },
      { virkiIssuer: { not: 'https://virki.test' } },
    ],
  });
});
