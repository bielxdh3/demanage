import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';
import { queryKeys } from '@/lib/query-keys';

test('row confirmations reuse the reviewed snapshot, distinguish equal card purchases, and invalidate changed ledger domains', async () => {
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
  const globals = {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  const originalAdapter = api.defaults.adapter;
  const queryClient = new QueryClient();
  queryClient.setQueryData(queryKeys.expenses, []);
  queryClient.setQueryData(queryKeys.entries, []);
  queryClient.setQueryData(queryKeys.openFinanceConnection, {});
  let previewFails = false;
  let importFails = false;
  let previewCurrencyCode: string | null = 'USD';
  let showEqualCreditPurchases = false;
  let writes = 0;
  let gate: Promise<void> | null = null;
  let cardFails = false;
  let consentExpired = false;
  let showDuplicates = true;
  let sent: unknown;
  const previewRefreshes: boolean[] = [];
  const importedKeys = new Set<string>();
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const reply = (data: unknown) => ({
      config,
      data,
      status: 200,
      statusText: 'OK',
      headers: {},
    });
    if (config.method !== 'get' || config.url?.endsWith('/preview')) await gate;
    if (cardFails && config.method === 'put') throw new Error('rejected');
    if (config.url === '/open-finance/provider')
      return reply({ available: true });
    if (config.url === '/cards')
      return reply([
        {
          id: 'card-1',
          name: 'Visa Azul',
          limit: null,
          closingDay: null,
          expiresAt: null,
          lastInvoicedOn: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          committed: 0,
        },
        {
          id: 'card-2',
          name: 'Mastercard Viagem',
          limit: null,
          closingDay: null,
          expiresAt: null,
          lastInvoicedOn: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          committed: 0,
        },
      ]);
    if (config.url === '/open-finance/provider/import') {
      if (importFails) throw new Error('rejected');
      writes += 1;
      const payload = JSON.parse(String(config.data)) as {
        providerImportKey: string;
      };
      sent = payload;
      importedKeys.add(payload.providerImportKey);
      return reply({});
    }
    if (config.url === '/open-finance/provider/preview') {
      previewRefreshes.push(
        (config.params as { refresh?: unknown } | undefined)?.refresh === true,
      );
      if (previewFails) throw new Error('bank offline');
      if (consentExpired)
        return reply({
          syncedAt: '2026-12-21T12:00:00.000Z',
          consentExpired: true,
          accounts: [],
          transactions: [],
        });
      return reply({
        syncedAt: '2026-12-20T12:00:00.000Z',
        accounts: [
          {
            id: 'account-1',
            type: 'BANK',
            name: 'Conta fictícia',
            balance: 123.45,
            currencyCode: previewCurrencyCode,
            cardId: null,
          },
          ...(showEqualCreditPurchases
            ? [
                {
                  id: 'credit-account-1',
                  type: 'CREDIT',
                  name: 'Conta Banco Azul',
                  balance: 0,
                  currencyCode: previewCurrencyCode,
                  cardId: 'card-1',
                },
                {
                  id: 'credit-account-2',
                  type: 'CREDIT',
                  name: 'Conta Banco Viagem',
                  balance: 0,
                  currencyCode: previewCurrencyCode,
                  cardId: 'card-2',
                },
              ]
            : []),
        ],
        transactions: [
          ...(showEqualCreditPurchases
            ? [
                {
                  accountId: 'credit-account-1',
                  date: '2026-12-19',
                  description: 'Same purchase',
                  amount: '-55.00',
                  currencyCode: previewCurrencyCode,
                  providerImportKey: 'key-credit-1',
                  fingerprint: 'print-credit-1',
                  reconciliation: 'new',
                  candidates: [],
                },
                {
                  accountId: 'credit-account-2',
                  date: '2026-12-19',
                  description: 'Same purchase',
                  amount: '-55.00',
                  currencyCode: previewCurrencyCode,
                  providerImportKey: 'key-credit-2',
                  fingerprint: 'print-credit-2',
                  reconciliation: 'new',
                  candidates: [],
                },
              ]
            : []),
          {
            accountId: 'account-1',
            date: '2026-12-19',
            description: 'Mercado ficticio',
            amount: '-10.00',
            currencyCode: previewCurrencyCode,
            providerImportKey: 'key-1',
            fingerprint: 'print-1',
            reconciliation: importedKeys.has('key-1') ? 'duplicate' : 'new',
            candidates: [],
          },
          {
            accountId: 'account-1',
            date: '2026-12-18',
            description: 'PIX ficticio',
            amount: '-25.00',
            currencyCode: previewCurrencyCode,
            providerImportKey: 'key-2',
            fingerprint: 'print-2',
            reconciliation: importedKeys.has('key-2')
              ? 'duplicate'
              : 'review_match',
            candidates: [
              {
                id: 'expense-1',
                kind: 'expense',
                name: 'Farmacia ficticia',
                date: '2026-12-18',
              },
            ],
          },
          {
            accountId: 'account-1',
            date: '2026-12-17',
            description: 'Reembolso ficticio',
            amount: '25.00',
            currencyCode: previewCurrencyCode,
            providerImportKey: 'key-3',
            fingerprint: 'print-3',
            reconciliation: importedKeys.has('key-3') ? 'duplicate' : 'new',
            candidates: [],
          },
          ...(showDuplicates
            ? [
                {
                  accountId: 'account-1',
                  date: '2026-12-15',
                  description: 'Compra repetida',
                  amount: '-100.00',
                  currencyCode: previewCurrencyCode,
                  providerImportKey: 'key-6',
                  fingerprint: 'print-6',
                  reconciliation: 'review_possible_duplicate',
                  candidates: [1, 2, 3, 4, 5, 6, 7].map((index) => ({
                    id: `expense-dup-${index}`,
                    kind: 'expense',
                    name: `Importada ${index}`,
                    date: '2026-12-15',
                  })),
                },
              ]
            : []),
          {
            accountId: 'account-1',
            date: '2026-12-16',
            description: 'Compra ambígua',
            amount: '-9.00',
            currencyCode: previewCurrencyCode,
            providerImportKey: 'key-5',
            fingerprint: 'print-5',
            reconciliation: 'ambiguous',
            candidates: [
              {
                id: 'expense-7',
                kind: 'expense',
                name: 'Padaria do banco',
                date: '2026-12-16',
                imported: true,
              },
              {
                id: 'expense-8',
                kind: 'expense',
                name: 'Padaria anotada',
                date: '2026-12-16',
              },
            ],
          },
          {
            accountId: 'account-1',
            date: '2026-12-10',
            description: 'Crédito aguarda confirmação',
            amount: '56.78',
            currencyCode: previewCurrencyCode,
            providerImportKey: 'key-4',
            fingerprint: 'print-4',
            reconciliation: 'review_pending_receipt',
            candidates: [
              {
                id: 'entry-1',
                kind: 'entry',
                name: 'Entrada manual',
                date: '2026-12-10',
              },
            ],
          },
        ],
      });
    }
    return reply([]);
  };

  const { createRoot } = await import('react-dom/client');
  const { OpenFinanceProviderSection } =
    await import('@/components/integrations/open-finance-provider-section');
  const host = dom.createElement('div');
  dom.body.appendChild(host);
  const root = createRoot(host);
  const settle = () =>
    act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
  const button = (label: string) =>
    [...dom.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label,
    );
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, `button "${label}" not found`);
    await act(async () => {
      target.focus();
      target.click();
    });
    await settle();
  };
  const clickInRow = async (description: string, label: string) => {
    const row = [...dom.querySelectorAll('li')].find((item) =>
      item.textContent?.includes(description),
    );
    const target = [...(row?.querySelectorAll('button') ?? [])].find(
      (item) => item.textContent?.trim() === label,
    );
    assert.ok(target, `button "${label}" not found for "${description}"`);
    await act(async () => {
      target.focus();
      target.click();
    });
    await settle();
  };

  // happy-dom keeps focus on a button that becomes disabled; browsers drop it.
  const failWhileBlurred = async (
    target: HTMLButtonElement | HTMLSelectElement,
    start: () => void,
  ) => {
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await act(async () => {
      target.focus();
      start();
    });
    assert.equal(target.disabled, true);
    target.disabled = false;
    target.blur();
    target.disabled = true;
    assert.ok(dom.activeElement !== target);
    release();
    gate = null;
    await settle();
  };

  try {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OpenFinanceProviderSection),
        ),
      );
    });
    await settle();
    previewFails = true;
    await failWhileBlurred(button('Revisar importação')!, () =>
      button('Revisar importação')!.click(),
    );
    assert.ok(
      dom.activeElement === button('Revisar importação'),
      'focus returns to the review button when the read fails',
    );
    previewFails = false;
    previewRefreshes.length = 0;
    await click('Revisar importação');
    assert.deepEqual(previewRefreshes, [true]);
    assert.equal(
      queryClient.getQueryState(queryKeys.openFinanceConnection)?.isInvalidated,
      true,
      'the daily sync card on this page shows the pending count of this read',
    );
    const accounts = dom.querySelector(
      'ul[aria-label="Contas conectadas"]',
    )?.textContent;
    const firstRow = [
      ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] li'),
    ].find((item) =>
      item.textContent?.includes('Mercado ficticio'),
    )?.textContent;
    // Long action labels must wrap inside a 320px wide screen.
    const actions = [
      ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] button'),
    ];
    assert.ok(actions.length > 0);
    for (const action of actions) {
      const classes = action.className.split(/\s+/);
      assert.ok(classes.includes('whitespace-normal'), action.className);
      assert.ok(classes.includes('h-auto'), action.className);
      assert.ok(!classes.includes('whitespace-nowrap'), action.className);
    }
    const ambiguous = [
      ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] > li'),
    ].find((item) => item.textContent?.includes('Compra ambígua'));
    assert.match(ambiguous?.textContent ?? '', /Já importada do banco.*Padaria do banco/);
    assert.match(ambiguous?.textContent ?? '', /Lançamento manual.*Padaria anotada/);
    assert.equal(ambiguous?.querySelectorAll('button').length, 0);
    const repeated = [
      ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] > li'),
    ].find((item) => item.textContent?.includes('Compra repetida'));
    const listed = [...(repeated?.querySelectorAll('li') ?? [])].map(
      (item) => item.textContent,
    );
    assert.equal(listed.length, 5);
    assert.equal(
      listed[1],
      'Já importada do banco: despesa “Importada 2”, de 15/12/2026',
    );
    const [expand, anyway] = [...(repeated?.querySelectorAll('button') ?? [])];
    assert.equal(expand?.textContent, 'Mostrar mais 2');
    assert.equal(expand?.getAttribute('aria-expanded'), 'false');
    await act(async () => expand.click());
    assert.equal(expand.getAttribute('aria-expanded'), 'true');
    assert.equal(expand.textContent, 'Mostrar menos');
    const all = [...(repeated?.querySelectorAll('li') ?? [])];
    assert.equal(all.length, 7);
    assert.match(all[6]?.textContent ?? '', /Importada 7/);
    assert.match(anyway?.textContent ?? '', /Importar mesmo assim/);
    const describedBy = anyway?.getAttribute('aria-describedby') ?? '';
    assert.match(
      dom.getElementById(describedBy)?.textContent ?? '',
      /Importada 5/,
    );
    await act(async () => anyway?.click());
    await settle();
    assert.deepEqual(
      (sent as { candidateIds?: string[] }).candidateIds,
      [1, 2, 3, 4, 5, 6, 7].map((index) => `expense-dup-${index}`),
    );
    writes = 0;
    importedKeys.delete('key-6');
    // Clears the invalidation this extra confirmation left behind.
    queryClient.setQueryData(queryKeys.expenses, []);
    showDuplicates = false;
    await click('Revisar importação');
    previewRefreshes.length = 1;
    assert.match(accounts ?? '', /US\$/);
    assert.match(accounts ?? '', /123,45/);
    assert.doesNotMatch(accounts ?? '', /R\$/);
    assert.match(firstRow ?? '', /US\$/);
    assert.match(firstRow ?? '', /10,00/);
    assert.doesNotMatch(firstRow ?? '', /R\$/);
    const link = button('Vincular ao lançamento existente');
    assert.ok(link);
    assert.match(
      link.closest('li')?.textContent ?? '',
      /despesa “Farmacia ficticia”, de 18\/12\/2026/,
      'the record to be linked is on screen before confirming',
    );
    assert.match(link.getAttribute('aria-label') ?? '', /Farmacia ficticia/);
    const waitingRow = [
      ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] li'),
    ].find((item) => item.textContent?.includes('Crédito aguarda confirmação'));
    assert.match(
      waitingRow?.textContent ?? '',
      /Entrada avulsa aguardando recebimento: confirme em Entradas e atualize a revisão antes de vincular/,
    );
    assert.match(
      waitingRow?.textContent ?? '',
      /entrada “Entrada manual”, de 10\/12\/2026/,
    );
    assert.equal(
      waitingRow?.querySelector('button'),
      null,
      'a credit is not linked while its entry has no receipt recorded',
    );
    importFails = true;
    const failedButton = button('Importar')!;
    await failWhileBlurred(failedButton, () => failedButton.click());
    assert.ok(
      dom.activeElement === failedButton,
      'focus returns to the row button when its action fails',
    );
    const failed = dom.querySelector('[role="alert"]');
    assert.ok(failed);
    assert.ok(
      failed.closest('li') === button('Importar')?.closest('li'),
      'a row failure is shown on the row, not at the top of a long list',
    );
    assert.equal(
      queryClient.getQueryState(queryKeys.expenses)?.isInvalidated,
      false,
    );
    assert.equal(
      queryClient.getQueryState(queryKeys.entries)?.isInvalidated,
      false,
    );
    importFails = false;

    await clickInRow('Mercado ficticio', 'Importar');
    assert.equal(writes, 1);
    assert.deepEqual(
      sent,
      {
        providerImportKey: 'key-1',
        fingerprint: 'print-1',
        reconciliation: 'new',
        candidateId: null,
        candidateIds: [],
        cardId: null,
      },
      'the confirmation names the action that was on screen',
    );
    assert.deepEqual(previewRefreshes, [true, false]);
    assert.equal(
      dom.querySelector('[role="status"]')?.textContent,
      'Movimentação registrada.',
    );
    assert.equal(
      button('Importar')
        ?.closest('li')
        ?.textContent?.includes('Reembolso ficticio'),
      true,
    );
    assert.equal(
      queryClient.getQueryState(queryKeys.expenses)?.isInvalidated,
      true,
    );
    assert.equal(
      (dom.activeElement as HTMLElement | null)?.textContent?.trim(),
      'Vincular ao lançamento existente',
      'focus advances to the next actionable row after the preview updates',
    );

    await clickInRow('PIX ficticio', 'Vincular ao lançamento existente');
    assert.equal(writes, 2);
    assert.deepEqual(previewRefreshes, [true, false, false]);
    assert.equal(button('Vincular ao lançamento existente'), undefined);
    assert.equal(
      (dom.activeElement as HTMLElement | null)
        ?.closest('li')
        ?.textContent?.includes('Reembolso ficticio'),
      true,
      'focus advances to the next actionable row after linking a candidate',
    );

    previewFails = true;
    await clickInRow('Reembolso ficticio', 'Importar');
    assert.equal(writes, 3);
    assert.deepEqual(previewRefreshes, [true, false, false, false]);
    assert.equal(
      dom.querySelector('[role="status"]')?.textContent,
      'Movimentação registrada.',
    );
    assert.match(
      dom.querySelector('[role="alert"]')?.textContent ?? '',
      /prévia não pôde ser atualizada/,
    );
    assert.equal(
      button('Importar'),
      undefined,
      'stale row must not stay actionable',
    );
    assert.ok(
      dom.activeElement === button('Revisar importação'),
      'focus moves to the persistent refresh action when the updated list is unavailable',
    );
    assert.equal(
      queryClient.getQueryState(queryKeys.expenses)?.isInvalidated,
      true,
    );
    assert.equal(
      queryClient.getQueryState(queryKeys.entries)?.isInvalidated,
      true,
    );

    previewFails = false;
    previewCurrencyCode = null;
    await click('Revisar importação');
    assert.deepEqual(previewRefreshes, [true, false, false, false, true]);
    assert.equal(dom.querySelector('[role="alert"]'), null);
    assert.equal(button('Importar'), undefined);
    assert.match(
      dom.querySelector('ul[aria-label="Contas conectadas"]')?.textContent ??
        '',
      /moeda não informada/i,
    );
    assert.match(
      [
        ...dom.querySelectorAll('ul[aria-label="Movimentações do banco"] li'),
      ].find((item) => item.textContent?.includes('Mercado ficticio'))
        ?.textContent ?? '',
      /moeda não informada/i,
    );

    importedKeys.clear();
    await click('Revisar importação');
    await clickInRow('Reembolso ficticio', 'Importar');
    assert.ok(
      dom.activeElement === button('Revisar importação'),
      'focus moves to the persistent refresh action after the last actionable row',
    );

    showEqualCreditPurchases = true;
    previewCurrencyCode = 'BRL';
    const reviewButton = [...dom.querySelectorAll('button')].find((item) =>
      item.textContent?.startsWith('Revisar'),
    );
    assert.ok(reviewButton);
    await act(async () => {
      reviewButton.click();
    });
    await settle();
    const select = dom.querySelector('select')!;
    cardFails = true;
    await failWhileBlurred(select, () => {
      select.value = 'card-2';
      select.dispatchEvent(
        new browser.Event('change', { bubbles: true }) as unknown as Event,
      );
    });
    assert.ok(
      dom.activeElement === select,
      'focus returns to the card select when linking fails',
    );

    const equalCreditRows = [...dom.querySelectorAll('li')].filter((item) =>
      item.textContent?.includes('Same purchase'),
    );
    assert.equal(equalCreditRows.length, 2);
    assert.ok(
      equalCreditRows.every(
        (item) =>
          item.textContent?.includes('19/12/2026') &&
          item.textContent.includes('55,00'),
      ),
      'both purchases have the same date and amount',
    );
    assert.match(
      equalCreditRows[0]?.textContent ?? '',
      /Conta de origem: Conta Banco Azul.*Cart.o de destino no deManage: Visa Azul/s,
    );
    assert.match(
      equalCreditRows[1]?.textContent ?? '',
      /Conta de origem: Conta Banco Viagem.*Cart.o de destino no deManage: Mastercard Viagem/s,
    );
    const duplicatePurchaseActions = equalCreditRows.map((item) =>
      item.querySelector('button')?.getAttribute('aria-label'),
    );
    assert.ok(duplicatePurchaseActions[0]);
    assert.ok(duplicatePurchaseActions[1]);
    assert.match(
      duplicatePurchaseActions[0] ?? '',
      /Conta Banco Azul.*Visa Azul/,
    );
    assert.match(
      duplicatePurchaseActions[1] ?? '',
      /Conta Banco Viagem.*Mastercard Viagem/,
    );
    assert.notEqual(
      duplicatePurchaseActions[0],
      duplicatePurchaseActions[1],
      'the two identical purchases have distinct accessible confirmation names',
    );

    // A live region only announces reliably if it exists before its text does.
    const liveRegion = dom.querySelector('section [role="status"]')!;
    consentExpired = true;
    await click('Revisar importação');
    const expired = dom.querySelector('section')?.textContent ?? '';
    assert.match(liveRegion.textContent ?? '', /autorização do banco venceu/);
    assert.doesNotMatch(expired, /não devolveu movimentações|Última consulta/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    api.defaults.adapter = originalAdapter;
    await browser.happyDOM.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
