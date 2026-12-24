import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';
import { authenticatedRedirect } from '@/lib/login-redirect';
import { markVirkiLoginStarted, useAuthStore } from '@/stores/auth-store';
import type { AuthUser } from '@/types/auth';

const user: AuthUser = {
  id: 'a',
  name: 'a',
  email: 'a@example.invalid',
  hasLocalPassword: true,
  hasRecoveryCode: true,
  virkiLinked: false,
  salary: 0,
  salaryReceiveDay: null,
  notes: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { config, data, status: 200, statusText: 'OK', headers: {} };
}

test('a wrong link password (403) keeps the session and an invalid session (401) ends it', async () => {
  const adapter = api.defaults.adapter;
  try {
    for (const [status, expected] of [
      [403, 'a'],
      [401, undefined],
    ] as const) {
      useAuthStore.getState().setUser(user);
      api.defaults.adapter = async (config) => {
        throw new AxiosError('failed', 'ERR_BAD_REQUEST', config, undefined, {
          ...ok(config, {}),
          status,
        });
      };
      await assert.rejects(
        api.post('/auth/virki/link/start', { currentPassword: 'wrong' }),
      );
      assert.equal(useAuthStore.getState().user?.id, expected);
    }
  } finally {
    api.defaults.adapter = adapter;
    useAuthStore.getState().setUser(null);
  }
});

test('Virki sign-in started after a logout restores the new session', async () => {
  const adapter = api.defaults.adapter;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: memoryStorage(), sessionStorage: memoryStorage() },
  });
  try {
    api.defaults.adapter = async (config) =>
      ok(config, config.url === '/auth/me' ? { user } : { ok: true });

    await useAuthStore.getState().logout();
    // Sem um início explícito, o marcador da URL não desfaz o logout local.
    await useAuthStore.getState().completeVirkiLogin();
    assert.equal(useAuthStore.getState().user, null);

    markVirkiLoginStarted();
    await useAuthStore.getState().completeVirkiLogin();
    assert.equal(useAuthStore.getState().user?.id, 'a');
  } finally {
    api.defaults.adapter = adapter;
    useAuthStore.getState().setUser(null);
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a failed Virki link reaches the profile instead of being dropped', () => {
  assert.equal(authenticatedRedirect('?virki=erro', '/'), '/perfil?virki=erro');
  assert.equal(authenticatedRedirect('?virki=entrou', '/'), '/');
  assert.equal(authenticatedRedirect('', '/'), '/');
});
