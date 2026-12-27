import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { readSsoConfig, readVirkiOidcConfig } from './config';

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

test('forwards the Virki variables to the production compose backend', () => {
  const root = resolve(__dirname, '../../..');
  const compose = readFileSync(
    resolve(root, 'docker-compose.prod.yml'),
    'utf8',
  );
  const backend = compose.split(/^ {2}frontend:/m)[0] ?? '';
  const example = readFileSync(resolve(root, 'selfhost.env.example'), 'utf8');
  for (const name of [
    'ISSUER',
    'CLIENT_ID',
    'CLIENT_SECRET',
    'REDIRECT_URI',
    'GOOGLE_HINT',
    'AUTO_SIGNUP',
  ]) {
    const key = `VIRKI_${name}`;
    // Vazio por padrão: o recurso continua desligado.
    assert.ok(backend.includes(`${key}: \${${key}:-}`), key);
    assert.match(example, new RegExp(`^# ${key}=`, 'm'), key);
  }
});

const google = {
  GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_REDIRECT_URI: 'https://app.test/api/auth/google/callback',
};

test('uses native Google only when no Virki variable is set', () => {
  assert.equal(readSsoConfig({}), null);
  assert.deepEqual(readSsoConfig(google), {
    provider: 'google',
    issuer: 'https://accounts.google.com',
    clientId: google.GOOGLE_CLIENT_ID,
    clientSecret: 'secret',
    redirectUri: google.GOOGLE_REDIRECT_URI,
  });
  const virki = {
    ...google,
    VIRKI_ISSUER: 'https://virki.test',
    VIRKI_CLIENT_ID: 'client',
    VIRKI_CLIENT_SECRET: 'secret',
    VIRKI_REDIRECT_URI: 'https://app.test/api/auth/virki/callback',
  };
  assert.equal(readSsoConfig(virki)?.issuer, 'https://virki.test');
  // A half-configured Virki must not silently fall back to another provider.
  assert.throws(() =>
    readSsoConfig({ ...google, VIRKI_ISSUER: 'https://virki.test' }),
  );
  assert.throws(
    () => readSsoConfig({ GOOGLE_CLIENT_ID: 'x' }),
    /complete Google OIDC configuration/,
  );
  assert.throws(
    () => readSsoConfig({ ...google, GOOGLE_REDIRECT_URI: 'http://a.test/c' }),
    /HTTPS redirect URI/,
  );
});

test('forwards the Google variables to the production compose backend', () => {
  const root = resolve(__dirname, '../../..');
  const backend = readFileSync(
    resolve(root, 'docker-compose.prod.yml'),
    'utf8',
  ).split(/^ {2}frontend:/m)[0]!;
  for (const file of ['selfhost.env.example', 'backend/.env.example']) {
    const example = readFileSync(resolve(root, file), 'utf8');
    for (const name of [
      'CLIENT_ID',
      'CLIENT_SECRET',
      'REDIRECT_URI',
      'AUTO_SIGNUP',
    ]) {
      const key = `GOOGLE_${name}`;
      assert.ok(backend.includes(`${key}: \${${key}:-}`), key);
      assert.match(example, new RegExp(`^# ${key}=`, 'm'), `${file} ${key}`);
    }
  }
});

test('only the four connection variables select Virki over native Google', () => {
  assert.equal(
    readSsoConfig({
      ...google,
      VIRKI_GOOGLE_HINT: 'true',
      VIRKI_AUTO_SIGNUP: 'true',
    })?.provider,
    'google',
  );
  const root = resolve(__dirname, '../../..');
  for (const file of [
    'docs/google-sign-in.md',
    'backend/.env.example',
    'selfhost.env.example',
  ]) {
    const text = readFileSync(resolve(root, file), 'utf8');
    assert.doesNotMatch(text, /VIRKI_\*/, file);
  }
});
