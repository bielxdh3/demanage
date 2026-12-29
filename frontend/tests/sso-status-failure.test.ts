import { act, createElement, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';
import { useAuthStore } from '@/stores/auth-store';

test('a failed or disabled status keeps the callback result without Virki branding', async () => {
  const browser = new Window({ url: 'http://localhost:5180/login' });
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'location',
    'history',
    'localStorage',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLFormElement',
    'Element',
    'Node',
    'Document',
    'DocumentFragment',
    'NodeFilter',
    'getComputedStyle',
    'Event',
    'EventTarget',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'CustomEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of globalKeys) {
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value:
        key === 'IS_REACT_ACT_ENVIRONMENT'
          ? true
          : key === 'window'
            ? browser
            : (browser as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }

  let statusFails = true;
  let legacyStatus = false;
  let googleLinkedStatus = false;
  const startBodies: unknown[] = [];
  let redirectedTo: string | undefined;
  const originalAssign = Object.getOwnPropertyDescriptor(
    browser.location,
    'assign',
  );
  Object.defineProperty(browser.location, 'assign', {
    configurable: true,
    value: (url: string) => {
      redirectedTo = url;
    },
  });
  const originalAdapter = api.defaults.adapter;
  api.defaults.adapter = async (
    config: InternalAxiosRequestConfig,
  ): Promise<AxiosResponse> => {
    const response = (data: unknown, status = 200): AxiosResponse => ({
      config,
      data,
      status,
      statusText: String(status),
      headers: {},
    });
    const fail = (status: number) =>
      new AxiosError(
        'failed',
        'ERR_BAD_RESPONSE',
        config,
        undefined,
        response({}, status),
      );
    if (config.url === '/auth/virki/status') {
      if (statusFails) throw fail(503);
      // An older API: enabled, with no provider field.
      if (legacyStatus) return response({ enabled: true });
      if (googleLinkedStatus) {
        return response({
          enabled: true,
          provider: 'virki',
          googleHintEnabled: true,
          autoSignupEnabled: true,
        });
      }
      // Half-configured installation: it answers, but names no provider.
      return response({ enabled: false, provider: null });
    }
    if (config.url === '/auth/me') throw fail(401);
    if (config.url?.includes('trusted-device'))
      return response({ devices: [] });
    if (config.url === '/auth/virki/start') {
      startBodies.push(
        typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      );
      return response({
        authorizationUrl: 'https://virki.test/authorize?state=synthetic-state',
      });
    }
    return response([]);
  };

  const [
    { DeleteAccountSection },
    { RecoverySection },
    { ProfilePage },
    { LoginPage },
    { VirkiLinkSection },
    { VirkiReauthButton },
  ] = await Promise.all([
    import('@/components/profile/delete-account-section'),
    import('@/components/profile/recovery-section'),
    import('@/pages/profile-page'),
    import('@/pages/login-page'),
    import('@/components/profile/virki-link-section'),
    import('@/components/profile/virki-reauth-button'),
  ]);
  const { createRoot } = await import('react-dom/client');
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
  const textOf = async (
    path: string,
    element: ReactElement,
    clickButton?: string,
    waitForDialog = false,
  ) => {
    const host = browser.document.createElement('div');
    browser.document.body.appendChild(host);
    const root = createRoot(host as unknown as HTMLDivElement);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          {
            client: new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: 0 } },
            }),
          },
          createElement(MemoryRouter, { initialEntries: [path] }, element),
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    if (clickButton) {
      const button = [...host.querySelectorAll('button')].find(
        (candidate) => candidate.textContent?.trim().startsWith(clickButton),
      );
      assert.ok(button, clickButton);
      await act(async () => button.click());
      if (waitForDialog) {
        await waitFor(
          () => browser.document.querySelector('[role="dialog"]') !== null,
          'the dialog portal should open after clicking its button',
        );
      }
    }
    const text = [...host.querySelectorAll('[role="status"], [role="alert"]')]
      .map((node) => node.textContent)
      .join(' ');
    const all = `${host.textContent ?? ''} ${browser.document.body.textContent ?? ''}`;
    act(() => root.unmount());
    host.remove();
    return { announced: text, all };
  };

  try {
    for (const fails of [true, false]) {
      statusFails = fails;
      for (const [result, expected] of [
        ['erro', /não foi possível concluir a entrada/i],
        ['nao-vinculada', /senha local.*vínculo em Perfil/i],
        ['cadastro-nao-confirmado', /nenhuma conta foi criada/i],
      ] as const) {
        useAuthStore.getState().setUser(null);
        const { announced } = await textOf(
          `/login?virki=${result}`,
          createElement(LoginPage),
        );
        assert.match(announced, expected, result);
        assert.doesNotMatch(announced, /virki/i, result);
      }

      for (const [result, expected] of [
        ['vinculada', /conta externa vinculada/i],
        ['confirmada', /identidade confirmada/i],
        ['reauth-erro', /não foi possível confirmar sua identidade/i],
        ['erro', /não foi possível concluir a operação/i],
      ] as const) {
        const { announced } = await textOf(
          `/perfil?virki=${result}`,
          createElement(ProfilePage),
        );
        assert.match(announced, expected, result);
        assert.doesNotMatch(announced, /virki|google/i, result);
      }

      const { all } = await textOf('/perfil', createElement(VirkiReauthButton));
      assert.match(all, /entrar de novo com o provedor externo/i);
    }

    // The same older API sends `virkiLinked` and no `linkedProvider`.
    statusFails = false;
    legacyStatus = true;
    useAuthStore.getState().setUser({
      id: 'u1',
      name: 'Pessoa',
      email: 'pessoa@example.test',
      virkiLinked: true,
    } as never);
    const { all } = await textOf('/perfil', createElement(ProfilePage));
    assert.match(all, /conta Virki está vinculada/i);
    assert.doesNotMatch(all, /vincular com Virki/i);

    googleLinkedStatus = true;
    legacyStatus = false;
    statusFails = false;
    const nativeGoogleLinkSection = await textOf(
      '/perfil',
      createElement(VirkiLinkSection, {
        linkedProvider: 'google',
        linkedIdp: null,
      }),
    );
    assert.match(nativeGoogleLinkSection.all, /Conta Virki/i);
    assert.match(nativeGoogleLinkSection.all, /Vincular com Virki/i);

    useAuthStore.getState().setUser({
      id: 'google-user',
      name: 'Google User',
      email: 'google@example.test',
      hasLocalPassword: false,
      hasRecoveryCode: false,
      virkiLinked: true,
      linkedProvider: 'virki',
      linkedIdp: 'google',
      salary: 0,
      salaryReceiveDay: null,
      notes: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const googleProfile = await textOf(
      '/perfil?virki=reauth-erro',
      createElement(ProfilePage),
    );
    assert.match(googleProfile.all, /Conta Google/i);
    assert.match(googleProfile.all, /saia da conta Google/i);
    assert.match(googleProfile.announced, /Google/i);
    assert.doesNotMatch(googleProfile.all, /Virki/i);

    const googleReauthentication = await textOf(
      '/perfil',
      createElement(VirkiReauthButton),
      'Entrar de novo com o Google',
    );
    assert.match(googleReauthentication.all, /Entrar de novo com o Google/i);
    assert.doesNotMatch(googleReauthentication.all, /Virki/i);
    assert.equal(
      redirectedTo,
      'https://virki.test/authorize?state=synthetic-state',
    );
    assert.deepEqual(startBodies.at(-1), { reauth: true, idpHint: 'google' });

    const googleDeleteDialog = await textOf(
      '/perfil',
      createElement(DeleteAccountSection),
      'Excluir conta',
      true,
    );
    assert.match(googleDeleteDialog.all, /Google/i);
    assert.doesNotMatch(googleDeleteDialog.all, /Virki/i);

    const googleRecoveryDialog = await textOf(
      '/perfil',
      createElement(RecoverySection, {
        hasLocalPassword: false,
        hasRecoveryCode: false,
      }),
      'Gerar',
      true,
    );
    assert.match(googleRecoveryDialog.all, /Google/i);
    assert.doesNotMatch(googleRecoveryDialog.all, /Virki/i);
  } finally {
    api.defaults.adapter = originalAdapter;
    useAuthStore.getState().setUser(null);
    if (originalAssign) {
      Object.defineProperty(browser.location, 'assign', originalAssign);
    } else {
      Reflect.deleteProperty(browser.location, 'assign');
    }
    await browser.happyDOM.close();
    for (const key of globalKeys) {
      const descriptor = originalGlobals.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
