ALTER TYPE "LedgerOrigin" ADD VALUE IF NOT EXISTS 'openFinance';

ALTER TABLE "Expense"
  ADD COLUMN "providerImportKey" TEXT,
  ADD COLUMN "providerFingerprint" CHAR(64);

ALTER TABLE "Entry"
  ADD COLUMN "providerImportKey" TEXT,
  ADD COLUMN "providerFingerprint" CHAR(64);

CREATE UNIQUE INDEX "Expense_userId_providerImportKey_key"
  ON "Expense"("userId", "providerImportKey");
CREATE UNIQUE INDEX "Entry_userId_providerImportKey_key"
  ON "Entry"("userId", "providerImportKey");

CREATE TABLE "OpenFinanceProviderItem" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "providerItemId" TEXT NOT NULL,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OpenFinanceProviderItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OpenFinanceProviderItem_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OpenFinanceProviderItem_providerItemId_key"
  ON "OpenFinanceProviderItem"("providerItemId");
CREATE UNIQUE INDEX "OpenFinanceProviderItem_userId_providerItemId_key"
  ON "OpenFinanceProviderItem"("userId", "providerItemId");
CREATE INDEX "OpenFinanceProviderItem_userId_idx"
  ON "OpenFinanceProviderItem"("userId");

CREATE TABLE "OpenFinanceProviderAccount" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "providerItemId" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "accountType" TEXT NOT NULL,
  "cardId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OpenFinanceProviderAccount_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OpenFinanceProviderAccount_userId_providerItemId_fkey"
    FOREIGN KEY ("userId", "providerItemId")
    REFERENCES "OpenFinanceProviderItem"("userId", "providerItemId")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "OpenFinanceProviderAccount_cardId_fkey"
    FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OpenFinanceProviderAccount_providerItemId_providerAccountId_key"
  ON "OpenFinanceProviderAccount"("providerItemId", "providerAccountId");
CREATE INDEX "OpenFinanceProviderAccount_userId_idx"
  ON "OpenFinanceProviderAccount"("userId");
CREATE INDEX "OpenFinanceProviderAccount_cardId_idx"
  ON "OpenFinanceProviderAccount"("cardId");

CREATE TABLE "OpenFinanceImportAudit" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "providerItemId" TEXT NOT NULL,
  "providerAccountId" TEXT,
  "providerTransactionId" TEXT,
  "providerImportKey" TEXT NOT NULL,
  "providerFingerprint" CHAR(64),
  "action" VARCHAR(32) NOT NULL,
  "ledgerKind" VARCHAR(16),
  "ledgerId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OpenFinanceImportAudit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OpenFinanceImportAudit_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "OpenFinanceImportAudit_userId_createdAt_idx"
  ON "OpenFinanceImportAudit"("userId", "createdAt");
CREATE INDEX "OpenFinanceImportAudit_providerItemId_providerAccountId_providerImportKey_idx"
  ON "OpenFinanceImportAudit"("providerItemId", "providerAccountId", "providerImportKey");
