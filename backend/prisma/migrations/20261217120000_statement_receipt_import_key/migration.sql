ALTER TABLE "EntryReceipt"
ADD COLUMN "statementImportKey" TEXT;

CREATE INDEX "EntryReceipt_statementImportKey_idx"
ON "EntryReceipt"("statementImportKey");
