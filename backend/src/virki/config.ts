import { GOOGLE_ISSUER, type VirkiOidcConfig } from './oidc';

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

function readGoogleOidcConfig(
  env: Partial<NodeJS.ProcessEnv>,
): VirkiOidcConfig | null {
  const [clientId = '', clientSecret = '', redirectUri = ''] = [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
  ].map((key) => env[key]?.trim());
  if (!clientId && !clientSecret && !redirectUri) return null;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('A complete Google OIDC configuration is required');
  }
  if (!isCanonicalHttpsUrl(redirectUri)) {
    throw new Error('Google requires an HTTPS redirect URI');
  }
  return {
    provider: 'google',
    issuer: GOOGLE_ISSUER,
    clientId,
    clientSecret,
    redirectUri,
  };
}

/** Virki wins when configured; native Google is for installs without it. */
export function readSsoConfig(env: Partial<NodeJS.ProcessEnv>) {
  return readVirkiOidcConfig(env) ?? readGoogleOidcConfig(env);
}

export function getSsoConfig() {
  return readSsoConfig(process.env);
}
