import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

test('lost create response keeps the imported entry available for receipt confirmation', async () => {
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
  const globalKeys = [
    'window', 'document', 'navigator', 'location', 'history', 'HTMLElement',
    'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLFormElement',
    'Element', 'Node', 'Document', 'DocumentFragment', 'NodeFilter', 'getComputedStyle',
    'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'MutationObserver',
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
  const receiptRequests: Record<string, unknown>[] = [];
  let createRequests = 0;
  let createdEntry: Record<string, unknown> | undefined;
  let concurrentReceiptExists = false;
  let root: import('react-dom/client').Root | undefined;
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const waitFor = async (predicate: () => boolean, message: string) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (predicate()) return;
      await act(async () => { await tick(); });
    }
    assert.fail(message);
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
      if (method === 'GET' && config.url === '/expenses') return response(config, []);
      if (method === 'GET' && config.url === '/entries') {
        if (!createdEntry) return response(config, []);
        return response(config, [{
          ...createdEntry,
          updatedAt: '2026-12-15T12:00:00.000Z',
          receipts: concurrentReceiptExists
            ? [{
              id: 'receipt-concurrent',
              month: '2026-12',
              amount: 130,
              receivedAt: '2026-12-15T12:00:00.000Z',
              statementImportKey: null,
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
          updatedAt: '2026-12-14T12:00:00.000Z',
          receipts: [],
        };
        throw new AxiosError('Network Error', 'ERR_NETWORK', config);
      }
      if (method === 'POST' && config.url === '/entries/entry-imported/receipt-state') {
        receiptRequests.push(JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>);
        if (receiptRequests.length === 1) {
          concurrentReceiptExists = true;
          const conflictResponse = response(config, { message: 'Recebimento registrado em outra data.' }, 409);
          throw new AxiosError(
            'Request failed with status code 409',
            'ERR_BAD_REQUEST',
            config,
            undefined,
            conflictResponse,
          );
        }
        return response(config, {});
      }
      return response(config, []);
    };

    const { FileStatementImportDialog } = await import('@/components/expenses/file-statement-import-dialog');
    const { createRoot } = await import('react-dom/client');
    const host = browser.document.createElement('div') as unknown as HTMLDivElement;
    browser.document.body.appendChild(host as unknown as InstanceType<typeof browser.HTMLElement>);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(FileStatementImportDialog, { open: true, onOpenChange: () => {}, cards: [] }),
      ));
    });
    await waitFor(
      () => {
        const input = dom.querySelector<HTMLInputElement>('#statement-file');
        return Boolean(input && !input.disabled);
      },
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
    const conflictRetryButton = findButton('Tentar confirma');
    assert.ok(conflictRetryButton);
    await act(async () => { conflictRetryButton.click(); });
    await waitFor(
      () =>
        receiptRequests.length === 2 &&
        (browser.document.body.textContent?.includes('1 de 1') ?? false),
      'the import should show success only after the server confirms the receipt',
    );
    assert.equal(receiptRequests[1]?.receivedOn, '2026-12-14');
    assert.equal(
      receiptRequests[1]?.statementImportKey,
      receiptRequests[0]?.statementImportKey,
    );
    assert.equal(findButton('Tentar confirma'), undefined);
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
