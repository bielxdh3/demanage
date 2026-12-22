import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { readVirkiOidcConfig } from './config';

test('keeps Virki sign-in disabled when the environment is empty', () => {
  assert.equal(readVirkiOidcConfig({}), null);
});

test('rejects partial and non-HTTPS confidential client configuration', () => {
  assert.throws(
    () => readVirkiOidcConfig({ VIRKI_ISSUER: 'https://virki.test' }),
    /complete Virki OIDC configuration/,
  );
  assert.throws(
    () =>
      readVirkiOidcConfig({
        VIRKI_ISSUER: 'http://virki.test',
        VIRKI_CLIENT_ID: 'client',
        VIRKI_CLIENT_SECRET: 'secret',
        VIRKI_REDIRECT_URI: 'https://app.test/callback',
      }),
    /HTTPS issuer and redirect URI/,
  );
});

test('loads all four exact server-side OIDC variables', () => {
  assert.deepEqual(
    readVirkiOidcConfig({
      VIRKI_ISSUER: 'https://virki.test',
      VIRKI_CLIENT_ID: 'client',
      VIRKI_CLIENT_SECRET: 'secret',
      VIRKI_REDIRECT_URI: 'https://app.test/api/auth/virki/callback',
    }),
    {
      issuer: 'https://virki.test',
      clientId: 'client',
      clientSecret: 'secret',
      redirectUri: 'https://app.test/api/auth/virki/callback',
    },
  );
});

test('documents a fictitious Virki issuer, never a real deployment', () => {
  for (const file of ['.env.example', '../docs/virki-sso.md']) {
    const text = readFileSync(resolve(__dirname, '../..', file), 'utf8');
    assert.match(text, /VIRKI_ISSUER="https:\/\/virki\.example\.com"/, file);
  }
});
