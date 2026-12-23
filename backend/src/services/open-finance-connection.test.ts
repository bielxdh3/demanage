/* eslint-disable simple-import-sort/imports -- db-env must load before the Prisma-backed service */
import '@/test-support/db-env';

import assert from 'node:assert/strict';
import test from 'node:test';

import { shouldSkipProviderSync } from '@/services/open-finance-connection';

test('the one-hour sync window stays within the same Sao Paulo day', () => {
  const justAfterMidnight = new Date('2026-12-20T03:10:00.000Z');
  const beforeMidnight = new Date('2026-12-20T02:45:00.000Z');
  const earlierSameDay = new Date('2026-12-20T03:00:00.000Z');

  assert.equal(
    shouldSkipProviderSync(beforeMidnight, null, justAfterMidnight),
    false,
  );
  assert.equal(
    shouldSkipProviderSync(earlierSameDay, null, justAfterMidnight),
    true,
  );
});
