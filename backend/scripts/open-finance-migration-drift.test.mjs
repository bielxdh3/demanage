import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const backendDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDirectory = join(backendDirectory, 'prisma', 'migrations');
const migrationDirectories = (await readdir(migrationsDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^\d{14}_/.test(entry.name))
  .map((entry) => entry.name)
  .sort();
const migrationSql = await Promise.all(
  migrationDirectories.map((name) =>
    readFile(join(migrationsDirectory, name, 'migration.sql'), 'utf8'),
  ),
);

test('Open Finance migration history renames the truncated audit index to Prisma’s schema name', () => {
  const sourceMigrationIndex = migrationSql.findIndex((sql) =>
    sql.includes(
      'CREATE INDEX "OpenFinanceImportAudit_providerItemId_providerAccountId_providerImportKey_idx"',
    ),
  );
  const repairMigrationIndex = migrationSql.findIndex((sql) =>
    sql.includes(
      'ALTER INDEX "OpenFinanceImportAudit_providerItemId_providerAccountId_provide"',
    ),
  );

  assert.notEqual(sourceMigrationIndex, -1, 'the original Open Finance audit index exists');
  assert.ok(
    repairMigrationIndex > sourceMigrationIndex,
    'a later migration repairs the PostgreSQL-truncated index name',
  );
  assert.match(
    migrationSql[repairMigrationIndex],
    /ALTER INDEX "OpenFinanceImportAudit_providerItemId_providerAccountId_provide"\s+RENAME TO "OpenFinanceImportAudit_providerItemId_providerAccountId_pro_idx";/,
  );
});
