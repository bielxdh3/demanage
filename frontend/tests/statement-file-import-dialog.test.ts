import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

test('reopening after a conflicting receipt keeps the lost create pending until marked', async () => {
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
  const globalKeys = [
    'window', 'document', 'navigator', 'location', 'history', 'HTMLElement',
    'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLFormElement',
    'Element', 'Node', 'Document', 'DocumentFragment', 'NodeFilter', 'getComputedStyle',
    'Event', 'EventTarget', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'MutationObserver',
    'CustomEvent', 'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of globalKeys) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === 'IS_REACT_ACT_ENVIRONMENT'
      ? true
      : key === 'window'
        ? browser
        : (browser as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const originalAdapter = api.defaults.adapter;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let expenseReads = 0;
  let entryReads = 0;
  const receiptRequests: Record<string, unknown>[] = [];
  const paymentRequests: Record<string, unknown>[] = [];
  let createRequests = 0;
  let createdEntry: Record<string, unknown> | undefined;
  let concurrentReceiptExists = false;
  let receiptDate: string | null = null;
  let receiptImportKey: string | null = null;
  let entryUpdatedAt = '2026-12-14T12:00:00.000Z';
  let dialogOpen = true;
  let root: import('react-dom/client').Root | undefined;
  const waitFor = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${message} (timed out after 5000ms)`);
  };
  const waitForFileInputAfterReload = async (
    previousExpenseReads: number,
    previousEntryReads: number,
    message: string,
  ) => {
    await waitFor(() => {
      const input = dom.querySelector<HTMLInputElement>('#statement-file');
      return expenseReads > previousExpenseReads &&
        entryReads > previousEntryReads &&
        Boolean(input && !input.disabled);
    }, message);
  };
  const response = (config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse => ({
    config,
    data,
    status,
    statusText: status === 200 ? 'OK' : 'Conflict',
    headers: {},
  });

  try {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      const method = config.method?.toUpperCase();
      if (method === 'GET' && config.url === '/expenses') {
        expenseReads += 1;
        return response(config, [{
          id: 'expense-pix-40',
          name: 'Conta de luz',
          amount: 40,
          category: 'outro',
          frequency: 'mensal',
          cardId: null,
          dueDay: 14,
          startsAt: '2026-01-14T00:00:00.000Z',
          endsAt: null,
          notes: null,
          splits: [{ kind: 'pix', cardId: null, percent: 100, amount: 40 }],
          payments: [],
        }]);
      }
      if (method === 'GET' && config.url === '/entries') {
        entryReads += 1;
        if (!createdEntry) return response(config, []);
        return response(config, [{
          ...createdEntry,
          updatedAt: entryUpdatedAt,
          receipts: concurrentReceiptExists
            ? [{
              id: 'receipt-concurrent',
              month: '2026-12',
              amount: 130,
              receivedAt: `${receiptDate}T12:00:00.000Z`,
              statementImportKey: receiptImportKey,
            }]
            : [],
        }]);
      }
      if (method === 'POST' && config.url === '/entries') {
        createRequests += 1;
        const payload = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        createdEntry = {
          ...payload,
          id: 'entry-imported',
          amount: 130,
          type: 'outro',
          frequency: 'unica',
          date: '2026-12-14',
          updatedAt: entryUpdatedAt,
          receipts: [],
        };
        throw new AxiosError('Network Error', 'ERR_NETWORK', config);
      }
      if (method === 'POST' && config.url === '/entries/entry-imported/receipt-state') {
        const request = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        receiptRequests.push(request);
        if (!concurrentReceiptExists) {
          concurrentReceiptExists = true;
          receiptDate = '2026-12-15';
          entryUpdatedAt = '2026-12-15T12:00:00.000Z';
        }
        if (receiptDate !== request.receivedOn) {
          const conflictResponse = response(config, { message: 'Recebimento registrado em outra data.' }, 409);
          throw new AxiosError(
            'Request failed with status code 409',
            'ERR_BAD_REQUEST',
            config,
            undefined,
            conflictResponse,
          );
        }
        receiptImportKey = typeof request.statementImportKey === 'string'
          ? request.statementImportKey
          : null;
        entryUpdatedAt = '2026-12-16T12:00:00.000Z';
        return response(config, {});
      }
      if (method === 'POST' && config.url === '/expenses/expense-pix-40/pay') {
        paymentRequests.push(JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>);
        return response(config, {
          id: 'expense-pix-40',
          name: 'Conta de luz',
          amount: 40,
          category: 'outro',
          frequency: 'mensal',
          cardId: null,
          dueDay: 14,
          startsAt: '2026-01-14T00:00:00.000Z',
          endsAt: null,
          notes: null,
          payments: [{ month: '2026-12', amount: 40, paidAt: '2026-12-14T12:00:00.000Z' }],
        });
      }
      return response(config, []);
    };

    const { FileStatementImportDialog } = await import('@/components/expenses/file-statement-import-dialog');
    const { createRoot } = await import('react-dom/client');
    const host = browser.document.createElement('div') as unknown as HTMLDivElement;
    browser.document.body.appendChild(host as unknown as InstanceType<typeof browser.HTMLElement>);
    root = createRoot(host);
    const renderDialog = async () => {
      await act(async () => {
        root!.render(createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FileStatementImportDialog, {
            open: dialogOpen,
            onOpenChange: () => {},
            cards: [],
          }),
        ));
      });
    };
    await renderDialog();
    await waitForFileInputAfterReload(
      0,
      0,
      'statement file input should be enabled after expense and entry queries load',
    );

    const accountInput = dom.querySelector<HTMLInputElement>('#statement-account');
    const fileInput = dom.querySelector<HTMLInputElement>('#statement-file');
    assert.ok(accountInput);
    assert.ok(fileInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(accountInput, 'conta-sintetica');
      accountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
    });

    const file = new browser.File([
      'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    ], 'statement.csv', { type: 'text/csv' }) as unknown as File;
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
    });
    await waitFor(
      () => browser.document.body.textContent?.includes('Freelance exemplo') ?? false,
      'parsed statement row should be visible',
    );

    const buttons = () => [...browser.document.body.querySelectorAll('button')];
    const findButton = (text: string) => buttons().find((button) => button.textContent?.includes(text));
    const applyButton = findButton('Aplicar 1 linhas exibidas');
    assert.ok(applyButton);
    await act(async () => { applyButton.click(); });
    await waitFor(
      () =>
        createRequests === 1 &&
        (browser.document.body.textContent?.includes('Importada') ||
          browser.document.body.textContent?.includes('Tentar confirma')),
      'the saved entry should appear after the creation response is lost',
    );

    assert.equal(receiptRequests.length, 0);
    assert.match(browser.document.body.textContent ?? '', /0 de 1/);
    const retryButton = findButton('Tentar confirma');
    assert.ok(retryButton, 'the saved but unreceived entry should remain available for confirmation');
    await act(async () => { retryButton.click(); });
    await waitFor(
      () =>
        receiptRequests.length === 1 &&
        (browser.document.body.textContent?.includes(
          'Recebimento registrado em outra data.',
        ) ?? false),
      'receipt retry should keep the row pending when the server reports a different receipt date',
    );

    assert.equal(createRequests, 1);
    assert.equal(receiptRequests[0]?.receivedOn, '2026-12-14');
    assert.equal(typeof receiptRequests[0]?.statementImportKey, 'string');
    assert.match(browser.document.body.textContent ?? '', /0 de 1/);

    const expenseReadsBeforeFirstReopen = expenseReads;
    const entryReadsBeforeFirstReopen = entryReads;
    dialogOpen = false;
    await renderDialog();
    dialogOpen = true;
    await renderDialog();
    await waitForFileInputAfterReload(
      expenseReadsBeforeFirstReopen,
      entryReadsBeforeFirstReopen,
      'statement file input should be enabled after reopening and reloading entries',
    );

    const reopenedAccountInput = dom.querySelector<HTMLInputElement>('#statement-account');
    const reopenedFileInput = dom.querySelector<HTMLInputElement>('#statement-file');
    assert.ok(reopenedAccountInput);
    assert.ok(reopenedFileInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(reopenedAccountInput, 'conta-sintetica');
      reopenedAccountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
    });

    const reopenedFile = new browser.File([
      'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    ], 'statement.csv', { type: 'text/csv' }) as unknown as File;
    Object.defineProperty(reopenedFileInput, 'files', { value: [reopenedFile], configurable: true });
    await act(async () => {
      reopenedFileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
    });
    await waitFor(
      () => browser.document.body.textContent?.includes('Freelance exemplo') ?? false,
      'the same statement row should be visible after reopening the dialog',
    );
    assert.match(browser.document.body.textContent ?? '', /0 de 1/);

    const reopenedRetryButton = findButton('Tentar confirma');
    assert.ok(
      reopenedRetryButton,
      'the pending receipt should remain confirmable after the dialog state resets',
    );
    await act(async () => { reopenedRetryButton.click(); });
    await waitFor(
      () =>
        receiptRequests.length === 2 &&
        (browser.document.body.textContent?.includes('Recebimento registrado em outra data.') ?? false),
      'the reopened row should remain pending when the server still reports a receipt conflict',
    );
    assert.match(browser.document.body.textContent ?? '', /0 de 1/);
    assert.equal(receiptRequests[1]?.receivedOn, '2026-12-14');
    assert.equal(
      receiptRequests[1]?.statementImportKey,
      receiptRequests[0]?.statementImportKey,
    );

    receiptDate = '2026-12-14';
    entryUpdatedAt = '2026-12-16T12:00:00.000Z';
    const resolvedConflictRetryButton = findButton('Tentar confirma');
    assert.ok(resolvedConflictRetryButton);
    await act(async () => { resolvedConflictRetryButton.click(); });
    await waitFor(
      () =>
        receiptRequests.length === 3 &&
        (browser.document.body.textContent?.includes('1 de 1') ?? false),
      'the row should finish only after the server persists the receipt marker',
    );
    assert.equal(createRequests, 1);
    assert.equal(receiptRequests[2]?.receivedOn, '2026-12-14');
    assert.equal(
      receiptRequests[2]?.statementImportKey,
      receiptRequests[0]?.statementImportKey,
    );
    assert.equal(receiptImportKey, receiptRequests[2]?.statementImportKey);
    assert.equal(findButton('Tentar confirma'), undefined);

    const expenseReadsBeforePaymentReopen = expenseReads;
    const entryReadsBeforePaymentReopen = entryReads;
    dialogOpen = false;
    await renderDialog();
    dialogOpen = true;
    await renderDialog();
    await waitForFileInputAfterReload(
      expenseReadsBeforePaymentReopen,
      entryReadsBeforePaymentReopen,
      'statement file input should be enabled before reviewing a monthly payment',
    );

    const paymentAccountInput = dom.querySelector<HTMLInputElement>('#statement-account');
    const paymentFileInput = dom.querySelector<HTMLInputElement>('#statement-file');
    assert.ok(paymentAccountInput);
    assert.ok(paymentFileInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(paymentAccountInput, 'conta-sintetica');
      paymentAccountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
    });

    const paymentFile = new browser.File([
      'date,description,amount\n2026-12-14,Conta de luz,-40.00',
    ], 'payment.csv', { type: 'text/csv' }) as unknown as File;
    Object.defineProperty(paymentFileInput, 'files', { value: [paymentFile], configurable: true });
    await act(async () => {
      paymentFileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
    });
    await waitFor(
      () => browser.document.body.textContent?.includes('Conta de luz') ?? false,
      'monthly PIX payment should be available for review',
    );
    const paymentDecision = dom.querySelector<HTMLSelectElement>('select[aria-label*="Conta de luz"]');
    assert.ok(paymentDecision);
    const selectSetter = Object.getOwnPropertyDescriptor(browser.HTMLSelectElement.prototype, 'value')?.set;
    assert.ok(selectSetter);
    await act(async () => {
      selectSetter.call(paymentDecision, 'match:expense-pix-40');
      paymentDecision.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
    });
    assert.equal(paymentDecision.value, 'match:expense-pix-40');
    const paymentApplyButton = findButton('Aplicar 1 linhas exibidas');
    assert.ok(paymentApplyButton);
    await act(async () => { paymentApplyButton.click(); });
    await waitFor(
      () => paymentRequests.length === 1,
      'the reviewed monthly payment should reach the API',
    );
    assert.equal(paymentRequests[0]?.month, '2026-12');
    assert.equal(paymentRequests[0]?.expectedAmountCents, 4000);
    assert.match(String(paymentRequests[0]?.statementImportKey), /^arquivo-import:[a-f0-9]{64}$/);
  } finally {
    if (root) await act(async () => { root!.unmount(); });
    queryClient.clear();
    api.defaults.adapter = originalAdapter;
    browser.close();
    await browser.happyDOM.abort();
    for (const key of globalKeys) {
      const descriptor = originals.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
