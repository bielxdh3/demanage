import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

// es-toolkit only reaches the app through recharts, so resolve it from there.
const fromRecharts = createRequire(createRequire(import.meta.url).resolve('recharts'));

test('es-toolkit template does not compile caller options into code (GHSA-mc5p-3gj7-h877)', () => {
  const { template } = fromRecharts('es-toolkit/compat');
  const probe = globalThis as { pwned?: boolean };
  const attacks = {
    variable: { variable: '){ globalThis.pwned = true }; with(obj' },
    imports: { imports: { 'x = (globalThis.pwned = true)': undefined } },
    sourceURL: { sourceURL: 'a.js\u2029globalThis.pwned = true\u2029//' },
  };

  for (const [name, options] of Object.entries(attacks)) {
    try {
      template('', options);
    } catch {
      // rejecting the option is also a safe outcome
    }
    assert.equal(probe.pwned, undefined, `executed code from options.${name}`);
  }
});
