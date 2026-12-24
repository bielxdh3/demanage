import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decryptVirkiFlow,
  type EncryptedVirkiFlow,
  encryptVirkiFlow,
} from './flow-crypto';
import type { VirkiFlowData } from './oidc';

const secret = 'synthetic-test-secret-that-is-not-a-production-credential';
const stateHash = 'a'.repeat(64);
const flow: VirkiFlowData = {
  nonce: 'synthetic-nonce',
  codeVerifier: 'synthetic-pkce-verifier',
  mode: 'link',
  userId: 'local-user-1',
  sessionVersion: 4,
};

test('encrypts and decrypts PKCE and nonce state with the state hash as context', () => {
  const encrypted = encryptVirkiFlow(stateHash, flow, secret);

  assert.deepEqual(decryptVirkiFlow(stateHash, encrypted, secret), flow);
  assert.notEqual(encrypted.ciphertext.toString('utf8'), JSON.stringify(flow));
});

test('encrypts and decrypts the explicit signup flow mode', () => {
  const signupFlow: VirkiFlowData = { ...flow, mode: 'signup' };
  const encrypted = encryptVirkiFlow(stateHash, signupFlow, secret);

  assert.deepEqual(decryptVirkiFlow(stateHash, encrypted, secret), signupFlow);
});

test('rejects modified encrypted state and a different JWT secret', () => {
  const encrypted = encryptVirkiFlow(stateHash, flow, secret);
  const modified: EncryptedVirkiFlow = {
    ...encrypted,
    ciphertext: Buffer.from(encrypted.ciphertext),
  };
  modified.ciphertext[0] ^= 1;

  assert.throws(() => decryptVirkiFlow(stateHash, modified, secret));
  assert.throws(() => decryptVirkiFlow('b'.repeat(64), encrypted, secret));
  assert.throws(() =>
    decryptVirkiFlow(stateHash, encrypted, 'different-secret'),
  );
});
