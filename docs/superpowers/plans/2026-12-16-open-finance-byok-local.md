# Local BYOK Open Finance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` inline in this assigned worker. No subagents or helper workers.

**Goal:** Add a local-only fake Pluggy BYOK flow that encrypts synthetic keys and displays a user's persisted synthetic balances, transactions, and bill.

**Architecture:** Add one per-user Prisma connection row with an AES-256-GCM credential envelope and the latest fake-provider snapshot. Authenticated routes manage credentials, sync an in-process deterministic provider, return redacted status, and delete the row; the Integrations page presents this state separately from the accounting ledger.

**Tech Stack:** Existing Express 5, Prisma 7/PostgreSQL, React 19, TanStack Query, shadcn, Node crypto, and current pnpm test tools. No new dependency or external service.

**Spec:** `docs/superpowers/specs/2026-12-16-open-finance-byok-local-design.md`

## Global Constraints

- The local demo flag is `OPEN_FINANCE_LOCAL_DEMO_ENABLED`, off by default and denied in production.
- The independent `OPEN_FINANCE_ENCRYPTION_KEY` is exactly 32 bytes encoded as 64 hexadecimal characters; AES-256-GCM binds ciphertext to the user ID.
- Only synthetic credentials prefixed `fake_` are accepted; keys never appear in responses or logs.
- The provider is in-process and deterministic; it makes no network calls and uses synthetic data only.
- Persisted snapshots remain separate from `Entry`, `Expense`, `Card`, payment, receipt, and patrimony records.
- UI text is pt-BR and uses installed shadcn controls; do not add dependencies.
- Do not access a real Pluggy account, real credentials or financial data, make paid calls, edit issue #126, touch PR #182, merge, or deploy.
- Keep the existing untracked `package-lock.json` out of all edits and commits.
- Commit coherent verified checkpoints with exactly one `Co-authored-by: Codex <codex@openai.com>` line and push them to `bielxdh3/dem126-byok`.

## Review Focus

1. Missing, malformed, wrong-user, or wrong-key encryption configuration must fail closed without revealing ciphertext plaintext; test encrypt/decrypt, tamper, and user binding.
2. Live-looking or malformed credentials must be rejected before persistence; test input bounds and the `fake_` prefix.
3. A user must never read, overwrite, sync, or delete another user's connection; test two synthetic users.
4. Repeated sync must replace one synthetic snapshot with stable provider IDs and leave all accounting rows unchanged; test repeat sync and ledger counts.
5. Disabled and production modes must not accept configuration or sync; test default-off and production denial.

---

### Task 1: Credential envelope and fake provider

**Files:**
- Create: `backend/src/lib/open-finance-credentials.ts`
- Create: `backend/src/lib/open-finance-credentials.test.ts`
- Create: `backend/src/lib/fake-pluggy.ts`
- Create: `backend/src/lib/fake-pluggy.test.ts`
- Modify: `backend/src/lib/open-finance-import.ts` only if the shared normalizer is needed by the fixture.

**Interfaces:**
- `encryptFakePluggyCredentials(userId: string, credentials: FakePluggyCredentials): string`
- `decryptFakePluggyCredentials(userId: string, envelope: string): FakePluggyCredentials`
- `parseFakePluggyCredentials(input: unknown): FakePluggyCredentials`
- `getFakePluggySnapshot(credentials: FakePluggyCredentials): FakePluggySnapshot`
- Credentials have `clientId` and `clientSecret`; each must be a bounded `fake_` value. The snapshot has synthetic accounts, transactions, and bills with stable IDs and BRL decimal strings.

- [x] Write unit tests for encryption round-trip, ciphertext not containing plaintext, user binding, tamper rejection, invalid environment key, bounded fake-key validation, and stable fixture IDs.
- [x] Run `pnpm --dir backend exec tsx --test src/lib/open-finance-credentials.test.ts src/lib/fake-pluggy.test.ts`; expect assertion failures because the helpers do not exist yet.
- [x] Implement only the tested AES-GCM, credential parser, and in-process fixture behavior using Node crypto and checked-in synthetic values.
- [x] Rerun those tests, then run `pnpm --dir backend test:unit`.
- [x] Commit and push the verified backend helper checkpoint (`e2181a0`).

### Task 2: Per-user persistence and authenticated API

**Files:**
- Modify: `backend/prisma/schema.prisma`, `backend/src/routes/index.ts`
- Create: `backend/prisma/migrations/20261216170000_open_finance_local_demo/migration.sql`
- Create: `backend/src/routes/open-finance.ts`
- Create: `backend/src/routes/open-finance.test.ts`
- Create: `backend/src/services/open-finance.ts`
- Create: `backend/src/services/open-finance.test.ts`
- Create: `backend/src/services/open-finance.itest.ts`
- Modify: `backend/src/app.test.ts` only if route mounting needs a focused contract assertion.

**Interfaces:**
- `GET /open-finance` returns `{ enabled, configured, syncedAt, snapshot }` and never credential fields.
- `PUT /open-finance/credentials` accepts only `{ clientId, clientSecret }`, encrypts them, and clears a previous snapshot.
- `POST /open-finance/sync` requires an enabled local demo and saved fake keys, verifies/decrypts them, persists one deterministic snapshot, and returns its redacted state.
- `DELETE /open-finance/credentials` removes the current user's encrypted credentials and snapshot; deletion remains available when the feature flag is off.
- `OpenFinanceConnection` is unique per user, cascades with the user, and stores encrypted credential text, nullable JSON snapshot, and nullable sync time.

- [x] Write route boundary and feature-gate unit tests first, plus PostgreSQL integration tests for credential redaction, owner isolation, repeated sync, disconnect, and unchanged ledger rows; use only the disposable database and fake credentials.
- [x] Run the route boundary tests and confirm expected HTTP assertion failures while the routes are absent. The local PostgreSQL container did not finish `initdb`; do not try another local container variant.
- [x] Add the additive Prisma model/migration and implement the routes using `requireAuth`, existing CSRF middleware, the local-only flag, and per-user Prisma predicates.
- [x] Generate the Prisma client, run `prisma validate`, backend unit tests, typecheck, and lint locally.
- [x] Commit and push the API checkpoint.
- [ ] Verify hosted CI applies migrations only to `demanage_backend_test` and passes the PostgreSQL integration tests before marking this task complete.

### Task 3: User interface, local setup, and roadmap

**Files:**
- Create: `frontend/src/components/integrations/open-finance-section.tsx`
- Create: `frontend/src/lib/open-finance-validation.ts`
- Create: `frontend/tests/open-finance-validation.test.ts`
- Modify: `frontend/src/pages/integrations-page.tsx`
- Modify: `backend/.env.example`
- Create: `docs/open-finance-local.md`
- Modify: `plans.md`, keeping real-provider acceptance marked `[HUMAN]`.

**Interfaces:**
- The existing `/integracoes` page includes a clearly labeled local fake Pluggy section.
- Users type only synthetic `fake_` keys into labeled password inputs; successful save clears the form and shows configured status without displaying keys.
- Users can sync and inspect the synthetic balance, transactions, and bill, or disconnect; state and errors are visible and keyboard-accessible.
- The local guide documents the off-by-default flag and generating a disposable 32-byte hexadecimal encryption key; it includes no real Pluggy credentials or provider calls.

- [x] Add pure unit tests for synthetic-key validation; the browser-DOM test harness stalled twice without test output, so UI behavior was planned for the real browser below.
- [x] Run the focused validator test and verify the expected assertion failure before implementing the helper; focused GREEN passed 1/1.
- [x] Implement the section with installed shadcn controls, inline field errors, loading feedback, and no localStorage persistence; integrate it into the page.
- [x] Rerun the focused validator test (1/1 passed).
- [ ] Complete the frontend test suite, typecheck, lint, and build. The suite produced only three passing results and then no output for two minutes; `tsc -b` and ESLint also produced no output for two minutes. Those task-owned processes were stopped once; do not repeat without a concrete environment change.
- [x] Add safe env examples and local setup documentation; add the completed local synthetic demo item to `plans.md` without marking real-provider acceptance complete.
- [ ] Use the Playwright CLI in a real local browser to exercise save, redacted status, sync rendering, and disconnect at desktop and 375px with intercepted synthetic API responses; the Vite process did not become reachable on `127.0.0.1:5180`, so this browser check is still pending.
- [x] Commit and push the UI/docs checkpoint.

### Task 4: Final evidence and delivery

**Files:** No new files unless a required fix is found.

- [x] Review the complete diff for secret leakage, accidental ledger mutation, ownership gaps, and unrelated changes; preserve the baseline untracked `package-lock.json`.
- [ ] Complete final frontend validation; local suite/typecheck/lint/browser execution are blocked as recorded in Task 3, while backend tests/typecheck/lint already passed after the API checkpoint.
- [ ] Push the complete task branch, create one PR through `E:\CodexGlobal\bin\codex-pr.ps1` with `Refs #126`, and verify its body and head.
- [ ] Wait for all required CI checks to become green, then add `/orcauditor review` with `MSYS_NO_PATHCONV=1`; handle any findings with regression tests and a bounded re-review.
- [ ] Do not merge, deploy, edit issue #126, or access PR #182; close every process and disposable container opened for this task.
