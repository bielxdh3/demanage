-- AlterTable
ALTER TABLE "OpenFinanceProviderItem" ADD COLUMN     "billsUnavailable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "consentExpiresAt" TIMESTAMP(3),
ADD COLUMN     "itemStatus" TEXT,
ADD COLUMN     "lastAttemptAt" TIMESTAMP(3),
ADD COLUMN     "lastError" VARCHAR(32),
ADD COLUMN     "pausedAt" TIMESTAMP(3),
ADD COLUMN     "pendingCount" INTEGER NOT NULL DEFAULT 0;
