/* eslint-disable simple-import-sort/imports -- db-env must load before @/lib/prisma */
import '@/test-support/db-env';

import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createApp } from '@/app';

const virkiEnv = {
  VIRKI_ISSUER: 'https://virki-status.test',
  VIRKI_CLIENT_ID: 'demanage-test-client',
  VIRKI_CLIENT_SECRET: 'test-only-client-secret',
  VIRKI_REDIRECT_URI: 'https://demanage.test/auth/virki/callback',
};

test('advertises Virki opt-ins only for an enabled client and exact true flags', async () => {
  const keys = [
    ...Object.keys(virkiEnv),
    'VIRKI_GOOGLE_HINT',
    'VIRKI_AUTO_SIGNUP',
  ];
  const previous = keys.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, virkiEnv, {
    VIRKI_GOOGLE_HINT: 'true',
    VIRKI_AUTO_SIGNUP: 'true',
  });
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/virki/status`;

  try {
    const enabled = await fetch(url);
    assert.deepEqual(await enabled.json(), {
      enabled: true,
      googleHintEnabled: true,
      autoSignupEnabled: true,
    });

    delete process.env.VIRKI_AUTO_SIGNUP;
    const defaultOff = await fetch(url);
    assert.deepEqual(await defaultOff.json(), {
      enabled: true,
      googleHintEnabled: true,
      autoSignupEnabled: false,
    });

    process.env.VIRKI_GOOGLE_HINT = 'false';
    process.env.VIRKI_AUTO_SIGNUP = 'true';
    const signupWithoutGoogle = await fetch(url);
    assert.deepEqual(await signupWithoutGoogle.json(), {
      enabled: true,
      googleHintEnabled: false,
      autoSignupEnabled: false,
    });

    process.env.VIRKI_GOOGLE_HINT = 'TRUE';
    process.env.VIRKI_AUTO_SIGNUP = 'TRUE';
    const disabledFlag = await fetch(url);
    assert.deepEqual(await disabledFlag.json(), {
      enabled: true,
      googleHintEnabled: false,
      autoSignupEnabled: false,
    });

    process.env.VIRKI_GOOGLE_HINT = 'true';
    delete process.env.VIRKI_CLIENT_SECRET;
    const incompleteConfig = await fetch(url);
    assert.deepEqual(await incompleteConfig.json(), {
      enabled: false,
      googleHintEnabled: false,
      autoSignupEnabled: false,
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});
