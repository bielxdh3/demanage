import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isStatementImportKey,
  statementImportKeyFromNotes,
} from './statement-import-key.ts';

test('statement import keys are fixed-format and recoverable from legacy notes', () => {
  const marker = `arquivo-import:${'b'.repeat(64)}`;

  assert.equal(isStatementImportKey(marker), true);
  assert.equal(statementImportKeyFromNotes(`Importado por arquivo · ${marker}`), marker);
  assert.equal(statementImportKeyFromNotes('Notas comuns'), null);
  assert.equal(isStatementImportKey(`arquivo-import:${'g'.repeat(64)}`), false);
  assert.equal(isStatementImportKey(`arquivo-import:${'b'.repeat(63)}`), false);
});
