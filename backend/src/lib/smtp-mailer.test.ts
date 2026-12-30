import assert from 'node:assert/strict';
import test from 'node:test';

import { createAuthEmailLink, getAuthEmailSettings } from './smtp-mailer';

test('SMTP email auth is disabled when no sender settings are present', () => {
  assert.equal(getAuthEmailSettings({}), null);
});

test('SMTP defaults to STARTTLS and enables implicit TLS on port 465', () => {
  const startTls = getAuthEmailSettings({
    SMTP_HOST: 'smtp.example.invalid',
    SMTP_FROM: 'no-reply@example.invalid',
  });
  assert.deepEqual(startTls, {
    host: 'smtp.example.invalid',
    port: 587,
    secure: false,
    requireTLS: true,
    from: 'no-reply@example.invalid',
  });

  const implicitTls = getAuthEmailSettings({
    SMTP_HOST: 'smtp.example.invalid',
    SMTP_PORT: '465',
    SMTP_FROM: 'no-reply@example.invalid',
  });
  assert.equal(implicitTls?.secure, true);
  assert.equal(implicitTls?.requireTLS, false);
  assert.equal(
    getAuthEmailSettings({
      SMTP_HOST: 'smtp.example.invalid',
      SMTP_FROM: 'no-reply@example.invalid',
      SMTP_REQUIRE_TLS: 'false',
    })?.requireTLS,
    false,
  );
});

test('partial SMTP credentials fail closed and auth links keep tokens in fragments', () => {
  assert.throws(
    () =>
      getAuthEmailSettings({
        SMTP_HOST: 'smtp.example.invalid',
        SMTP_USER: 'sender',
        SMTP_FROM: 'no-reply@example.invalid',
      }),
    /SMTP_USER and SMTP_PASS must be configured together/,
  );

  const previousUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://app.example.invalid';
  try {
    assert.equal(
      createAuthEmailLink('/confirmar-email', 'random-one-time-token'),
      'https://app.example.invalid/confirmar-email#random-one-time-token',
    );
  } finally {
    if (previousUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousUrl;
  }
});
