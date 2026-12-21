/* eslint-disable simple-import-sort/imports -- db-env must load before importing Prisma-backed routes */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '@/app';

test('Open Finance status and mutations require an authenticated session', async () => {
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  const requests = [
    { method: 'GET', path: '/open-finance' },
    { method: 'PUT', path: '/open-finance/credentials' },
    { method: 'POST', path: '/open-finance/sync' },
    { method: 'DELETE', path: '/open-finance/credentials' },
    { method: 'GET', path: '/open-finance/provider/preview' },
    { method: 'PUT', path: '/open-finance/provider/accounts/synthetic-account/card' },
  ] as const;

  try {
    for (const request of requests) {
      const response = await fetch(`${origin}${request.path}`, {
        method: request.method,
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:5180',
        },
        body: request.method === 'GET' ? undefined : '{}',
      });
      assert.equal(response.status, 401, `${request.method} ${request.path}`);
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
