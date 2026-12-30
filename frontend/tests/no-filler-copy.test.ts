import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ProfileSummary } from '@/components/profile/profile-summary';
import type { AuthUser } from '@/types/auth';

const user: AuthUser = {
  id: 'u1',
  name: 'Pessoa',
  email: 'pessoa@example.invalid',
  hasLocalPassword: true,
  hasRecoveryCode: true,
  virkiLinked: false,
  salary: 0,
  salaryReceiveDay: null,
  notes: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function summary(cardCount: number) {
  return renderToStaticMarkup(
    createElement(ProfileSummary, {
      user,
      cardCount,
      totalLimit: 0,
      totalCommitted: 0,
    }),
  );
}

function source(path: string) {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
}

test('profile summary pluralizes cards correctly in Portuguese', () => {
  assert.match(summary(0), /0 cartões/);
  assert.match(summary(1), /1 cartão\b/);
  assert.match(summary(2), /2 cartões/);
  for (const count of [0, 1, 2]) {
    assert.doesNotMatch(summary(count), /cartãoões/);
  }
});

test('profile summary drops filler copy and greeting', () => {
  const markup = summary(0);

  assert.doesNotMatch(markup, /Bem-vindo de volta/);
  assert.doesNotMatch(markup, /Configure salário e cartões/);
});

test('screens do not render the removed filler descriptions', () => {
  const forbidden: Array<[string, RegExp]> = [
    ['pages/dashboard-page.tsx', /Resumo financeiro até hoje|Saldo positivo|Saldo negativo/],
    ['pages/expenses-page.tsx', /Assinaturas, parcelas, dívidas/],
    ['pages/income-page.tsx', /Salário, freelances e outras fontes/],
    ['pages/currencies-page.tsx', /BTC e dólar como patrimônio/],
    ['pages/patrimony-page.tsx', /Tudo o que você possui hoje|Defina a data-base/],
    ['pages/piggy-page.tsx', /Reservas internas do patrimônio|Guardar normalmente transfere/],
    ['pages/integrations-page.tsx', /Gerencie os aplicativos autorizados/],
    ['components/profile/profile-info-form.tsx', /Esses dados alimentam/],
    ['components/profile/cards-section.tsx', /Vincule despesas recorrentes/],
    ['components/profile/trusted-device-section.tsx', /cookie secreto HttpOnly/],
  ];

  for (const [path, pattern] of forbidden) {
    assert.doesNotMatch(source(path), pattern, path);
  }
});

test('delete account and first-password guidance stay visible', () => {
  const deleteSection = source('components/profile/delete-account-section.tsx');
  assert.match(deleteSection, /Não dá para desfazer/);
  const recovery = source('components/profile/recovery-section.tsx');
  assert.match(recovery, /Esqueci minha senha/);
});

test('states kept after the filler cleanup stay visible', () => {
  assert.match(source('components/profile/recovery-section.tsx'), /invalida o atual/);
  assert.match(source('pages/integrations-page.tsx'), /não possui aplicativos autorizados/);
  assert.match(source('components/expenses/file-statement-import-dialog.tsx'), /Carregando lançamentos/);
  assert.match(source('components/integrations/open-finance-section.tsx'), /Sugestão: /);
});
