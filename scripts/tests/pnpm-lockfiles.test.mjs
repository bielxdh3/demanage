import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ignoredDirectories = new Set(['.git', '.worktrees', 'node_modules']);

function findLockfiles(directory) {
  const lockfiles = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) {
      lockfiles.push(...findLockfiles(join(directory, entry.name)));
    } else if (entry.isFile() && entry.name === 'pnpm-lock.yaml') {
      lockfiles.push(join(directory, entry.name));
    }
  }
  return lockfiles;
}

test('every repository pnpm lockfile parses without duplicate mapping keys', () => {
  const lockfiles = findLockfiles(repoRoot);
  assert.ok(lockfiles.length > 0, 'the repository must contain at least one pnpm-lock.yaml');

  for (const lockfile of lockfiles) {
    const pnpmArguments = [
      'install',
      '--frozen-lockfile',
      '--lockfile-only',
      '--offline',
      '--ignore-scripts',
    ];
    const result = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', [
        '/d',
        '/s',
        '/c',
        `pnpm ${pnpmArguments.join(' ')}`,
      ], {
        cwd: dirname(lockfile),
        encoding: 'utf8',
        windowsHide: true,
      })
      : spawnSync('pnpm', pnpmArguments, {
        cwd: dirname(lockfile),
        encoding: 'utf8',
        windowsHide: true,
      });

    assert.ifError(result.error);
    assert.equal(
      result.status,
      0,
      `${lockfile.slice(repoRoot.length + 1)} is invalid:\n${result.stdout}\n${result.stderr}`,
    );
  }
});
