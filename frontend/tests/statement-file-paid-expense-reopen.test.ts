import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

test('reopening a paid monthly expense after delayed file reading does not pay a second exact match', async () => {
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
  const paymentRequests: { expenseId: string; body: Record<string, unknown> }[] = [];
  const paidPayment = {
    month: '2026-12',
    amount: 40,
    paidAt: '2026-12-14T12:00:00.000Z',
    statementImportKey: null as string | null,
  };
  let includePendingDuplicate = false;
  let open = true;
  let root: import('react-dom/client').Root | undefined;
  const waitFor = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(message);
  };
  const response = (
    config: InternalAxiosRequestConfig,
    data: unknown,
  ): AxiosResponse => ({ config, data, status: 200, statusText: 'OK', headers: {} });
  const expense = (id: string, payments: typeof paidPayment[]) => ({
    id,
    name: 'Conta de luz',
    amount: 40,
    category: 'outro',
    frequency: 'mensal',
    cardId: null,
    dueDay: 14,
    startsAt: '2026-01-14T00:00:00.000Z',
    endsAt: null,
    occurredAt: id === 'expense-pending' ? '2026-12-14' : undefined,
    notes: null,
    splits: [{ kind: 'pix', cardId: null, percent: 100, amount: 40 }],
    payments,
  });

  try {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      const method = config.method?.toUpperCase();
      if (method === 'GET' && config.url === '/expenses') {
        return response(config, [
          expense('expense-paid', [{ ...paidPayment }]),
          ...(includePendingDuplicate ? [expense('expense-pending', [])] : []),
        ]);
      }
      if (method === 'GET' && config.url === '/entries') return response(config, []);
      if (method === 'POST' && config.url?.startsWith('/expenses/') && config.url.endsWith('/pay')) {
        const expenseId = config.url.split('/')[2]!;
        const body = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        paymentRequests.push({ expenseId, body });
        if (expenseId === 'expense-paid' && typeof body.statementImportKey === 'string') {
          paidPayment.statementImportKey = body.statementImportKey;
        }
        return response(config, expense(expenseId, [{ ...paidPayment }]));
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
            open,
            onOpenChange: () => {},
            cards: [],
          }),
        ));
      });
    };
    const loadStatement = async (readDelayMs = 0) => {
      const accountInput = dom.querySelector<HTMLInputElement>('#statement-account');
      const fileInput = dom.querySelector<HTMLInputElement>('#statement-file');
      assert.ok(accountInput);
      assert.ok(fileInput);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
        assert.ok(setter);
        setter.call(accountInput, 'synthetic-account');
        accountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
      });
      const file = new browser.File([
        'date,description,amount\n2026-12-14,Conta de luz,-40.00',
      ], 'statement.csv', { type: 'text/csv' }) as unknown as File;
      if (readDelayMs > 0) {
        const arrayBuffer = file.arrayBuffer.bind(file);
        Object.defineProperty(file, 'arrayBuffer', {
          configurable: true,
          value: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, readDelayMs));
            return arrayBuffer();
          },
        });
      }
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
      });
      await waitFor(
        () => dom.body.textContent?.includes('Conta de luz') ?? false,
        'the statement row should load for review',
      );
    };
    const findButton = (text: string) =>
      [...dom.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.includes(text));

    await renderDialog();
    await waitFor(
      () => {
        const input = dom.querySelector<HTMLInputElement>('#statement-file');
        return Boolean(input && !input.disabled);
      },
      'the statement file input should be enabled after the expense query loads',
    );
    await loadStatement();

    const firstDecision = dom.querySelector<HTMLSelectElement>('select[aria-label*="Conta de luz"]');
    assert.ok(firstDecision);
    assert.equal(firstDecision.value, 'match:expense-paid');
    const firstApply = findButton('Aplicar 1 linhas exibidas');
    assert.ok(firstApply);
    await act(async () => { firstApply.click(); });
    await waitFor(
      () => paymentRequests.length === 1 || dom.body.textContent?.includes('Conciliada') === true,
      'the first application should finish against the already-paid occurrence',
    );

    includePendingDuplicate = true;
    open = false;
    await renderDialog();
    queryClient.clear();
    open = true;
    await renderDialog();
    await waitFor(
      () => {
        const input = dom.querySelector<HTMLInputElement>('#statement-file');
        return Boolean(input && !input.disabled);
      },
      'the statement file input should be enabled after reopening the dialog',
    );
    await loadStatement(100);

    const reopenedDecision = dom.querySelector<HTMLSelectElement>('select[aria-label*="Conta de luz"]');
    assert.ok(reopenedDecision);
    assert.equal(
      reopenedDecision.value,
      'ignore',
      'the persisted key should keep the re-opened row attached to its already-paid occurrence',
    );
    const reopenedApply = findButton('Aplicar 1 linhas exibidas');
    if (reopenedApply && !reopenedApply.disabled) {
      await act(async () => { reopenedApply.click(); });
    }

    assert.deepEqual(
      paymentRequests.map((request) => request.expenseId),
      ['expense-paid'],
      'reopening the same statement must retain the first paid occurrence instead of paying its exact pending duplicate',
    );
    assert.equal(typeof paidPayment.statementImportKey, 'string');
    assert.equal(paymentRequests[0]?.body.month, '2026-12');
    assert.equal(paymentRequests[0]?.body.expectedAmountCents, 4000);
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

test('reopening a statement reserves the marked month before matching another same-value line', async () => {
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
  const payments: {
    month: string;
    amount: number;
    paidAt: string;
    statementImportKey: string | null;
  }[] = [
    {
      month: '2026-12',
      amount: 40,
      paidAt: '2026-12-02T12:00:00.000Z',
      statementImportKey: null,
    },
    {
      month: '2026-11',
      amount: 40,
      paidAt: '2026-11-30T12:00:00.000Z',
      statementImportKey: null,
    },
  ];
  const paymentRequests: Record<string, unknown>[] = [];
  let expenseReads = 0;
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
  const response = (
    config: InternalAxiosRequestConfig,
    data: unknown,
  ): AxiosResponse => ({ config, data, status: 200, statusText: 'OK', headers: {} });
  const expense = () => ({
    id: 'expense-monthly',
    name: 'Conta de luz',
    amount: 40,
    category: 'outro',
    frequency: 'mensal',
    cardId: null,
    dueDay: 2,
    startsAt: '2026-01-02T00:00:00.000Z',
    endsAt: null,
    notes: null,
    splits: [{ kind: 'pix', cardId: null, percent: 100, amount: 40 }],
    payments: payments.map((payment) => ({ ...payment })),
  });

  try {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      const method = config.method?.toUpperCase();
      if (method === 'GET' && config.url === '/expenses') {
        expenseReads += 1;
        return response(config, [expense()]);
      }
      if (method === 'GET' && config.url === '/entries') return response(config, []);
      if (method === 'POST' && config.url === '/expenses/expense-monthly/pay') {
        const request = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        paymentRequests.push(request);
        const payment = payments.find((candidate) => candidate.month === request.month);
        if (payment && typeof request.statementImportKey === 'string') {
          payment.statementImportKey = request.statementImportKey;
        }
        return response(config, expense());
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
    const uploadStatement = async (csv: string) => {
      const accountInput = dom.querySelector<HTMLInputElement>('#statement-account');
      const fileInput = dom.querySelector<HTMLInputElement>('#statement-file');
      assert.ok(accountInput);
      assert.ok(fileInput);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
        assert.ok(setter);
        setter.call(accountInput, 'synthetic-account');
        accountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
      });
      const file = new browser.File([csv], 'statement.csv', { type: 'text/csv' }) as unknown as File;
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
      });
      await waitFor(
        () => dom.querySelectorAll<HTMLSelectElement>('table select[aria-label*="Conta de luz"]').length > 0,
        'the statement rows should load for review',
      );
    };
    const findButton = (text: string) =>
      [...dom.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.includes(text));
    const setDecision = async (select: HTMLSelectElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(browser.HTMLSelectElement.prototype, 'value')?.set;
      assert.ok(setter);
      await act(async () => {
        setter.call(select, value);
        select.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
      });
    };

    await renderDialog();
    await waitFor(
      () => Boolean(dom.querySelector<HTMLInputElement>('#statement-file') &&
        !dom.querySelector<HTMLInputElement>('#statement-file')?.disabled),
      'the statement file input should be enabled after expense and entry queries load',
    );
    await uploadStatement('date,description,amount\n2026-12-01,Conta de luz,-40.00');

    const firstRow = dom.querySelector<HTMLSelectElement>('table select[aria-label*="Conta de luz"]');
    assert.ok(firstRow);
    const novemberOption = [...firstRow.options].find((option) => option.textContent?.includes('11/2026'));
    assert.ok(novemberOption, 'the November occurrence should be available for the first statement line');
    await setDecision(firstRow, novemberOption.value);
    const firstApply = findButton('Aplicar 1 linhas exibidas');
    assert.ok(firstApply);
    await act(async () => { firstApply.click(); });
    await waitFor(() => paymentRequests.length === 1, 'the November payment should be reconciled once');
    assert.equal(paymentRequests[0]?.month, '2026-11');
    assert.equal(typeof paymentRequests[0]?.statementImportKey, 'string');

    dialogOpen = false;
    await renderDialog();
    queryClient.clear();
    dialogOpen = true;
    await renderDialog();
    await waitFor(
      () => expenseReads >= 2 && Boolean(dom.querySelector<HTMLInputElement>('#statement-file') &&
        !dom.querySelector<HTMLInputElement>('#statement-file')?.disabled),
      'expenses should reload when the dialog is reopened',
    );
    await uploadStatement(
      'date,description,amount\n2026-12-01,Conta de luz,-40.00\n2026-12-02,Conta de luz,-40.00',
    );

    const reopenedRows = dom.querySelectorAll<HTMLSelectElement>('table select[aria-label*="Conta de luz"]');
    assert.equal(reopenedRows.length, 2);
    const pendingRow = reopenedRows[1];
    assert.ok(pendingRow);
    const decemberOption = [...pendingRow.options].find((option) =>
      option.value.startsWith('match:') && option.textContent?.includes('12/2026'),
    );
    assert.ok(
      decemberOption,
      'the second same-value line must keep the December occurrence after the marked November occurrence is reserved',
    );
    await setDecision(pendingRow, decemberOption.value);
    const secondApply = findButton('Aplicar 1 linhas exibidas');
    assert.ok(secondApply);
    await act(async () => { secondApply.click(); });
    await waitFor(() => paymentRequests.length === 2, 'the December occurrence should be reconciled once');
    assert.deepEqual(paymentRequests.map((request) => request.month), ['2026-11', '2026-12']);
    assert.notEqual(paymentRequests[0]?.statementImportKey, paymentRequests[1]?.statementImportKey);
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
