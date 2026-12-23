ALTER TABLE "User" ADD COLUMN "virkiIssuer" TEXT;
ALTER TABLE "User" ADD COLUMN "virkiSubject" TEXT;
CREATE UNIQUE INDEX "User_virkiIssuer_virkiSubject_key"
  ON "User"("virkiIssuer", "virkiSubject");

CREATE TABLE "VirkiOidcFlow" (
  "stateHash" CHAR(64) NOT NULL,
  "browserBindingHash" CHAR(64) NOT NULL,
  "iv" BYTEA NOT NULL,
  "ciphertext" BYTEA NOT NULL,
  "authTag" BYTEA NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VirkiOidcFlow_pkey" PRIMARY KEY ("stateHash")
);
CREATE INDEX "VirkiOidcFlow_expiresAt_idx" ON "VirkiOidcFlow"("expiresAt");
