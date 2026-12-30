import assert from 'node:assert/strict';
import test from 'node:test';

import { createAuthEmailToken, hashAuthEmailToken } from './auth-email-token';

test('email tokens are random, stored as hashes, and expire by purpose', () => {
  const now = new Date('2026-12-30T12:00:00.000Z');
  const verification = createAuthEmailToken('EMAIL_VERIFICATION', now);
  const reset = createAuthEmailToken('PASSWORD_RESET', now);

  assert.match(verification.token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(verification.token, reset.token);
  assert.equal(verification.tokenHash, hashAuthEmailToken(verification.token));
  assert.notEqual(verification.tokenHash, verification.token);
  assert.equal(verification.tokenHash.length, 64);
  assert.equal(
    verification.expiresAt.toISOString(),
    '2026-12-31T12:00:00.000Z',
  );
  assert.equal(reset.expiresAt.toISOString(), '2026-12-30T13:00:00.000Z');
});
