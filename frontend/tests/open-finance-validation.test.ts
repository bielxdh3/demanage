import assert from 'node:assert/strict';
import test from 'node:test';

async function loadValidation() {
  try {
    return await import('@/lib/open-finance-validation');
  } catch {
    assert.fail('Open Finance fake-key validation is not implemented');
  }
}

test('fake Pluggy keys accept bounded synthetic values only', async () => {
  const { isFakePluggyKey } = await loadValidation();

  assert.equal(isFakePluggyKey('fake_client_12345678'), true);
  assert.equal(isFakePluggyKey('fake_secret_87654321'), true);
  assert.equal(isFakePluggyKey(''), false);
  assert.equal(isFakePluggyKey('pluggy-client-id-12345678'), false);
  assert.equal(isFakePluggyKey('fake_short'), false);
  assert.equal(isFakePluggyKey(`fake_${'a'.repeat(124)}`), false);
  assert.equal(isFakePluggyKey('fake_client_with spaces'), false);
});

test('successful save clears only credential values included in that request', async () => {
  const { clearSubmittedCredentialValue } = await loadValidation();
  const submitted = 'fake_client_12345678';
  const editedWhileSaving = 'fake_client_87654321';

  assert.equal(clearSubmittedCredentialValue(submitted, submitted), '');
  assert.equal(
    clearSubmittedCredentialValue(editedWhileSaving, submitted),
    editedWhileSaving,
  );
});
