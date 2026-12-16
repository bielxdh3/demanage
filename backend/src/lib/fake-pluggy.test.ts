import assert from 'node:assert/strict';
import test from 'node:test';

async function loadFakeProvider() {
  try {
    return await import('@/lib/fake-pluggy');
  } catch {
    assert.fail('Local fake Pluggy provider is not implemented');
  }
}

test('local fake Pluggy returns stable synthetic balances, transactions and bill', async () => {
  const { getFakePluggySnapshot } = await loadFakeProvider();
  const credentials = {
    clientId: 'fake_client_12345678',
    clientSecret: 'fake_secret_87654321',
  };
  const first = getFakePluggySnapshot(credentials);
  const second = getFakePluggySnapshot(credentials);

  assert.deepEqual(first, second);
  assert.equal(first.accounts[0]?.balance, '1234.56');
  assert.equal(first.transactions.length, 3);
  assert.equal(first.transactions[0]?.id, 'fake-transaction-001');
  assert.equal(first.bills.length, 1);
  assert.equal(first.transactions[2]?.billId, first.bills[0]?.id);
  assert.equal(first.bills[0]?.totalAmount, '189.90');
});

test('local fake Pluggy rejects non-synthetic credentials', async () => {
  const { getFakePluggySnapshot } = await loadFakeProvider();

  assert.throws(
    () => getFakePluggySnapshot({
      clientId: 'real-looking-client-id',
      clientSecret: 'real-looking-secret',
    }),
    /Use only synthetic local credentials/,
  );
});
