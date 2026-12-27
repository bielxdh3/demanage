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

import { VirkiReauthButton } from '@/components/profile/virki-reauth-button';
import { api } from '@/lib/api';
import { LoginPage } from '@/pages/login-page';
import { ProfilePage } from '@/pages/profile-page';
import { useAuthStore } from '@/stores/auth-store';

test('a failed or disabled status keeps the callback result and names no provider', async () => {
  const browser = new Window({ url: 'http://localhost:5180/login' });
  for (const key of [
    'window',
    'document',
    'navigator',
    'location',
    'history',
    'localStorage',
    'HTMLElement',
    'HTMLInputElement',
    'Node',
    'Event',
    'MouseEvent',
    'MutationObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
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
      // Half-configured installation: it answers, but names no provider.
      return response({ enabled: false, provider: null });
    }
    if (config.url === '/auth/me') throw fail(401);
    if (config.url?.includes('trusted-device'))
      return response({ devices: [] });
    return response([]);
  };

  const { createRoot } = await import('react-dom/client');
  const textOf = async (path: string, element: ReactElement) => {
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
    const text = [...host.querySelectorAll('[role="status"], [role="alert"]')]
      .map((node) => node.textContent)
      .join(' ');
    const all = host.textContent ?? '';
    act(() => root.unmount());
    host.remove();
    return { announced: text, all };
  };

  try {
    for (const fails of [true, false]) {
      statusFails = fails;
      for (const [result, expected] of [
        ['erro', /não foi possível concluir a entrada externa/i],
        ['nao-vinculada', /senha local.*vínculo em Perfil/i],
        ['cadastro-nao-confirmado', /nenhuma conta foi criada/i],
      ] as const) {
        useAuthStore.getState().setUser(null);
        const { announced } = await textOf(
          `/login?virki=${result}`,
          createElement(LoginPage),
        );
        assert.match(announced, expected, result);
        assert.doesNotMatch(announced, /virki|google/i, result);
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
  } finally {
    api.defaults.adapter = originalAdapter;
    useAuthStore.getState().setUser(null);
    await browser.happyDOM.close();
  }
});
