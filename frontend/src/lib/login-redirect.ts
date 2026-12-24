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
