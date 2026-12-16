/* eslint-disable simple-import-sort/imports -- db-env must load before importing the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

async function loadOpenFinanceService() {
  try {
    return await import('@/services/open-finance');
  } catch {
    assert.fail('Open Finance service is not implemented');
  }
}

test('local demo is disabled by default and cannot be enabled in production', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousEnabled = process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED;

  try {
    process.env.NODE_ENV = 'development';
    delete process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED;
    const { isOpenFinanceLocalDemoEnabled } = await loadOpenFinanceService();
    assert.equal(isOpenFinanceLocalDemoEnabled(), false);

    process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED = 'true';
    assert.equal(isOpenFinanceLocalDemoEnabled(), true);

    process.env.NODE_ENV = 'production';
    assert.equal(isOpenFinanceLocalDemoEnabled(), false);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousEnabled === undefined)
      delete process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED;
    else process.env.OPEN_FINANCE_LOCAL_DEMO_ENABLED = previousEnabled;
  }
});
