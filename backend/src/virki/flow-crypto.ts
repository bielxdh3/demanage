import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

import type { VirkiFlowData } from './oidc';

export type EncryptedVirkiFlow = {
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
};

function flowKey(secret: string) {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      'demanage-virki-oidc-flow-v1',
      'aes-256-gcm',
      32,
    ),
  );
}

export function encryptVirkiFlow(
  stateHash: string,
  flow: VirkiFlowData,
  secret: string,
): EncryptedVirkiFlow {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', flowKey(secret), iv);
  cipher.setAAD(Buffer.from(stateHash, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(flow), 'utf8'),
    cipher.final(),
  ]);
  return { iv, ciphertext, authTag: cipher.getAuthTag() };
}

export function decryptVirkiFlow(
  stateHash: string,
  encrypted: EncryptedVirkiFlow,
  secret: string,
): VirkiFlowData {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    flowKey(secret),
    encrypted.iv,
  );
  decipher.setAAD(Buffer.from(stateHash, 'utf8'));
  decipher.setAuthTag(encrypted.authTag);
  const plaintext = Buffer.concat([
    decipher.update(encrypted.ciphertext),
    decipher.final(),
  ]).toString('utf8');
  const value: unknown = JSON.parse(plaintext);
  if (
    !value ||
    typeof value !== 'object' ||
    typeof (value as VirkiFlowData).nonce !== 'string' ||
    typeof (value as VirkiFlowData).codeVerifier !== 'string' ||
    ((value as VirkiFlowData).mode !== 'login' &&
      (value as VirkiFlowData).mode !== 'signup' &&
      (value as VirkiFlowData).mode !== 'link')
  ) {
    throw new Error('Invalid encrypted Virki flow');
  }
  return value as VirkiFlowData;
}
