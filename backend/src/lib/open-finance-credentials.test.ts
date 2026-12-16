import assert from 'node:assert/strict';
import test from 'node:test';

const credentials = {
  clientId: 'fake_client_12345678',
  clientSecret: 'fake_secret_87654321',
};

async function loadHelpers() {
  try {
    return await import('@/lib/open-finance-credentials');
  } catch {
    assert.fail('Open Finance credential helpers are not implemented');
  }
}

test('credential envelope encrypts and decrypts only for its owner', async () => {
  const previousKey = process.env.OPEN_FINANCE_ENCRYPTION_KEY;
  process.env.OPEN_FINANCE_ENCRYPTION_KEY = 'a1'.repeat(32);

  try {
    const { encryptFakePluggyCredentials, decryptFakePluggyCredentials } =
      await loadHelpers();
    const envelope = encryptFakePluggyCredentials('synthetic-user-1', credentials);

    assert.equal(envelope.includes(credentials.clientId), false);
    assert.equal(envelope.includes(credentials.clientSecret), false);
    assert.deepEqual(
      decryptFakePluggyCredentials('synthetic-user-1', envelope),
      credentials,
    );
    assert.throws(
      () => decryptFakePluggyCredentials('synthetic-user-2', envelope),
      /Unable to decrypt Open Finance credentials/,
    );
  } finally {
    if (previousKey === undefined) delete process.env.OPEN_FINANCE_ENCRYPTION_KEY;
    else process.env.OPEN_FINANCE_ENCRYPTION_KEY = previousKey;
  }
});

test('tampering and invalid encryption-key configuration fail closed', async () => {
  const previousKey = process.env.OPEN_FINANCE_ENCRYPTION_KEY;
  process.env.OPEN_FINANCE_ENCRYPTION_KEY = 'b2'.repeat(32);

  try {
    const { encryptFakePluggyCredentials, decryptFakePluggyCredentials } =
      await loadHelpers();
    const envelope = encryptFakePluggyCredentials('synthetic-user-1', credentials);
    const tampered = JSON.parse(envelope) as { ciphertext: string };
    tampered.ciphertext = `${tampered.ciphertext[0] === 'A' ? 'B' : 'A'}${tampered.ciphertext.slice(1)}`;

    assert.throws(
      () => decryptFakePluggyCredentials('synthetic-user-1', JSON.stringify(tampered)),
      /Unable to decrypt Open Finance credentials/,
    );

    process.env.OPEN_FINANCE_ENCRYPTION_KEY = 'not-a-32-byte-key';
    assert.throws(
      () => encryptFakePluggyCredentials('synthetic-user-1', credentials),
      /Open Finance encryption key is not configured correctly/,
    );
  } finally {
    if (previousKey === undefined) delete process.env.OPEN_FINANCE_ENCRYPTION_KEY;
    else process.env.OPEN_FINANCE_ENCRYPTION_KEY = previousKey;
  }
});

test('only bounded fake credentials are accepted', async () => {
  const { parseFakePluggyCredentials } = await loadHelpers();

  assert.deepEqual(parseFakePluggyCredentials(credentials), credentials);
  assert.throws(
    () => parseFakePluggyCredentials({ clientId: 'pluggy-real-client-id', clientSecret: 'fake_secret_87654321' }),
    /Use only synthetic local credentials/,
  );
  assert.throws(
    () => parseFakePluggyCredentials({ clientId: 'fake_short', clientSecret: 'fake_secret_87654321' }),
    /Use only synthetic local credentials/,
  );
  assert.throws(
    () => parseFakePluggyCredentials({ clientId: `fake_${'a'.repeat(124)}`, clientSecret: 'fake_secret_87654321' }),
    /Use only synthetic local credentials/,
  );
});
