# Open Finance connection state

Applies to the server-configured Pluggy connection described in `open-finance-pluggy-backend.md`. Every endpoint requires authentication and answers only for `OPEN_FINANCE_USER_ID`.

- `GET /open-finance/provider/connection`: last successful sync, last failure, consent expiry and last successful consent check, item status, whether bills are offered, and pause state. If a consent metadata read fails before an expiry has been confirmed, movement sync can still succeed and this timestamp stays at the last successful check. After an expiry is confirmed, financial reads stay blocked until a later metadata read confirms renewal.
- `PUT /open-finance/provider/connection` with `{ "paused": true }`: stops every read of the provider, including previews of an already fetched snapshot.
- `DELETE /open-finance/provider/connection`: pauses and forgets provider accounts and card links. Ledger records and the audit trail are kept. Revoking the authorization itself is done in Meu Pluggy.
- `POST /open-finance/provider/sync`: the daily maintenance call, made when the app is opened. It re-reads a seven day window before the last successful sync, records status and the number of movements to review, and never writes ledger records. There is no server-side scheduler.
- When Pluggy confirms that consent has expired, sync and preview record the consent state and check time without requesting accounts, transactions, or bills. They preserve the last financial sync cursor, pending count, and bill availability. The preview answers with `consentExpired: true` and empty lists, and the review screen says so. The next check still reads the item first, so a renewal can resume data reads.
- If consent expires after metadata is read but before a financial page or retry, the incomplete snapshot is discarded and the last successful financial cursor is preserved.

The adapter makes up to three attempts for 429 and 5xx answers, honouring `Retry-After` up to ten seconds, and renews a revoked API key once. A connector that rejects the bills endpoint still returns accounts and transactions.

A pause, resume, or disconnect transition invalidates an earlier read: nothing from that stale result is stored on the item.
