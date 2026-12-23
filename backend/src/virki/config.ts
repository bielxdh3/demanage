import type { VirkiOidcConfig } from './oidc';

const ENV_KEYS = [
  'VIRKI_ISSUER',
  'VIRKI_CLIENT_ID',
  'VIRKI_CLIENT_SECRET',
  'VIRKI_REDIRECT_URI',
] as const;

function isCanonicalHttpsUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function readVirkiOidcConfig(
  env: Partial<Pick<NodeJS.ProcessEnv, (typeof ENV_KEYS)[number]>>,
): VirkiOidcConfig | null {
  const values = ENV_KEYS.map((key) => env[key]?.trim() ?? '');
  if (values.every((value) => !value)) return null;
  if (values.some((value) => !value)) {
    throw new Error('A complete Virki OIDC configuration is required');
  }

  const [issuer, clientId, clientSecret, redirectUri] = values as [
    string,
    string,
    string,
    string,
  ];
  if (!isCanonicalHttpsUrl(issuer) || !isCanonicalHttpsUrl(redirectUri)) {
    throw new Error('Virki requires an HTTPS issuer and redirect URI');
  }

  return { issuer, clientId, clientSecret, redirectUri };
}

export function getVirkiOidcConfig() {
  return readVirkiOidcConfig(process.env);
}
