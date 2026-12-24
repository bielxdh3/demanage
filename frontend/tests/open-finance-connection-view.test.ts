import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getConnectionNotices,
  needsSyncRetry,
  type ProviderConnection,
} from '@/lib/open-finance-connection';

const healthy: ProviderConnection = {
  available: true,
  paused: false,
  lastSyncedAt: '2026-12-21T12:00:00.000Z',
  lastError: null,
  itemStatus: 'UPDATED',
  consentExpiresAt: '2027-12-21T12:00:00.000Z',
  consentCheckedAt: '2026-12-21T12:00:00.000Z',
  consentExpired: false,
  billsUnavailable: false,
  pendingCount: 0,
};

test('a healthy connection has nothing to warn about', () => {
  assert.deepEqual(getConnectionNotices(healthy), []);
});

test('expired consent, login errors, failures and missing bills are explained', () => {
  const notices = getConnectionNotices({
    ...healthy,
    consentExpired: true,
    itemStatus: 'LOGIN_ERROR',
    lastError: 'rate_limited',
    billsUnavailable: true,
  });
  assert.equal(notices.length, 4);
  assert.match(notices[0]!, /venceu/);
  assert.match(notices[1]!, /Meu Pluggy/);
  assert.match(notices[2]!, /limite de consultas/);
  assert.match(notices[3]!, /faturas/);
});

test('resources still awaiting bank authorization are explained', () => {
  const notices = getConnectionNotices({
    ...healthy,
    hasResourcesPendingAuthorization: true,
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /autoriza/);
});

test('only a transient failure is retried by the daily sync', () => {
  assert.equal(
    needsSyncRetry({ status: 'failed', reason: 'unavailable' }),
    true,
  );
  assert.equal(
    needsSyncRetry({ status: 'failed', reason: 'rate_limited' }),
    true,
  );
  assert.equal(
    needsSyncRetry({ status: 'failed', reason: 'unauthorized' }),
    false,
  );
  assert.equal(needsSyncRetry({ status: 'paused' }), false);
});
