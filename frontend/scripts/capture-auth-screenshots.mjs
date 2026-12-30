import { mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

import { chromium } from 'playwright';

const origin = 'http://127.0.0.1:4173';
const outputDirectory = path.resolve(process.cwd(), 'output/playwright');
const viewports = [
  { name: '1280', width: 1280, height: 800 },
  { name: '375', width: 375, height: 812 },
];
const pages = [
  { path: '/login', heading: 'Entrar', name: 'login' },
  {
    path: '/register',
    heading: 'Criar conta',
    name: 'register',
    emailAuthEnabled: false,
  },
  { path: '/register', heading: 'Criar conta', name: 'register-email' },
  {
    path: '/recuperar-senha',
    heading: 'Código de recuperação',
    name: 'offline-recovery',
  },
  {
    path: '/esqueci-senha',
    heading: 'Recuperar senha por e-mail',
    name: 'email-reset-request',
  },
  {
    path: '/confirmar-email#synthetic-one-time-token',
    heading: 'Confirmar e-mail',
    name: 'email-confirmation',
  },
  {
    path: '/redefinir-senha#synthetic-one-time-token',
    heading: 'Redefinir senha',
    name: 'email-reset',
  },
  { path: '/perfil', heading: 'Perfil', name: 'profile-password-change' },
];

// O CardTitle do shadcn é um div, sem papel de heading.
function title(page, text) {
  return page
    .locator('h1, [data-slot="card-title"]')
    .filter({ hasText: text })
    .first();
}

async function waitForPreview() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(origin);
      if (response.ok) return;
    } catch {
      // The preview process needs a moment to bind its local port.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('The frontend preview did not start');
}

function jsonResponse(route, status, data) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(data),
  });
}

async function stubAuthApi(page, { emailAuthEnabled, authenticated }) {
  await page.route('**/api/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname.replace(/^\/api/, '');
    if (pathname === '/auth/capabilities') {
      return jsonResponse(route, 200, { emailAuthEnabled });
    }
    if (pathname === '/auth/virki/status') {
      return jsonResponse(route, 200, {
        enabled: false,
        provider: null,
        googleHintEnabled: false,
        autoSignupEnabled: false,
      });
    }
    if (pathname === '/auth/me') {
      if (!authenticated) {
        return jsonResponse(route, 401, { error: 'Não autenticado' });
      }
      return jsonResponse(route, 200, {
        user: {
          id: 'capture-user',
          name: 'Pessoa de teste',
          email: 'capture@example.invalid',
          hasLocalPassword: true,
          hasRecoveryCode: true,
          virkiLinked: false,
          linkedProvider: null,
          linkedIdp: null,
          salary: 0,
          salaryReceiveDay: null,
          notes: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
    }
    if (pathname === '/auth/trusted-device') {
      return jsonResponse(route, 200, { devices: [] });
    }
    return jsonResponse(route, 200, []);
  });
}

async function capture(browser, viewport, pageSpec) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const authenticated = pageSpec.path === '/perfil';
  const { emailAuthEnabled = true } = pageSpec;
  await stubAuthApi(page, { emailAuthEnabled, authenticated });

  await page.goto(`${origin}${pageSpec.path}`, { waitUntil: 'networkidle' });
  await title(page, pageSpec.heading).waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.screenshot({
    path: path.join(outputDirectory, `${pageSpec.name}-${viewport.name}.png`),
    fullPage: true,
  });
  await context.close();
}

async function checkEmailScreensHidden(browser) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
  });
  const page = await context.newPage();
  await stubAuthApi(page, { emailAuthEnabled: false, authenticated: false });

  try {
    await page.goto(`${origin}/esqueci-senha`);
    await page.waitForURL(`${origin}/login`);
    await page.goto(`${origin}/register`);
    await page.locator('#register-password').waitFor();
    await page.goto(`${origin}/recuperar-senha`);
    await title(page, 'Código de recuperação').waitFor();
  } finally {
    await context.close();
  }
}

await mkdir(outputDirectory, { recursive: true });
const preview = spawn(
  'pnpm',
  ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', '4173'],
  { cwd: process.cwd(), stdio: 'ignore' },
);

try {
  await waitForPreview();
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of viewports) {
      for (const pageSpec of pages) {
        await capture(browser, viewport, pageSpec);
      }
    }
    await checkEmailScreensHidden(browser);
  } finally {
    await browser.close();
  }
} finally {
  preview.kill();
}
