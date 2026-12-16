import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type FakePluggyCredentials = {
  clientId: string;
  clientSecret: string;
};

type CredentialEnvelope = {
  version: 1;
  nonce: string;
  ciphertext: string;
  authTag: string;
};

const KEY_ENV = 'OPEN_FINANCE_ENCRYPTION_KEY';
const ASSOCIATED_DATA_PREFIX = 'deManage:open-finance:v1:';
const FAKE_KEY_PATTERN = /^fake_[A-Za-z0-9_-]{8,123}$/;

function encryptionKey() {
  const encoded = process.env[KEY_ENV];
  if (!encoded || !/^[\da-fA-F]{64}$/.test(encoded)) {
    throw new Error('Open Finance encryption key is not configured correctly');
  }
  return Buffer.from(encoded, 'hex');
}

function associatedData(userId: string) {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Open Finance user is invalid');
  }
  return Buffer.from(`${ASSOCIATED_DATA_PREFIX}${userId}`, 'utf8');
}

function asEnvelope(value: unknown): CredentialEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Unable to decrypt Open Finance credentials');
  }

  const envelope = value as Record<string, unknown>;
  if (
    envelope.version !== 1 ||
    typeof envelope.nonce !== 'string' ||
    typeof envelope.ciphertext !== 'string' ||
    typeof envelope.authTag !== 'string' ||
    envelope.nonce.length > 32 ||
    envelope.ciphertext.length > 1024 ||
    envelope.authTag.length > 32
  ) {
    throw new Error('Unable to decrypt Open Finance credentials');
  }

  return {
    version: 1,
    nonce: envelope.nonce,
    ciphertext: envelope.ciphertext,
    authTag: envelope.authTag,
  };
}

function decode(value: string, expectedBytes?: number) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Unable to decrypt Open Finance credentials');
  }
  const result = Buffer.from(value, 'base64url');
  if (expectedBytes !== undefined && result.length !== expectedBytes) {
    throw new Error('Unable to decrypt Open Finance credentials');
  }
  return result;
}

export function parseFakePluggyCredentials(input: unknown): FakePluggyCredentials {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Use only synthetic local credentials');
  }

  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => key !== 'clientId' && key !== 'clientSecret') ||
    typeof value.clientId !== 'string' ||
    typeof value.clientSecret !== 'string' ||
    !FAKE_KEY_PATTERN.test(value.clientId) ||
    !FAKE_KEY_PATTERN.test(value.clientSecret)
  ) {
    throw new Error('Use only synthetic local credentials');
  }

  return { clientId: value.clientId, clientSecret: value.clientSecret };
}

export function encryptFakePluggyCredentials(
  userId: string,
  input: FakePluggyCredentials,
): string {
  const credentials = parseFakePluggyCredentials(input);
  const key = encryptionKey();

  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(associatedData(userId));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(credentials), 'utf8'),
      cipher.final(),
    ]);
    const envelope: CredentialEnvelope = {
      version: 1,
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      authTag: cipher.getAuthTag().toString('base64url'),
    };
    return JSON.stringify(envelope);
  } finally {
    key.fill(0);
  }
}

export function decryptFakePluggyCredentials(
  userId: string,
  rawEnvelope: string,
): FakePluggyCredentials {
  const key = encryptionKey();

  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawEnvelope) as unknown;
    } catch {
      throw new Error('Unable to decrypt Open Finance credentials');
    }

    const envelope = asEnvelope(parsed);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      decode(envelope.nonce, 12),
    );
    decipher.setAAD(associatedData(userId));
    decipher.setAuthTag(decode(envelope.authTag, 16));
    const plaintext = Buffer.concat([
      decipher.update(decode(envelope.ciphertext)),
      decipher.final(),
    ]).toString('utf8');
    return parseFakePluggyCredentials(JSON.parse(plaintext) as unknown);
  } catch {
    throw new Error('Unable to decrypt Open Finance credentials');
  } finally {
    key.fill(0);
  }
}
