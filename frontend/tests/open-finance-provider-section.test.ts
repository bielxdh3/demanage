import { act, createElement } from 'react';
import type { InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

test('a confirmed write is reported even when the preview refresh fails', async () => {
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
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const originalAdapter = api.defaults.adapter;
  let previewFails = false;
  let importFails = false;
  let writes = 0;
  let sent: unknown;
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const reply = (data: unknown) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (config.url === '/open-finance/provider') return reply({ available: true });
    if (config.url === '/open-finance/provider/import') {
      if (importFails) throw new Error('rejected');
      writes += 1;
      sent = JSON.parse(String(config.data));
      return reply({});
    }
    if (config.url === '/open-finance/provider/preview') {
      if (previewFails) throw new Error('bank offline');
      return reply({
        syncedAt: '2026-12-20T12:00:00.000Z',
        accounts: [],
        transactions: [{
          accountId: 'account-1',
          date: '2026-12-19',
          description: 'Mercado ficticio',
          amount: '-10.00',
          providerImportKey: 'key-1',
          fingerprint: 'print-1',
          reconciliation: 'new',
          candidates: [],
        }, {
          accountId: 'account-1',
          date: '2026-12-18',
          description: 'PIX ficticio',
          amount: '-25.00',
          providerImportKey: 'key-2',
          fingerprint: 'print-2',
          reconciliation: 'review_match',
          candidates: [{ id: 'expense-1', kind: 'expense', name: 'Farmacia ficticia', date: '2026-12-18' }],
        }],
      });
    }
    return reply([]);
  };

  const { createRoot } = await import('react-dom/client');
  const { OpenFinanceProviderSection } = await import(
    '@/components/integrations/open-finance-provider-section'
  );
  const host = dom.createElement('div');
  dom.body.appendChild(host);
  const root = createRoot(host);
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
  const button = (label: string) =>
    [...dom.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, `button "${label}" not found`);
    await act(async () => { target.click(); });
    await settle();
  };

  try {
    await act(async () => { root.render(createElement(OpenFinanceProviderSection)); });
    await settle();
    await click('Revisar importação');
    const link = button('Vincular ao lançamento existente');
    assert.ok(link);
    assert.match(
      link.closest('li')?.textContent ?? '',
      /despesa “Farmacia ficticia”, de 18\/12\/2026/,
      'the record to be linked is on screen before confirming',
    );
    assert.match(link.getAttribute('aria-label') ?? '', /Farmacia ficticia/);
    importFails = true;
    await click('Importar');
    const failed = dom.querySelector('[role="alert"]');
    assert.ok(failed);
    assert.ok(
      failed.closest('li') === button('Importar')?.closest('li'),
      'a row failure is shown on the row, not at the top of a long list',
    );
    importFails = false;

    previewFails = true;
    await click('Importar');

    assert.equal(writes, 1);
    assert.deepEqual(sent, {
      providerImportKey: 'key-1',
      fingerprint: 'print-1',
      reconciliation: 'new',
      candidateId: null,
      cardId: null,
    }, 'the confirmation names the action that was on screen');
    assert.equal(dom.querySelector('[role="status"]')?.textContent, 'Movimentação registrada.');
    assert.match(dom.querySelector('[role="alert"]')?.textContent ?? '', /prévia não pôde ser atualizada/);
    assert.equal(button('Importar'), undefined, 'stale row must not stay actionable');

    previewFails = false;
    await click('Revisar importação');
    assert.equal(dom.querySelector('[role="alert"]'), null);
    assert.ok(button('Importar'));
  } finally {
    await act(async () => { root.unmount(); });
    api.defaults.adapter = originalAdapter;
    await browser.happyDOM.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
