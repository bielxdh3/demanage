CREATE TABLE "OpenFinanceConnection" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "credentialsCiphertext" TEXT NOT NULL,
  "snapshot" JSONB,
  "syncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OpenFinanceConnection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OpenFinanceConnection_userId_key"
  ON "OpenFinanceConnection"("userId");

ALTER TABLE "OpenFinanceConnection"
  ADD CONSTRAINT "OpenFinanceConnection_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
