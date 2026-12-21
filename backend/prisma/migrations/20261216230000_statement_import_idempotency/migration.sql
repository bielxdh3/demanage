ALTER TABLE "Expense" ADD COLUMN "statementImportKey" TEXT;
ALTER TABLE "Entry" ADD COLUMN "statementImportKey" TEXT;

WITH marked_rows AS (
  SELECT
    "id",
    "userId",
    substring("notes" FROM 'arquivo-import:[a-f0-9]{64}') AS "marker",
    ROW_NUMBER() OVER (
      PARTITION BY
        "userId",
        substring("notes" FROM 'arquivo-import:[a-f0-9]{64}')
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS "ordinal"
  FROM "Expense"
  WHERE "notes" ~ 'arquivo-import:[a-f0-9]{64}'
)
UPDATE "Expense" AS expense
SET "statementImportKey" = marked_rows."marker"
FROM marked_rows
WHERE marked_rows."id" = expense."id"
  AND marked_rows."ordinal" = 1;

WITH marked_rows AS (
  SELECT
    "id",
    "userId",
    substring("notes" FROM 'arquivo-import:[a-f0-9]{64}') AS "marker",
    ROW_NUMBER() OVER (
      PARTITION BY
        "userId",
        substring("notes" FROM 'arquivo-import:[a-f0-9]{64}')
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS "ordinal"
  FROM "Entry"
  WHERE "notes" ~ 'arquivo-import:[a-f0-9]{64}'
)
UPDATE "Entry" AS entry
SET "statementImportKey" = marked_rows."marker"
FROM marked_rows
WHERE marked_rows."id" = entry."id"
  AND marked_rows."ordinal" = 1;

CREATE UNIQUE INDEX "Expense_userId_statementImportKey_key"
  ON "Expense"("userId", "statementImportKey");

CREATE UNIQUE INDEX "Entry_userId_statementImportKey_key"
  ON "Entry"("userId", "statementImportKey");
