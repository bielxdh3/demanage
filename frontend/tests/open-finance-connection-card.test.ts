import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InternalAxiosRequestConfig } from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';
import { cancelDailyMaintenance } from '@/lib/daily-maintenance';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function installDom() {
  const browser = new Window({ url: 'http://localhost:5180/' });
  const dom = browser.document as unknown as Document;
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
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  return { browser, dom };
}

test('the card pauses, resumes and only disconnects after confirmation', async () => {
  const { browser, dom } = installDom();
  let confirmed = false;
  let confirmationMessage = '';
  Object.assign(browser, {
    confirm: (message: string) => {
      confirmationMessage = message;
      return confirmed;
    },
  });

  const requests: string[] = [];
  let paused = false;
  let pendingAction = deferred();
  let actionStarted = deferred();
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const method = config.method!.toUpperCase();
    requests.push(
      `${method} ${config.url}${config.data ? ` ${config.data}` : ''}`,
    );
    if (method === 'POST') {
      return {
        config,
        status: 200,
        statusText: 'OK',
        headers: {},
        data: { status: 'synced', pendingCount: 0 },
      };
    }
    if (method === 'PUT' || method === 'DELETE') {
      actionStarted.resolve();
      await pendingAction.promise;
    }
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
        consentCheckedAt: '2026-12-20T12:00:00.000Z',
        consentExpired: false,
        billsUnavailable: false,
        pendingCount: 0,
      },
    };
  };

  const { createRoot } = await import('react-dom/client');
  const { OpenFinanceConnectionCard } =
    await import('@/components/open-finance/connection-card');
  const host = dom.createElement('div');
  dom.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const settle = () =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(
      (element) => element.textContent === label,
    );
    assert.ok(button, `button ${label}`);
    await act(async () => button.click());
    await settle();
  };
  const perform = async (label: string, progressLabel: string) => {
    pendingAction = deferred();
    actionStarted = deferred();
    const request = pendingAction;
    const started = actionStarted;
    const button = [...host.querySelectorAll('button')].find(
      (element) => element.textContent === label,
    );
    assert.ok(button, `button ${label}`);
    // A live region is only announced if it exists, empty, before its text.
    const region = host.querySelector('.sr-only[role="status"]');
    assert.ok(region, 'progress region is mounted before the action');
    assert.equal(region.textContent, '');
    await act(async () => button.click());
    await started.promise;
    try {
      await settle();
      assert.equal(button.textContent, progressLabel);
      assert.equal(button.disabled, true);
      assert.equal(host.querySelector('.sr-only[role="status"]'), region);
      assert.equal(region.textContent, progressLabel);
    } finally {
      request.resolve();
    }
    await settle();
    assert.equal(region.textContent, '');
  };

  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(OpenFinanceConnectionCard),
        ),
      ),
    );
    await settle();
    assert.match(
      host.textContent!,
      /Última verificação do consentimento: 20\/12\/2026/,
    );

    await perform('Pausar sincronização', 'Pausando sincronização…');
    assert.match(host.textContent!, /Pausada/);
    await perform('Retomar sincronização', 'Retomando sincronização…');
    assert.match(host.textContent!, /Ativa/);

    await click('Desconectar banco');
    assert.ok(!requests.some((request) => request.startsWith('DELETE')));
    assert.match(
      confirmationMessage,
      /vínculos locais de contas e cartões serão removidos/i,
    );
    assert.match(confirmationMessage, /lançamentos já importados continuam/i);
    assert.match(confirmationMessage, /autorização bancária permanece ativa/i);
    assert.match(confirmationMessage, /Meu Pluggy/);
    confirmed = true;
    await perform('Desconectar banco', 'Desconectando banco…');
    assert.match(host.textContent!, /Pausada/);

    const url = '/open-finance/provider/connection';
    assert.deepEqual(requests, [
      `GET ${url}`,
      `PUT ${url} {"paused":true}`,
      `PUT ${url} {"paused":false}`,
      'POST /open-finance/provider/sync',
      `GET ${url}`,
      `DELETE ${url}`,
    ]);
  } finally {
    cancelDailyMaintenance(client);
    await act(async () => root.unmount());
    client.clear();
    await browser.happyDOM.close();
  }
});

test('resuming after the app recorded a paused daily sync retries it in the same session', async () => {
  const { browser, dom } = installDom();
  let paused = true;
  let pendingCount = 0;
  let syncCalls = 0;
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const method = config.method!.toUpperCase();
    const reply = (data: unknown) => ({
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data,
    });
    if (method === 'GET') {
      return reply({
        available: true,
        paused,
        lastSyncedAt: null,
        lastError: null,
        itemStatus: null,
        consentExpiresAt: null,
        consentCheckedAt: null,
        consentExpired: false,
        billsUnavailable: false,
        pendingCount,
      });
    }
    if (method === 'PUT') {
      paused = JSON.parse(String(config.data)).paused;
      return reply({
        available: true,
        paused,
        lastSyncedAt: null,
        lastError: null,
        itemStatus: null,
        consentExpiresAt: null,
        consentCheckedAt: null,
        consentExpired: false,
        billsUnavailable: false,
        pendingCount,
      });
    }
    if (method === 'POST') {
      syncCalls += 1;
      if (syncCalls === 1) return reply({ status: 'paused' });
      pendingCount = 4;
      return reply({ status: 'synced', pendingCount });
    }
    throw new Error(`unexpected request ${method} ${config.url}`);
  };

  const { createRoot } = await import('react-dom/client');
  const { OpenFinanceConnectionCard } =
    await import('@/components/open-finance/connection-card');
  const { useOpenFinanceSync } = await import('@/hooks/use-open-finance-sync');
  function Layout() {
    useOpenFinanceSync();
    return createElement(OpenFinanceConnectionCard);
  }
  const host = dom.createElement('div');
  dom.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const settle = () =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(
      (element) => element.textContent === label,
    );
    assert.ok(button, `button ${label}`);
    await act(async () => button.click());
    await settle();
  };

  try {
    await act(async () =>
      root.render(
        createElement(QueryClientProvider, { client }, createElement(Layout)),
      ),
    );
    await settle();
    assert.equal(syncCalls, 1, 'opening the app attempts maintenance once');
    assert.match(host.textContent!, /Pausada/);

    await click('Retomar sincronização');

    assert.equal(
      syncCalls,
      2,
      'resuming must restart the daily job that returned paused',
    );
    assert.match(host.textContent!, /revisar na última sincronização: 4/);
  } finally {
    cancelDailyMaintenance(client);
    await act(async () => root.unmount());
    client.clear();
    await browser.happyDOM.close();
  }
});

// AppLayout starts the sync while the card is already reading the connection.
for (const [name, holdFirstRead, syncFails, expiresConsent] of [
  ['after the first read answered', false, false, false],
  ['while the first read is still in flight', true, false, false],
  ['with a network failure the server recorded', false, true, false],
  [
    'with a newly expired authorization and unchanged sync summary',
    false,
    false,
    true,
  ],
] as const) {
  test(`the card refreshes when the automatic sync ends ${name}`, async () => {
    const { browser, dom } = installDom();
    let synced = false;
    let consentExpired = false;
    let reads = 0;
    const finishSync = deferred();
    const firstRead = deferred();
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const ok = (data: unknown) => ({
        config,
        status: 200,
        statusText: 'OK',
        headers: {},
        data,
      });
      if (config.method === 'post') {
        await finishSync.promise;
        synced = true;
        consentExpired = expiresConsent;
        if (syncFails) throw new Error('connection lost');
        return ok({ status: 'synced', pendingCount: 3 });
      }
      const pendingCount = synced ? 3 : 0;
      if (++reads === 1 && holdFirstRead) await firstRead.promise;
      return ok({
        available: true,
        paused: false,
        lastSyncedAt: null,
        lastError: null,
        itemStatus: null,
        consentExpiresAt: consentExpired ? '2026-12-24T11:59:00.000Z' : null,
        consentCheckedAt: null,
        consentExpired,
        billsUnavailable: false,
        pendingCount: consentExpired ? 0 : pendingCount,
      });
    };

    const { createRoot } = await import('react-dom/client');
    const { OpenFinanceConnectionCard } =
      await import('@/components/open-finance/connection-card');
    const { useOpenFinanceSync } =
      await import('@/hooks/use-open-finance-sync');
    function Layout() {
      useOpenFinanceSync();
      return createElement(OpenFinanceConnectionCard);
    }
    const host = dom.createElement('div');
    const focusTarget = dom.createElement('button');
    focusTarget.textContent = 'Manter foco';
    dom.body.append(focusTarget);
    focusTarget.focus();
    dom.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient();
    const settle = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

    try {
      await act(async () =>
        root.render(
          createElement(QueryClientProvider, { client }, createElement(Layout)),
        ),
      );
      await settle();
      assert.equal(reads, 1);

      finishSync.resolve();
      await settle();
      firstRead.resolve();
      await settle();

      if (consentExpired) {
        const status = [...host.querySelectorAll('[role="status"]')].find(
          (element) =>
            element.textContent?.includes('A autorização do banco venceu'),
        );
        assert.ok(
          status,
          'the new expiry warning is in a persistent status region',
        );
        assert.equal(dom.activeElement, focusTarget);
      } else if (!syncFails) {
        assert.match(host.textContent!, /revisar na última sincronização: 3/);
      }
    } finally {
      cancelDailyMaintenance(client);
      await act(async () => root.unmount());
      client.clear();
      focusTarget.remove();
      await browser.happyDOM.close();
    }
  });
}
