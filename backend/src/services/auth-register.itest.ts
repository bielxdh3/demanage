/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '@/app';
import { comparePassword } from '@/lib/auth';
import { prisma } from '@/lib/prisma';

const PASSWORD = 'OriginalPassword123!';

async function withRegister(
  smtp: boolean,
  run: (register: (body: object) => Promise<Response>) => Promise<void>,
) {
  const keys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  const previous = keys.map((key) => process.env[key]);
  keys.forEach((key) => delete process.env[key]);
  if (smtp) {
    // Porta fechada: o envio em segundo plano falha sem sair da máquina.
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1';
    process.env.SMTP_FROM = 'no-reply@example.invalid';
  }
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  try {
    await run((body) =>
      fetch(`http://127.0.0.1:${port}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  } finally {
    server.close();
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

test('without SMTP, signup creates a signed-in account with a recovery code', async () => {
  const email = `direct-${randomUUID()}@example.invalid`;
  try {
    await withRegister(false, async (register) => {
      const body = { name: 'Direct', email, password: PASSWORD };
      const created = await register(body);
      assert.equal(created.status, 201);
      assert.ok(created.headers.get('set-cookie'));
      const data = (await created.json()) as { recoveryCode: string };
      assert.ok(data.recoveryCode);

      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      assert.equal(user.emailVerificationPending, false);
      assert.equal(await comparePassword(PASSWORD, user.passwordHash!), true);

      assert.equal((await register(body)).status, 409);
    });
  } finally {
    await prisma.user.deleteMany({ where: { email } });
  }
});

test('with SMTP, signup stays pending; turning SMTP off lets it be completed', async () => {
  const email = `pending-${randomUUID()}@example.invalid`;
  try {
    await withRegister(true, async (register) => {
      const response = await register({ name: 'Pending', email });
      assert.equal(response.status, 202);
      assert.equal(response.headers.get('set-cookie'), null);
    });
    const pending = await prisma.user.findUniqueOrThrow({ where: { email } });
    assert.equal(pending.emailVerificationPending, true);
    assert.equal(pending.passwordHash, null);

    await withRegister(false, async (register) => {
      const completed = await register({
        name: 'Completed',
        email,
        password: PASSWORD,
      });
      assert.equal(completed.status, 201);
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    assert.equal(user.id, pending.id);
    assert.equal(user.name, 'Completed');
    assert.equal(user.emailVerificationPending, false);
    assert.equal(await comparePassword(PASSWORD, user.passwordHash!), true);
    assert.equal(
      await prisma.authEmailToken.count({ where: { userId: user.id } }),
      0,
    );
  } finally {
    await prisma.user.deleteMany({ where: { email } });
  }
});
