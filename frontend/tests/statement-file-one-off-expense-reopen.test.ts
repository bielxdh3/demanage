import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

type ReopenScenario = {
  name: string;
  transactionDate: string;
  paymentDate: string;
  frequency?: 'mensal' | 'unica';
  kind?: 'bank' | 'card';
};

async function runReopenScenario({
  transactionDate,
  paymentDate,
  frequency = 'unica',
  kind = 'bank',
}: ReopenScenario) {
  const isCard = kind === 'card';
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
  const globalKeys = [
    'window', 'document', 'navigator', 'location', 'history', 'HTMLElement',
    'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLFormElement',
    'Element', 'Node', 'Document', 'DocumentFragment', 'NodeFilter', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame',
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
  const paymentRequests: Record<string, unknown>[] = [];
  const statementKeyRequests: Record<string, unknown>[] = [];
  let expenseName = 'Mercado';
  let paymentImportKey: string | null = null;
  let expenseImportKey: string | null = null;
  let expenseCreations = 0;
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
    assert.fail(message + ' (timed out after 5000ms)');
  };
  const response = (config: InternalAxiosRequestConfig, data: unknown): AxiosResponse => ({
    config,
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
  });
  const expenseResponse = () => ({
    id: 'expense-one-off',
    name: expenseName,
    amount: 25,
    category: 'outro',
    frequency,
    cardId: isCard ? 'card-1' : null,
    dueDay: null,
    startsAt: null,
    endsAt: null,
    occurredAt: `${paymentDate}T12:00:00.000Z`,
    notes: expenseImportKey
      ? `Nota original\nImportado por arquivo · ${expenseImportKey}`
      : 'Nota original',
    splits: [],
    payments: isCard ? [] : [{
      month: paymentDate.slice(0, 7),
      amount: 25,
      paidAt: `${paymentDate}T12:00:00.000Z`,
      statementImportKey: paymentImportKey,
    }],
  });

  try {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      const method = config.method?.toUpperCase();
      if (method === 'GET' && config.url === '/expenses') {
        expenseReads += 1;
        return response(config, [expenseResponse()]);
      }
      if (method === 'GET' && config.url === '/entries') return response(config, []);
      if (method === 'POST' && config.url === '/expenses/expense-one-off/statement-import-key') {
        const request = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        statementKeyRequests.push(request);
        expenseImportKey = typeof request.statementImportKey === 'string'
          ? request.statementImportKey
          : null;
        return response(config, expenseResponse());
      }
      if (method === 'POST' && config.url === '/expenses/expense-one-off/pay') {
        const request = JSON.parse(String(config.data ?? '{}')) as Record<string, unknown>;
        paymentRequests.push(request);
        paymentImportKey = typeof request.statementImportKey === 'string'
          ? request.statementImportKey
          : null;
        return response(config, expenseResponse());
      }
      if (method === 'POST' && config.url === '/expenses') {
        expenseCreations += 1;
        return response(config, expenseResponse());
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
            cards: isCard
              ? [{ id: 'card-1', name: 'Cartão de compras', committed: 0, available: null }]
              : [],
          }),
        ));
      });
    };
    const uploadStatement = async (description: string) => {
      if (isCard) {
        const selectOption = async (id: string, label: string) => {
          const trigger = dom.querySelector<HTMLButtonElement>(`#${id}`);
          assert.ok(trigger);
          await act(async () => { trigger.click(); });
          const findOption = () => [...dom.body.querySelectorAll<HTMLElement>('[role="option"]')]
            .find((candidate) => candidate.textContent?.trim() === label);
          await waitFor(() => Boolean(findOption()), `the ${label} option should be available`);
          const option = findOption();
          assert.ok(option, `the ${label} option should be available`);
          await act(async () => { option.click(); });
        };
        await selectOption('statement-kind', 'Fatura de cartão');
        await selectOption('statement-card', 'Cartão de compras');
      } else {
        const accountInput = dom.querySelector<HTMLInputElement>('#statement-account');
        assert.ok(accountInput);
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
          assert.ok(setter);
          setter.call(accountInput, 'conta-sintetica');
          accountInput.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event);
        });
      }
      const fileInput = dom.querySelector<HTMLInputElement>('#statement-file');
      assert.ok(fileInput);
      const file = new browser.File([
        `date,description,amount\n${transactionDate},${description},${isCard ? '25.00' : '-25.00'}`,
      ], 'statement.csv', { type: 'text/csv' }) as unknown as File;
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
      });
      await waitFor(
        () => browser.document.body.textContent?.includes(description) ?? false,
        'the statement row should be visible after parsing',
      );
    };
    const findButton = (label: string) =>
      [...browser.document.body.querySelectorAll('button')].find((button) => button.textContent?.includes(label));

    if (isCard) {
      assert.equal(
        typeof globalThis.requestAnimationFrame,
        'function',
        'browser animation frames should be available to Radix Select',
      );
    }
    await renderDialog();
    await waitFor(
      () => {
        const input = dom.querySelector<HTMLInputElement>('#statement-file');
        return Boolean(input && !input.disabled);
      },
      'statement file input should be enabled after loading expenses and entries',
    );
    await uploadStatement('Mercado');

    const decision = dom.querySelector<HTMLSelectElement>('select[aria-label*="Mercado"]');
    assert.ok(decision);
    assert.equal(decision.value, isCard ? 'match:expense-one-off' : 'ignore');
    const associationOption = [...decision.options].find((option) =>
      isCard
        ? option.value.startsWith('match:')
        : option.textContent?.includes('Conciliar pagamento existente'),
    );
    assert.ok(associationOption, 'the existing statement match should have an explicit option');
    const paymentOptions = [...decision.options].filter((option) => option.value.startsWith('match:'));
    assert.equal(paymentOptions.length, frequency === 'mensal' ? 2 : 1);
    const selectSetter = Object.getOwnPropertyDescriptor(browser.HTMLSelectElement.prototype, 'value')?.set;
    assert.ok(selectSetter);
    await act(async () => {
      selectSetter.call(decision, associationOption.value);
      decision.dispatchEvent(new browser.Event('change', { bubbles: true }) as unknown as Event);
    });
    assert.equal(decision.value, associationOption.value);

    const applyButton = findButton('Aplicar 1 linhas exibidas');
    assert.ok(applyButton);
    await act(async () => { applyButton.click(); });
    if (isCard) {
      await waitFor(
        () => statementKeyRequests.length === 1,
        'reconciling a card purchase should persist its key on the existing expense',
      );
      assert.equal(
        statementKeyRequests.length,
        1,
        'reconciling a card purchase should persist its key on the existing expense',
      );
      assert.equal(statementKeyRequests[0]?.expectedAmountCents, 2500);
      assert.equal(statementKeyRequests[0]?.expectedCardId, 'card-1');
      assert.match(String(statementKeyRequests[0]?.statementImportKey), /^arquivo-import:[a-f0-9]{64}$/);
      assert.equal(paymentRequests.length, 0, 'card reconciliation must not create a cash payment');
    } else {
      await waitFor(
        () => paymentRequests.length === 1,
        'matching a paid one-off expense should persist the statement key on its payment',
      );
      assert.equal(paymentRequests[0]?.month, paymentDate.slice(0, 7));
      assert.equal(paymentRequests[0]?.expectedAmountCents, 2500);
      assert.match(String(paymentRequests[0]?.statementImportKey), /^arquivo-import:[a-f0-9]{64}$/);
    }

    expenseName = 'Mercado renomeado';
    dialogOpen = false;
    await renderDialog();
    dialogOpen = true;
    await renderDialog();
    await waitFor(
      () => expenseReads >= 2 && !dom.querySelector<HTMLInputElement>('#statement-file')?.disabled,
      'expenses should reload when the dialog is reopened',
    );
    await uploadStatement('Mercado');
    await waitFor(
      () => browser.document.body.textContent?.includes('Importada anteriormente') ?? false,
      'the persisted marker should recognize the expense after its name changes',
    );
    assert.equal(expenseCreations, 0);
    assert.equal(statementKeyRequests.length, isCard ? 1 : 0);
    assert.equal(paymentRequests.length, isCard ? 0 : 1);
    assert.equal(findButton('Nada para aplicar')?.disabled, true);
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
}

for (const scenario of [
  { name: 'month', transactionDate: '2026-12-01', paymentDate: '2026-11-30' },
  { name: 'year', transactionDate: '2027-01-01', paymentDate: '2026-12-31' },
]) {
  test(
    `reopening a renamed one-off expense match across the ${scenario.name} boundary does not import a duplicate`,
    async () => runReopenScenario(scenario),
  );
}

test('reopening a monthly payment match offers the saved and pending occurrence choices', async () => {
  await runReopenScenario({
    name: 'monthly month',
    transactionDate: '2026-12-01',
    paymentDate: '2026-11-30',
    frequency: 'mensal',
  });
});

test('reopening a renamed existing card purchase keeps its import marker without a cash payment', async () => {
  await runReopenScenario({
    name: 'card purchase',
    transactionDate: '2026-12-14',
    paymentDate: '2026-12-14',
    kind: 'card',
  });
});
