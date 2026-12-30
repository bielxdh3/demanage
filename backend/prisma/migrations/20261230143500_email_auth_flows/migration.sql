CREATE TYPE "AuthEmailTokenPurpose" AS ENUM ('EMAIL_VERIFICATION', 'PASSWORD_RESET');

ALTER TABLE "User"
ADD COLUMN "emailVerificationPending" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "AuthEmailToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "purpose" "AuthEmailTokenPurpose" NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthEmailToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuthEmailToken_tokenHash_key" ON "AuthEmailToken"("tokenHash");
CREATE INDEX "AuthEmailToken_userId_purpose_idx" ON "AuthEmailToken"("userId", "purpose");
CREATE INDEX "AuthEmailToken_expiresAt_idx" ON "AuthEmailToken"("expiresAt");

ALTER TABLE "AuthEmailToken"
ADD CONSTRAINT "AuthEmailToken_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
