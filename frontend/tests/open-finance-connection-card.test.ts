import { act, createElement } from 'react';
import type { InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';

test('the card pauses, resumes and only disconnects after confirmation', async () => {
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
  let confirmed = false;
  Object.assign(browser, { confirm: () => confirmed });
  const globals = {
    window: browser,
    document: dom,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    Node: browser.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const requests: string[] = [];
  let paused = false;
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const method = config.method!.toUpperCase();
    requests.push(`${method} ${config.url}${config.data ? ` ${config.data}` : ''}`);
    if (method === 'PUT') paused = JSON.parse(String(config.data)).paused;
    if (method === 'DELETE') paused = true;
    return {
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: {
        available: true,
        paused,
        lastSyncedAt: null,
        lastError: null,
        itemStatus: null,
        consentExpiresAt: null,
        consentExpired: false,
        billsUnavailable: false,
        pendingCount: 0,
      },
    };
  };

  const { createRoot } = await import('react-dom/client');
  const { OpenFinanceConnectionCard } = await import(
    '@/components/open-finance/connection-card'
  );
  const host = dom.createElement('div');
  dom.body.append(host);
  const root = createRoot(host);
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(
      (element) => element.textContent === label,
    );
    assert.ok(button, `button ${label}`);
    await act(async () => button.click());
    await settle();
  };

  try {
    await act(async () => root.render(createElement(OpenFinanceConnectionCard)));
    await settle();

    await click('Pausar sincronização');
    assert.match(host.textContent!, /Pausada/);
    await click('Retomar sincronização');
    assert.match(host.textContent!, /Ativa/);

    await click('Desconectar banco');
    assert.ok(!requests.some((request) => request.startsWith('DELETE')));
    confirmed = true;
    await click('Desconectar banco');
    assert.match(host.textContent!, /Pausada/);

    const url = '/open-finance/provider/connection';
    assert.deepEqual(requests, [
      `GET ${url}`,
      `PUT ${url} {"paused":true}`,
      `PUT ${url} {"paused":false}`,
      `DELETE ${url}`,
    ]);
  } finally {
    await act(async () => root.unmount());
    await browser.happyDOM.close();
  }
});
