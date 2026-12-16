# Local BYOK Open Finance design

## Intent

Give the signed-in deManage user a usable local demonstration of BYOK setup and
Open Finance synchronization, using a fake Pluggy provider only. The provider
returns synthetic account balances, transactions, and a card bill so the user
can verify the flow without a bank account or a Pluggy connection.

## Goals

- Let a user enter synthetic client credentials on the existing Integrations
  page, save them encrypted at rest, see only whether credentials are set, and
  remove them.
- Sync deterministic synthetic balances, transactions, and a bill into a
  per-user snapshot that the Integrations page can display.
- Keep each user's connection and snapshot isolated. Never return decrypted
  credentials or write them to logs.
- Keep the integration disabled by default and unavailable in production.
- Use only the installed stack and an additive Prisma migration.

## Non-goals and anti-goals

- No real Pluggy SDK, URL, HTTP request, bank account, credential, or financial
  data.
- No shared or commercial provider credentials, hosted-service permission,
  deploy, or production wiring.
- No writes to `Entry`, `Expense`, `Card`, payments, or other accounting data;
  synthetic values remain separate from the financial ledger.
- No scheduled sync, webhooks, provider retries, or additional service process.

## Constraints

- Backend routes must use the existing authenticated, CSRF-protected API.
- Credential encryption uses Node's built-in AES-256-GCM with an independent
  32-byte environment key. The key is never stored in PostgreSQL; user identity
  is authenticated as associated data to prevent ciphertext reassignment.
- The local adapter is an in-process fake returning checked-in fixtures. It
  performs no network access and accepts only clearly synthetic credentials.
- UI copy is pt-BR and clearly identifies the integration as a local test.

## Approaches

1. **In-process fake provider and isolated snapshot (recommended).** Store one
   encrypted per-user credential envelope and one latest synthetic snapshot.
   This exercises configuration, encryption, ownership, and repeated sync
   without extra infrastructure or changes to the financial ledger.
2. **Separate local HTTP mock server.** This tests HTTP transport too, but adds
   a process, networking configuration, and cleanup for no benefit to this
   task's requested local flow.
3. **Write imported values into the main ledger or build a live-provider
   adapter.** This expands into reconciliation and provider-policy work and can
   mix test values with real household accounting, so it is outside the task.

## Recommended flow

The Integrations page adds a local Pluggy demonstration section. It accepts
synthetic client ID and secret values, saves them through an authenticated API,
and shows a redacted configured state. A sync action asks an in-process fake
adapter for fixed synthetic account, transaction, and bill fixtures; the
backend persists them as a per-user snapshot and the page renders that snapshot.
Repeated sync updates the same snapshot and preserves stable fixture IDs.
Disconnect removes the credentials and snapshot together.

Feature access is gated by an explicit off-by-default environment flag and a
production-mode deny check. Missing or malformed encryption-key configuration
fails closed without exposing key material. The API returns no secret fields;
request logging remains metadata-only. Local setup documentation uses only
fictional values and describes how to generate a disposable encryption key.

## Acceptance evidence

- Tests prove synthetic credentials are encrypted, bound to the user, and never
  returned; invalid configuration fails closed.
- Authenticated API tests prove isolation, validation, idempotent synthetic
  sync, persistence of balances/transactions/bill, disconnect, and unchanged
  ledger rows. Unauthenticated requests are denied.
- Frontend tests cover save, redacted status, sync rendering, loading/errors,
  and disconnect. Manual browser checks cover desktop and a narrow viewport.
- Backend and frontend typecheck, lint, tests, and build are run; hosted CI is
  checked on the final pushed PR head. No deploy or merge is performed.

## Calls left to the builder

- Keep this scope local and synthetic; do not infer approval for real-provider
  integration from BYOK.
- Do not edit issue #126 or PR #182. The resulting PR must reference #126 and
  request `/orcauditor review` after the required CI checks are green.
