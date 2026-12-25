/** Only restore an OAuth consent step after login, never an arbitrary URL. */
export function loginRedirect(state: unknown): string {
  if (!state || typeof state !== 'object' || !('from' in state)) return '/';
  const from = state.from;
  if (!from || typeof from !== 'object' || !('pathname' in from) || !('search' in from)) return '/';
  if (from.pathname !== '/oauth/consent' || typeof from.search !== 'string') return '/';
  if (!/^\?uid=[A-Za-z0-9_-]{8,128}$/.test(from.search)) return '/';
  return `/oauth/consent${from.search}`;
}

/**
 * A signed-in user only reaches /login?virki=erro when linking failed; send
 * them to the profile so the failure is not dropped by the redirect.
 */
export function authenticatedRedirect(search: string, fallback: string): string {
  return new URLSearchParams(search).get('virki') === 'erro'
    ? '/perfil?virki=erro'
    : fallback;
}

const VIRKI_PROFILE_MESSAGES: Record<
  string,
  { text: string; failed: boolean }
> = {
  vinculada: { text: 'Conta Virki vinculada com sucesso.', failed: false },
  confirmada: {
    text: 'Identidade confirmada com o Virki. Repita a ação.',
    failed: false,
  },
  'reauth-erro': {
    text: 'Não foi possível confirmar sua identidade: entre no Virki com a mesma conta deste perfil e tente de novo.',
    failed: true,
  },
  erro: {
    text: 'Não foi possível concluir a operação com o Virki. Tente novamente.',
    failed: true,
  },
};

/** What the profile says after returning from Virki. */
export function virkiProfileMessage(search: string) {
  const result = new URLSearchParams(search).get('virki') ?? '';
  return VIRKI_PROFILE_MESSAGES[result] ?? null;
}
