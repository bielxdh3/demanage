import type { SsoName } from './sso';

/** Only restore an OAuth consent step after login, never an arbitrary URL. */
export function loginRedirect(state: unknown): string {
  if (!state || typeof state !== 'object' || !('from' in state)) return '/';
  const from = state.from;
  if (
    !from ||
    typeof from !== 'object' ||
    !('pathname' in from) ||
    !('search' in from)
  )
    return '/';
  if (from.pathname !== '/oauth/consent' || typeof from.search !== 'string')
    return '/';
  if (!/^\?uid=[A-Za-z0-9_-]{8,128}$/.test(from.search)) return '/';
  return `/oauth/consent${from.search}`;
}

/**
 * A signed-in user only reaches /login?virki=erro when linking failed; send
 * them to the profile so the failure is not dropped by the redirect.
 */
export function authenticatedRedirect(
  search: string,
  fallback: string,
): string {
  return new URLSearchParams(search).get('virki') === 'erro'
    ? '/perfil?virki=erro'
    : fallback;
}

/** What the profile says after returning from the external sign-in. */
export function virkiProfileMessage(search: string, name: SsoName = 'Virki') {
  const at = `com o ${name}`;
  // Google has no forced re-login: only signing out of it renews the proof.
  const reauthHint =
    name === 'Google'
      ? 'saia da conta Google, entre de novo com a mesma conta deste perfil e tente outra vez.'
      : name === 'Virki'
        ? 'entre no Virki com a mesma conta deste perfil e tente de novo.'
        : 'entre de novo com a mesma conta deste perfil e tente outra vez.';
  const messages: Record<string, { text: string; failed: boolean }> = {
    vinculada: {
      text: `Conta ${name === 'provedor externo' ? 'externa' : name} vinculada com sucesso.`,
      failed: false,
    },
    confirmada: {
      text: `Identidade confirmada ${at}. Repita a ação.`,
      failed: false,
    },
    'reauth-erro': {
      text: `Não foi possível confirmar sua identidade: ${reauthHint}`,
      failed: true,
    },
    erro: {
      text: `Não foi possível concluir a operação ${at}. Tente novamente.`,
      failed: true,
    },
  };
  return messages[new URLSearchParams(search).get('virki') ?? ''] ?? null;
}
