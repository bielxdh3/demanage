ALTER TABLE "User" ADD COLUMN "virkiIdp" TEXT;

-- Passwordless Virki accounts are only created after a signed Google IdP claim.
UPDATE "User"
SET "virkiIdp" = 'google'
WHERE "passwordHash" IS NULL
  AND "virkiIssuer" IS NOT NULL
  AND "virkiSubject" IS NOT NULL
  AND "virkiIssuer" <> 'https://accounts.google.com';
