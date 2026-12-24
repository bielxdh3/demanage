import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import assert from 'node:assert/strict';
import test from 'node:test';

import { RecoverySection } from '@/components/profile/recovery-section';

test('passwordless recovery guidance explains how to set the first password', () => {
  for (const hasRecoveryCode of [false, true]) {
    const markup = renderToStaticMarkup(
      createElement(RecoverySection, {
        hasLocalPassword: false,
        hasRecoveryCode,
      }),
    );

    assert.match(markup, /guarde/i);
    assert.match(markup, /saia da sessão/i);
    assert.match(markup, /tela de login/i);
    assert.match(markup, /esqueci minha senha/i);
  }
});
