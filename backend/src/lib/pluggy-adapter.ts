type Fetcher = typeof fetch;
type ShouldContinue = () => boolean | Promise<boolean>;

export type PluggyAccount = {
  id: string;
  type: string;
  [key: string]: unknown;
};

export type PluggyRecord = {
  id: string;
  [key: string]: unknown;
};

export type PluggyAccountRecords<T extends PluggyRecord> = {
  accountId: string;
  records: T[];
};

export type PluggySnapshot = {
  itemId: string;
  accounts: PluggyAccount[];
  transactions: PluggyAccountRecords<PluggyRecord>[];
  bills: PluggyAccountRecords<PluggyRecord>[];
  /** Connection state reported by the provider; null when it cannot be read. */
  item?: PluggyItemState | null;
  /** Credit accounts whose connector does not offer bills. */
  billsUnavailable?: string[];
};

export type PluggyItemState = {
  status: string | null;
  lastUpdatedAt: string | null;
  consentExpiresAt: string | null;
  checkedAt: string;
  /** Open Finance only; null until the provider has listed the resources. */
  hasResourcesPendingAuthorization?: boolean | null;
};

export type PluggyClientConfig = {
  clientId: string;
  clientSecret: string;
  itemId: string;
  baseUrl?: string;
  fetcher?: Fetcher;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
};

export class PluggyApiError extends Error {
  /** Item state confirmed before a financial read failed. */
  item?: PluggyItemState;

  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'PluggyApiError';
  }
}

export class PluggyRequestCancelledError extends Error {
  constructor() {
    super('Pluggy read invalidated by a connection change');
    this.name = 'PluggyRequestCancelledError';
  }
}

const API_BASE_URL = 'https://api.pluggy.ai';
const API_KEY_TTL_MS = 110 * 60 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 10_000;
const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 10_000;
const NO_BILLS_STATUSES = [400, 403, 404];

function retryDelayMs(response: Response, attempt: number, now: number) {
  const retryAfter = response.headers.get('retry-after');
  const seconds =
    retryAfter !== null && /^\d+$/.test(retryAfter.trim())
      ? Number(retryAfter)
      : Number.NaN;
  const retryDate =
    retryAfter !== null && Number.isNaN(seconds)
      ? Date.parse(retryAfter)
      : Number.NaN;
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Number.isNaN(retryDate)
      ? 1000 * attempt
      : retryDate - now;
  return Math.min(Math.max(delay, 0), MAX_WAIT_MS);
}

function objectOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluggyApiError('Pluggy returned an invalid response');
  }
  return value as Record<string, unknown>;
}

function recordsOf<T extends PluggyRecord>(value: unknown): T[] {
  if (!Array.isArray(value)) {
    throw new PluggyApiError('Pluggy returned an invalid page');
  }
  return value.map((record) => {
    const parsed = objectOf(record);
    if (typeof parsed.id !== 'string' || !parsed.id) {
      throw new PluggyApiError('Pluggy returned an invalid record');
    }
    return parsed as T;
  });
}

function pageCountOf(value: unknown): number {
  if (
    !Number.isInteger(value) ||
    Number(value) < 0 ||
    Number(value) > MAX_PAGES
  ) {
    throw new PluggyApiError('Pluggy returned an invalid page count');
  }
  return Number(value);
}

function accountPageOf(value: unknown): {
  results: PluggyAccount[];
  totalPages: number;
} {
  const page = objectOf(value);
  const results = recordsOf<PluggyAccount>(page.results).map((record) => {
    if (typeof record.type !== 'string' || !record.type) {
      throw new PluggyApiError('Pluggy returned an invalid account');
    }
    return record;
  });
  return { results, totalPages: pageCountOf(page.totalPages) };
}

function resultPageOf<T extends PluggyRecord>(
  value: unknown,
): {
  results: T[];
  totalPages: number;
} {
  const page = objectOf(value);
  return {
    results: recordsOf<T>(page.results),
    totalPages: pageCountOf(page.totalPages),
  };
}

function cursorPageOf<T extends PluggyRecord>(
  value: unknown,
): {
  results: T[];
  next: string | null;
} {
  const page = objectOf(value);
  if (page.next !== null && typeof page.next !== 'string') {
    throw new PluggyApiError('Pluggy returned an invalid cursor');
  }
  return {
    results: recordsOf<T>(page.results),
    next: page.next,
  };
}

/** An unread body keeps the connection busy; failing to drop it is harmless. */
async function release(response: Response) {
  await response.body?.cancel().catch(() => {});
}

export function createPluggyClient(config: PluggyClientConfig) {
  const fetcher = config.fetcher ?? fetch;
  const now = config.now ?? Date.now;
  const sleep =
    config.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const baseUrl = (config.baseUrl ?? API_BASE_URL).replace(/\/$/, '');
  if (
    !config.clientId.trim() ||
    !config.clientSecret.trim() ||
    !config.itemId.trim()
  ) {
    throw new Error('Pluggy server credentials and item ID are required');
  }

  let apiKey: string | null = null;
  let apiKeyExpiresAt = 0;
  let apiKeyRequest: Promise<string> | null = null;

  async function request(
    path: string,
    key?: string,
    body?: unknown,
    shouldContinue?: ShouldContinue,
  ): Promise<unknown> {
    let response: Response;
    for (let attempt = 1; ; attempt += 1) {
      if (shouldContinue && !(await shouldContinue())) {
        throw new PluggyRequestCancelledError();
      }
      try {
        response = await fetcher(`${baseUrl}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            accept: 'application/json',
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json' }),
            ...(key ? { 'X-API-KEY': key } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new PluggyApiError('Pluggy is unavailable');
      }
      const transient = response.status === 429 || response.status >= 500;
      if (!transient || attempt >= MAX_ATTEMPTS) break;
      const delay = retryDelayMs(response, attempt, now());
      await release(response);
      await sleep(delay);
    }

    if (!response.ok) {
      await release(response);
      throw new PluggyApiError('Pluggy request failed', response.status);
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new PluggyApiError(
        'Pluggy returned an invalid response',
        response.status,
      );
    }
  }

  async function getApiKey(shouldContinue?: ShouldContinue): Promise<string> {
    if (apiKey && apiKeyExpiresAt > now()) return apiKey;
    if (!apiKeyRequest) {
      apiKeyRequest = (async () => {
        const response = objectOf(
          await request(
            '/auth',
            undefined,
            {
              clientId: config.clientId,
              clientSecret: config.clientSecret,
            },
            shouldContinue,
          ),
        );
        if (typeof response.apiKey !== 'string' || !response.apiKey) {
          throw new PluggyApiError('Pluggy authentication failed');
        }
        apiKey = response.apiKey;
        apiKeyExpiresAt = now() + API_KEY_TTL_MS;
        return apiKey;
      })().finally(() => {
        apiKeyRequest = null;
      });
    }
    return apiKeyRequest;
  }

  async function get<T>(
    path: string,
    shouldContinue?: ShouldContinue,
  ): Promise<T> {
    const key = await getApiKey(shouldContinue);
    try {
      return (await request(path, key, undefined, shouldContinue)) as T;
    } catch (error) {
      if (!(error instanceof PluggyApiError) || error.status !== 401)
        throw error;
      // The key can be revoked before its local expiry.
      if (apiKey === key) apiKey = null;
      return (await request(
        path,
        await getApiKey(shouldContinue),
        undefined,
        shouldContinue,
      )) as T;
    }
  }

  async function getItem(
    shouldContinue?: ShouldContinue,
  ): Promise<PluggyItemState> {
    const item = objectOf(
      await get(`/items/${encodeURIComponent(config.itemId)}`, shouldContinue),
    );
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return {
      status: text(item.status),
      lastUpdatedAt: text(item.lastUpdatedAt),
      // An unparsable date would make the whole sync fail on write.
      consentExpiresAt: Number.isNaN(Date.parse(String(item.consentExpiresAt)))
        ? null
        : text(item.consentExpiresAt),
      checkedAt: new Date(now()).toISOString(),
      hasResourcesPendingAuthorization:
        typeof item.hasResourcesPendingAuthorization === 'boolean'
          ? item.hasResourcesPendingAuthorization
          : null,
    };
  }

  async function getAccounts(
    shouldContinue?: ShouldContinue,
  ): Promise<PluggyAccount[]> {
    const results: PluggyAccount[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        itemId: config.itemId,
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      const response = accountPageOf(
        await get(`/accounts?${query.toString()}`, shouldContinue),
      );
      results.push(...response.results);
      if (page >= response.totalPages) return results;
    }
    throw new PluggyApiError('Pluggy account pagination exceeded its limit');
  }

  async function getTransactions(
    accountId: string,
    dateFrom?: string,
    shouldContinue?: ShouldContinue,
  ): Promise<PluggyRecord[]> {
    const results: PluggyRecord[] = [];
    const initialQuery = new URLSearchParams({
      accountId,
      ...(dateFrom ? { dateFrom } : {}),
    });
    let path = `/v2/transactions?${initialQuery.toString()}`;
    const cursors = new Set<string>();

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = cursorPageOf<PluggyRecord>(
        await get(path, shouldContinue),
      );
      results.push(...response.results);
      if (response.next === null) return results;
      if (
        !response.next.startsWith('?') ||
        response.next.includes('#') ||
        cursors.has(response.next)
      ) {
        throw new PluggyApiError('Pluggy returned an invalid cursor');
      }
      cursors.add(response.next);
      path = `/v2/transactions${response.next}`;
    }
    throw new PluggyApiError(
      'Pluggy transaction pagination exceeded its limit',
    );
  }

  async function getBills(
    accountId: string,
    shouldContinue?: ShouldContinue,
  ): Promise<PluggyRecord[]> {
    const results: PluggyRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        accountId,
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      const response = resultPageOf<PluggyRecord>(
        await get(`/bills?${query.toString()}`, shouldContinue),
      );
      results.push(...response.results);
      if (page >= response.totalPages) return results;
    }
    throw new PluggyApiError('Pluggy bill pagination exceeded its limit');
  }

  async function getSnapshot(
    options: {
      since?: string;
      shouldContinue?: ShouldContinue;
      knownConsentExpiresAt?: string;
    } = {},
  ): Promise<PluggySnapshot> {
    const knownConsentExpiresAt = options.knownConsentExpiresAt
      ? Date.parse(options.knownConsentExpiresAt)
      : Number.NaN;
    const knownConsentExpired = () =>
      Number.isFinite(knownConsentExpiresAt) && knownConsentExpiresAt <= now();
    // Metadata outages only block reads after an expired consent was confirmed.
    let item: PluggyItemState | null;
    try {
      item = await getItem(options.shouldContinue);
    } catch (error) {
      if (error instanceof PluggyRequestCancelledError) throw error;
      if (knownConsentExpired()) throw error;
      item = null;
    }
    if (knownConsentExpired() && !item?.consentExpiresAt) {
      throw new PluggyApiError('Pluggy consent renewal could not be confirmed');
    }
    const expiredSnapshot = (expired: PluggyItemState): PluggySnapshot => ({
      itemId: config.itemId,
      accounts: [],
      transactions: [],
      bills: [],
      item: expired,
      billsUnavailable: [],
    });
    if (
      item?.consentExpiresAt &&
      Date.parse(item.consentExpiresAt) <= Date.parse(item.checkedAt)
    ) {
      return expiredSnapshot(item);
    }
    const effectiveConsentExpiresAt = item?.consentExpiresAt
      ? Date.parse(item.consentExpiresAt)
      : knownConsentExpiresAt;
    const shouldContinueFinancialRead = async () => {
      if (options.shouldContinue && !(await options.shouldContinue())) {
        return false;
      }
      return (
        !Number.isFinite(effectiveConsentExpiresAt) ||
        effectiveConsentExpiresAt > now()
      );
    };
    try {
      const accounts = await getAccounts(shouldContinueFinancialRead);
      const transactions: PluggyAccountRecords<PluggyRecord>[] = [];
      const bills: PluggyAccountRecords<PluggyRecord>[] = [];
      const billsUnavailable: string[] = [];

      for (const account of accounts) {
        transactions.push({
          accountId: account.id,
          records: await getTransactions(
            account.id,
            options.since,
            shouldContinueFinancialRead,
          ),
        });
        if (account.type === 'CREDIT') {
          try {
            bills.push({
              accountId: account.id,
              records: await getBills(account.id, shouldContinueFinancialRead),
            });
          } catch (error) {
            if (
              !(error instanceof PluggyApiError) ||
              !NO_BILLS_STATUSES.includes(error.status ?? 0)
            )
              throw error;
            billsUnavailable.push(account.id);
          }
        }
      }

      if (!(await shouldContinueFinancialRead())) {
        throw new PluggyRequestCancelledError();
      }

      return {
        itemId: config.itemId,
        accounts,
        transactions,
        bills,
        item,
        billsUnavailable,
      };
    } catch (error) {
      // Consent that lapses mid-read is a result to record, not a connection
      // change: report it like a consent that was already expired.
      if (error instanceof PluggyApiError && item) error.item = item;
      if (
        !(error instanceof PluggyRequestCancelledError) ||
        !(effectiveConsentExpiresAt <= now()) ||
        (options.shouldContinue && !(await options.shouldContinue()))
      ) {
        throw error;
      }
      if (!item?.consentExpiresAt) {
        throw new PluggyApiError('Pluggy consent expired during the read');
      }
      return expiredSnapshot({
        ...item,
        checkedAt: new Date(now()).toISOString(),
      });
    }
  }

  return { getAccounts, getTransactions, getBills, getSnapshot };
}

export function pluggyClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetcher?: Fetcher,
) {
  const clientId = env.PLUGGY_CLIENT_ID?.trim();
  const clientSecret = env.PLUGGY_CLIENT_SECRET?.trim();
  const itemId = env.PLUGGY_ITEM_ID?.trim();
  if (!clientId || !clientSecret || !itemId) {
    throw new Error('Pluggy server configuration is incomplete');
  }
  return createPluggyClient({
    clientId,
    clientSecret,
    itemId,
    ...(fetcher ? { fetcher } : {}),
  });
}

export function isOpenFinanceProviderEnabled(
  env: Record<string, string | undefined> = process.env,
) {
  return env.OPEN_FINANCE_ENABLED === 'true';
}

export function isOpenFinanceProviderOwner(
  userId: string,
  env: Record<string, string | undefined> = process.env,
) {
  const configuredUserId = env.OPEN_FINANCE_USER_ID?.trim();
  return Boolean(configuredUserId && userId === configuredUserId);
}
