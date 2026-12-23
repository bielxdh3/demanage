# Pluggy server-side preview

The backend contains a read-only Pluggy adapter for sandbox verification. It uses the Pluggy REST API from the server, reads every account page, follows the v2 transaction cursor, and reads every credit-card bill page. Provider client credentials are never accepted by an API request.

The adapter stays disabled unless `OPEN_FINANCE_ENABLED=true`. For an authorized sandbox run, configure `OPEN_FINANCE_USER_ID`, `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, and `PLUGGY_ITEM_ID` in the backend environment. The configured item is restricted to that user. Never put the credentials in frontend configuration or logs.

Authenticated endpoints:

- `GET /open-finance/provider/preview` reads accounts, transactions, and bills, returns reconciliation suggestions (each candidate carries the ledger record name and date, shown before a link is confirmed), and writes only provider mapping and audit rows. It does not create or modify ledger records. For ten minutes, later previews rebuild decisions from the server-held snapshot; `?refresh=true` or snapshot expiry requests fresh provider data.
- `GET /open-finance/provider` reports whether the connection is available to the authenticated user.
- `POST /open-finance/provider/import` records one reviewed movement. Send `{ "providerImportKey": "...", "fingerprint": "...", "reconciliation": "new" | "review_possible_bill" | "review_match", "candidateId": string | null, "cardId": string | null }`, echoing the previewed row and its account; value, date and account are read from the server-held snapshot, never from the request. The match is recomputed under the user write lock, and a different action, candidate or card returns `409`. A new debit becomes a one-off expense (on the linked card for credit accounts), a new bank credit becomes a received one-off income, and a single exact match only links the existing record without changing it. Replays are no-ops.

- `PUT /open-finance/provider/accounts/:accountId/card` links a provider credit account to a Card owned by the authenticated user. Send `{ "cardId": "..." }` to link or `{ "cardId": null }` to unlink.

Stable provider import keys and content fingerprints are stored separately from file-import keys. Exact posted BRL transactions can be suggested against one-off `Expense` or `Entry` rows for human review. A one-off income is linkable only after its receipt is recorded; until then the row stays held with instructions to confirm it manually in Entradas and refresh the review. Pending rows, ambiguous matches, card-account credits, unsupported currencies, and bank debits matching a card invoice remain unresolved. No provider result is written to the ledger by the preview endpoint. Rows that match a recurring record or a split part, or that changed after import, are held for manual review. A bank debit that only equals a provider bill total, or only mentions an invoice or a card, is reported as `review_possible_bill` and is imported only when the user confirms it is another expense.

Unit tests use only synthetic provider responses. No real account, credential, or provider request is part of the default development flow. The real-provider acceptance gate in `plans.md` remains `[HUMAN]`.
