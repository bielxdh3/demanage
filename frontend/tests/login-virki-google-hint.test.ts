import { act, createElement } from 'react';
import { MemoryRouter } from 'react-router';
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '@/lib/api';
import { LoginPage } from '@/pages/login-page';
import { RegisterPage } from '@/pages/register-page';
import { useAuthStore } from '@/stores/auth-store';

function assertNoAuthenticationHelp(text: string) {
  for (const pattern of [
    /Suas finanças/i,
    /Acesse sua conta/i,
    /Para criar uma conta/i,
    /E-mails já cadastrados/i,
    /O login com Google/i,
    /O login com Virki/i,
    /Disponível somente neste navegador/i,
    /Mínimo de \d+ caracteres/i,
    /via Virki/i,
    /Virki precisa confirmar/i,
    /Use um e-mail verificado/i,
    /Comece a organizar/i,
    /Cadastre-se para come/i,
  ]) {
    assert.doesNotMatch(text, pattern);
  }
}

test('Google and Virki sign-in stay separate and the Google flow stays provider-neutral', async () => {
  const browser = new Window({ url: 'http://localhost:5180/login' });
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'location',
    'history',
    'HTMLElement',
    'HTMLInputElement',
    'Node',
    'Event',
    'MouseEvent',
    'MutationObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of globalKeys) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value =
      key === 'IS_REACT_ACT_ENVIRONMENT'
        ? true
        : key === 'window'
          ? browser
          : (browser as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  const originalAdapter = api.defaults.adapter;
  const originalAssign = Object.getOwnPropertyDescriptor(
    browser.location,
    'assign',
  );
  const startBodies: unknown[] = [];
  const startPaths: string[] = [];
  let status: {
    enabled: boolean;
    provider?: 'virki' | 'google' | null;
    googleHintEnabled: boolean;
    autoSignupEnabled: boolean;
    pending?: boolean;
  } = {
    enabled: false,
    googleHintEnabled: true,
    autoSignupEnabled: false,
  };
  let redirectedTo: string | undefined;
  let delayNextStart = false;
  let failNextStart = false;
  let releasePendingStart: (() => void) | undefined;
  Object.defineProperty(browser.location, 'assign', {
    configurable: true,
    value: (url: string) => {
      redirectedTo = url;
    },
  });
  api.defaults.adapter = async (
    config: InternalAxiosRequestConfig,
  ): Promise<AxiosResponse> => {
    const response = (data: unknown, code = 200): AxiosResponse => ({
      config,
      data,
      status: code,
      statusText: code === 401 ? 'Unauthorized' : 'OK',
      headers: {},
    });
    if (config.url === '/auth/me') {
      throw new AxiosError(
        'Not signed in',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        response({ error: 'unauthorized' }, 401),
      );
    }
    if (config.url === '/auth/virki/status') {
      // A status that never arrives: the provider is still unknown.
      if ('pending' in status) return new Promise<never>(() => {});
      return response(status);
    }
    if (config.url === '/auth/virki/start') {
      startPaths.push(String(config.url));
      startBodies.push(
        typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      );
      if (failNextStart) {
        failNextStart = false;
        throw new AxiosError(
          'Simulated request failure',
          'ERR_BAD_REQUEST',
          config,
        );
      }
      if (delayNextStart) {
        delayNextStart = false;
        return new Promise((resolve) => {
          releasePendingStart = () =>
            resolve(
              response({
                authorizationUrl:
                  'https://virki.test/authorize?state=synthetic-state',
              }),
            );
        });
      }
      return response({
        authorizationUrl: 'https://virki.test/authorize?state=synthetic-state',
      });
    }
    if (config.url === '/auth/virki/signup/start') {
      startPaths.push(String(config.url));
      startBodies.push(
        typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      );
      if (failNextStart) {
        failNextStart = false;
        throw new AxiosError(
          'Simulated request failure',
          'ERR_BAD_REQUEST',
          config,
        );
      }
      return response({
        authorizationUrl: 'https://virki.test/authorize?state=synthetic-state',
      });
    }
    return response({});
  };

  let root: import('react-dom/client').Root | undefined;
  let host: HTMLDivElement | undefined;
  try {
    const scenarios = [
      {
        status: {
          enabled: false,
          googleHintEnabled: true,
          autoSignupEnabled: false,
        },
        path: '/login',
        virkiButton: false,
        googleButton: false,
        expectManualLink: false,
      },
      {
        status: {
          enabled: true,
          googleHintEnabled: false,
          autoSignupEnabled: false,
        },
        path: '/login',
        virkiButton: true,
        googleButton: false,
        expectManualLink: false,
      },
      {
        status: {
          enabled: true,
          googleHintEnabled: true,
          autoSignupEnabled: true,
        },
        path: '/login',
        virkiButton: true,
        googleButton: true,
        expectManualLink: false,
        expectGoogleStartError: true,
      },
      {
        status: {
          enabled: true,
          googleHintEnabled: false,
          autoSignupEnabled: false,
        },
        path: '/login?virki=nao-vinculada',
        virkiButton: true,
        googleButton: false,
        expectManualLink: true,
      },
      {
        status: {
          enabled: true,
          googleHintEnabled: false,
          autoSignupEnabled: false,
        },
        path: '/login?virki=nao-vinculada&sugestao=conta-existente',
        virkiButton: true,
        googleButton: false,
        expectManualLink: true,
      },
      {
        status: {
          enabled: true,
          googleHintEnabled: true,
          autoSignupEnabled: true,
        },
        path: '/login?virki=cadastro-nao-confirmado',
        virkiButton: true,
        googleButton: true,
        expectManualLink: false,
        expectSignupRejected: true,
      },
      {
        status: {
          enabled: true,
          provider: 'google',
          googleHintEnabled: true,
          autoSignupEnabled: false,
        },
        path: '/login',
        virkiButton: false,
        googleButton: false,
        nativeGoogleButton: true,
        expectManualLink: false,
      },
      {
        // No message may name a provider before the status says which one.
        status: {
          pending: true,
          enabled: false,
          googleHintEnabled: false,
          autoSignupEnabled: false,
        },
        path: '/login?virki=erro',
        virkiButton: false,
        googleButton: false,
        expectManualLink: false,
        providerUnknown: true,
      },
    ];

    for (const scenario of scenarios) {
      status = scenario.status;
      useAuthStore.getState().setUser(null);
      host = browser.document.createElement('div') as unknown as HTMLDivElement;
      browser.document.body.appendChild(
        host as unknown as InstanceType<typeof browser.HTMLElement>,
      );
      const { createRoot } = await import('react-dom/client');
      root = createRoot(host);
      await act(async () => {
        root!.render(
          createElement(
            MemoryRouter,
            { initialEntries: [scenario.path] },
            createElement(LoginPage),
          ),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      const buttonLabels = [...host.querySelectorAll('button')].map((button) =>
        button.textContent?.trim(),
      );
      assert.equal(
        buttonLabels.includes('Entrar com Virki'),
        scenario.virkiButton,
      );
      assert.equal(
        buttonLabels.includes('Entrar com Google (via Virki)'),
        false,
      );
      assert.equal(
        buttonLabels.includes('Entrar com Google'),
        scenario.googleButton || 'nativeGoogleButton' in scenario,
      );
      if ('nativeGoogleButton' in scenario) {
        assert.doesNotMatch(host.textContent ?? '', /virki/i);
      }
      if (scenario.path === '/login') {
        assertNoAuthenticationHelp(host.textContent ?? '');
      }
      if ('providerUnknown' in scenario) {
        assert.doesNotMatch(host.textContent ?? '', /virki|google/i);
      }
      if (scenario.virkiButton) {
        assert.match(
          host.textContent ?? '',
          scenario.status.autoSignupEnabled
            ? /Cadastrar com Google na tela Criar conta/i
            : /login com Virki não cria/i,
        );
      }
      if (scenario.expectManualLink) {
        assert.match(host.textContent ?? '', /senha local/i);
        assert.match(host.textContent ?? '', /vínculo em Perfil/i);
      }
      if (scenario.expectSignupRejected) {
        assert.match(host.textContent ?? '', /nenhuma conta foi criada/i);
        const message = host.querySelector('[role="status"]')?.textContent ?? '';
        assert.match(message, /cadastro com Google/i);
        assert.doesNotMatch(message, /Virki/i);
      }

      if (scenario.googleButton) {
        const googleButton = [...host.querySelectorAll('button')].find(
          (button) =>
            button.textContent?.trim() === 'Entrar com Google',
        );
        const virkiButton = [...host.querySelectorAll('button')].find(
          (button) => button.textContent?.trim() === 'Entrar com Virki',
        );
        assert.ok(googleButton);
        assert.ok(virkiButton);
        assert.equal(googleButton.type, 'button');
        assert.ok(googleButton.classList.contains('w-full'));

        const clickAndResolve = async (
          selectedButton: HTMLButtonElement,
          otherButton: HTMLButtonElement,
        ) => {
          delayNextStart = true;
          act(() => selectedButton.click());
          await new Promise<void>((resolve) => setImmediate(resolve));
          const selectedShowsSpinner = Boolean(
            selectedButton.querySelector('[data-slot="spinner"]'),
          );
          const otherShowsSpinner = Boolean(
            otherButton.querySelector('[data-slot="spinner"]'),
          );
          const bothButtonsDisabled =
            selectedButton.disabled && otherButton.disabled;

          const release = releasePendingStart;
          assert.ok(release);
          await act(async () => {
            release();
            await new Promise<void>((resolve) => setImmediate(resolve));
          });
          releasePendingStart = undefined;

          assert.equal(selectedShowsSpinner, true);
          assert.equal(otherShowsSpinner, false);
          assert.equal(bothButtonsDisabled, true);
        };

        await clickAndResolve(googleButton, virkiButton);
        assert.deepEqual(startBodies.slice(-1), [{ idpHint: 'google' }]);
        assert.equal(startPaths.at(-1), '/auth/virki/start');
        assert.doesNotMatch(
          host.textContent ?? '',
          /e-mail verificado novo cria uma conta/i,
        );
        assert.equal(
          redirectedTo,
          'https://virki.test/authorize?state=synthetic-state',
        );

        await clickAndResolve(virkiButton, googleButton);
        assert.deepEqual(startBodies.slice(-2), [{ idpHint: 'google' }, {}]);

        if ('expectGoogleStartError' in scenario) {
          failNextStart = true;
          await act(async () => {
            googleButton.click();
            await new Promise<void>((resolve) => setImmediate(resolve));
          });
          const message = host.querySelector('[role="alert"]')?.textContent ?? '';
          assert.match(message, /não foi possível iniciar a entrada com Google/i);
          assert.doesNotMatch(message, /Virki/i);
        }
      }

      await act(async () => root!.unmount());
      root = undefined;
      host.remove();
      host = undefined;
    }

    for (const signupEnabled of [false, true]) {
      status = {
        enabled: true,
        provider: 'virki',
        googleHintEnabled: signupEnabled,
        autoSignupEnabled: signupEnabled,
      };
      useAuthStore.getState().setUser(null);
      host = browser.document.createElement('div') as unknown as HTMLDivElement;
      browser.document.body.appendChild(
        host as unknown as InstanceType<typeof browser.HTMLElement>,
      );
      const { createRoot } = await import('react-dom/client');
      root = createRoot(host);
      await act(async () => {
        root!.render(
          createElement(
            MemoryRouter,
            { initialEntries: ['/register'] },
            createElement(RegisterPage),
          ),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      const signupButton = [...host.querySelectorAll('button')].find(
        (button) =>
          button.textContent?.trim() === 'Entrar com Google',
      );
      assert.equal(Boolean(signupButton), signupEnabled);
      assert.ok(
        [...host.querySelectorAll('button')].some(
          (button) => button.textContent?.trim() === 'Entrar com Virki',
        ),
      );
      assertNoAuthenticationHelp(host.textContent ?? '');
      if (signupButton) {
        assert.equal(signupButton.type, 'button');
        await act(async () => {
          signupButton.click();
          await new Promise<void>((resolve) => setImmediate(resolve));
        });
        assert.deepEqual(startBodies.at(-1), {});
        assert.equal(startPaths.at(-1), '/auth/virki/signup/start');
        assert.equal(
          redirectedTo,
          'https://virki.test/authorize?state=synthetic-state',
        );
        failNextStart = true;
        await act(async () => {
          signupButton.click();
          await new Promise<void>((resolve) => setImmediate(resolve));
        });
        const message = host.querySelector('[role="alert"]')?.textContent ?? '';
        assert.match(message, /não foi possível iniciar o cadastro com Google/i);
        assert.doesNotMatch(message, /Virki/i);
      }

      const virkiButton = [...host.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Entrar com Virki',
      );
      assert.ok(virkiButton);
      await act(async () => {
        virkiButton.click();
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
      assert.equal(startPaths.at(-1), '/auth/virki/start');
      assert.deepEqual(startBodies.at(-1), {});

      await act(async () => root!.unmount());
      root = undefined;
      host.remove();
      host = undefined;
    }

    status = {
      enabled: true,
      provider: 'google',
      googleHintEnabled: true,
      autoSignupEnabled: true,
    };
    useAuthStore.getState().setUser(null);
    host = browser.document.createElement('div') as unknown as HTMLDivElement;
    browser.document.body.appendChild(
      host as unknown as InstanceType<typeof browser.HTMLElement>,
    );
    const { createRoot } = await import('react-dom/client');
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/register'] },
          createElement(RegisterPage),
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    const nativeSignupButton = [...host.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Cadastrar com Google',
    );
    assert.ok(nativeSignupButton);
    assert.equal(
      [...host.querySelectorAll('button')].some(
        (button) => button.textContent?.trim() === 'Entrar com Virki',
      ),
      false,
    );
    assert.doesNotMatch(host.textContent ?? '', /Virki/i);
    assertNoAuthenticationHelp(host.textContent ?? '');
    await act(async () => root!.unmount());
    root = undefined;
    host.remove();
    host = undefined;
  } finally {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    api.defaults.adapter = originalAdapter;
    useAuthStore.getState().setUser(null);
    if (originalAssign) {
      Object.defineProperty(browser.location, 'assign', originalAssign);
    } else {
      Reflect.deleteProperty(browser.location, 'assign');
    }
    browser.close();
    for (const key of globalKeys) {
      const descriptor = originals.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await browser.happyDOM.abort();
  }
});
