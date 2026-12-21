ALTER TABLE "ExpensePayment"
ADD COLUMN "statementImportKey" TEXT;

CREATE INDEX "ExpensePayment_statementImportKey_idx"
ON "ExpensePayment"("statementImportKey");
