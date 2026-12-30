/* eslint-disable simple-import-sort/imports -- db-env precisa ser o primeiro import (define DATABASE_URL antes de carregar @/lib/prisma) */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp, skipGeneralMutationLimit } from './app';
import { virkiResultUrl } from './routes/virki';

async function withServer(
  run: (
    request: (path: string, init?: RequestInit) => Promise<Response>,
  ) => Promise<void>,
) {
  const server = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run((path, init) => fetch(`${origin}${path}`, init));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

const json = (body: string): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body,
});

test('Virki sign-in is hidden and cannot start when its environment is absent', async () => {
  const keys = [
    'VIRKI_ISSUER',
    'VIRKI_CLIENT_ID',
    'VIRKI_CLIENT_SECRET',
    'VIRKI_REDIRECT_URI',
  ] as const;
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];

  try {
    await withServer(async (request) => {
      const status = await request('/auth/virki/status');
      assert.deepEqual(await status.json(), {
        enabled: false,
        provider: null,
        googleHintEnabled: false,
        autoSignupEnabled: false,
      });

      const start = await request('/auth/virki/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(start.status, 404);
      assert.equal(start.headers.get('set-cookie'), null);
    });
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test('Google signup start fails closed unless both operator flags are enabled', async () => {
  const values = {
    VIRKI_ISSUER: 'https://virki.test',
    VIRKI_CLIENT_ID: 'demanage-test-client',
    VIRKI_CLIENT_SECRET: 'test-only-client-secret',
    VIRKI_REDIRECT_URI: 'https://demanage.test/auth/virki/callback',
    VIRKI_GOOGLE_HINT: 'true',
    VIRKI_AUTO_SIGNUP: 'false',
  };
  const keys = Object.keys(values) as Array<keyof typeof values>;
  const previous = keys.map((key) => process.env[key]);
  Object.assign(process.env, values);

  try {
    await withServer(async (request) => {
      const response = await request('/auth/virki/signup/start', json('{}'));
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), {
        error: 'Cadastro com Google indisponível',
      });
      assert.equal(response.headers.get('set-cookie'), null);
    });
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test('email auth stays hidden without SMTP and reset requests stay generic', async () => {
  const keys = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
  ] as const;
  const previous = keys.map((key) => process.env[key]);
  keys.forEach((key) => delete process.env[key]);

  try {
    await withServer(async (request) => {
      const capabilities = await request('/auth/capabilities');
      assert.deepEqual(await capabilities.json(), { emailAuthEnabled: false });

      const reset = await request(
        '/auth/request-password-reset',
        json(JSON.stringify({ email: 'missing@example.invalid' })),
      );
      assert.equal(reset.status, 202);
      assert.deepEqual(await reset.json(), {
        ok: true,
        message:
          'Se houver uma conta com esse e-mail, enviaremos um link para redefinir a senha.',
      });

      const registration = await request(
        '/auth/register',
        json(JSON.stringify({ name: 'Pessoa', email: 'new@example.invalid' })),
      );
      // Sem SMTP o cadastro é o direto, que exige senha válida.
      assert.equal(registration.status, 400);
      assert.equal(
        (await registration.json() as { error: string }).error,
        'Campos obrigatórios: name, email, password',
      );
    });
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test('new email auth writes use the local auth rate limit', () => {
  for (const path of [
    '/auth/change-password',
    '/auth/request-password-reset',
    '/auth/reset-password',
    '/auth/resend-verification',
    '/auth/verify-email',
  ]) {
    assert.equal(skipGeneralMutationLimit('POST', path), true, path);
  }
});

test('a rejected Google signup has a distinct callback result', () => {
  const target = new URL(virkiResultUrl({ kind: 'signup-rejected' }));

  assert.equal(target.searchParams.get('virki'), 'cadastro-nao-confirmado');
});

test('createApp serves health without listening on its own', async () => {
  await withServer(async (request) => {
    const response = await request('/health');
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { status: string }).status, 'ok');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
});

test('unknown routes and unauthenticated access return JSON errors', async () => {
  await withServer(async (request) => {
    const missing = await request('/nao-existe');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Rota não encontrada' });

    for (const path of [
      '/entries',
      '/expenses',
      '/cards',
      '/piggy-banks',
      '/auth/me',
    ]) {
      const response = await request(path);
      assert.equal(response.status, 401, path);
      assert.deepEqual(await response.json(), { error: 'Não autenticado' });
    }
  });
});

test('body parser failures are 4xx and missing or non-string fields are 400', async () => {
  await withServer(async (request) => {
    const malformed = await request('/auth/login', json('{not json'));
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'JSON inválido' });

    const tooLarge = await request(
      '/auth/login',
      json(JSON.stringify({ email: 'x'.repeat(300_000) })),
    );
    assert.equal(tooLarge.status, 413);

    const noBody = await request('/auth/login', { method: 'POST' });
    assert.equal(noBody.status, 400);

    const wrongTypes = await request(
      '/auth/login',
      json(JSON.stringify({ email: 42, password: ['x'] })),
    );
    assert.equal(wrongTypes.status, 400);

    const recover = await request(
      '/auth/recover-password',
      json(JSON.stringify({ email: {}, recoveryCode: 7, newPassword: 'x' })),
    );
    assert.equal(recover.status, 400);

    const register = await request(
      '/auth/register',
      json(JSON.stringify({ name: 'A', email: 'nao-e-um-email' })),
    );
    assert.equal(register.status, 400);

    const shortPassword = await request(
      '/auth/register',
      json(JSON.stringify({ name: 'A', email: 'a@b.c', password: 'curta' })),
    );
    assert.equal(shortPassword.status, 400);
  });
});

test('an exhausted Virki budget leaves the password login budget intact', async () => {
  await withServer(async (request) => {
    let status = 0;
    for (let i = 0; i < 101 && status !== 429; i++) {
      status = (await request('/auth/virki/start', json('{}'))).status;
    }
    assert.equal(status, 429);

    for (const path of ['/auth/virki/link/start', '/auth/virki/callback']) {
      const init = path.endsWith('start') ? json('{}') : undefined;
      assert.equal((await request(path, init)).status, 429, path);
    }

    // 400 (campos ausentes), não 429: o login local não foi consumido.
    assert.equal((await request('/auth/login', json('{}'))).status, 400);
  });
});

test('Virki signup start is origin-checked and shares the strict Virki budget', async () => {
  await withServer(async (request) => {
    const crossOrigin = await request('/auth/virki/signup/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: '{}',
    });
    assert.equal(crossOrigin.status, 403);

    let status = 0;
    for (let i = 0; i < 101 && status !== 429; i++) {
      status = (await request('/auth/virki/start', json('{}'))).status;
    }
    assert.equal(status, 429);
    assert.equal(
      (await request('/auth/virki/signup/start', json('{}'))).status,
      429,
    );
  });
});
