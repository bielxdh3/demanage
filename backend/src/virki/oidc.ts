import * as oidc from 'openid-client';

export const GOOGLE_ISSUER = 'https://accounts.google.com';

/** The same flow serves Virki (default) and native Google sign-in. */
export type VirkiOidcConfig = {
  provider?: 'google';
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type VirkiAccount = {
  id: string;
  email: string;
  name: string;
  sessionVersion: number;
  virkiIssuer: string | null;
  virkiSubject: string | null;
  virkiIdp?: string | null;
};

export type VirkiFlowData = {
  nonce: string;
  codeVerifier: string;
  mode: 'login' | 'signup' | 'link';
  userId?: string;
  sessionVersion?: number;
  /** Set when the flow demands a new login: when it started (seconds). */
  reauthAt?: number;
};

export interface VirkiFlowStore {
  create(state: string, binding: string, data: VirkiFlowData): Promise<void>;
  consume(state: string, binding: string): Promise<VirkiFlowData | null>;
}

export interface VirkiUserStore {
  findByVirkiIdentity(
    issuer: string,
    subject: string,
  ): Promise<VirkiAccount | null>;
  recordGoogleIdp(
    userId: string,
    sessionVersion: number,
    issuer: string,
    subject: string,
  ): Promise<VirkiAccount | null>;
  hasVerifiedEmailMatch(email: string): Promise<boolean>;
  createPasswordlessAccount(input: {
    name: string;
    email: string;
    issuer: string;
    subject: string;
    virkiIdp?: 'google';
  }): Promise<VirkiAccount | null>;
  linkVirkiIdentity(
    userId: string,
    sessionVersion: number,
    issuer: string,
    subject: string,
    virkiIdp?: 'google',
  ): Promise<VirkiAccount | null>;
}

export type VirkiCallbackResult =
  /** `authTime`: when the person last proved who they are to Virki (seconds). */
  | {
      kind: 'login';
      user: VirkiAccount;
      authTime?: number;
      reauth?: boolean;
    }
  | { kind: 'unlinked'; emailMatch: boolean }
  | { kind: 'signup-rejected' }
  | { kind: 'linked'; user: VirkiAccount };

export class VirkiOidcError extends Error {
  /** `reauth`: the refused flow was a signed-in person confirming identity. */
  constructor(readonly reauth = false) {
    super('Invalid Virki sign-in response');
    this.name = 'VirkiOidcError';
  }
}

type VirkiOidcDependencies = {
  autoSignup?: boolean;
  config: VirkiOidcConfig;
  fetch?: typeof globalThis.fetch;
  flows: VirkiFlowStore;
  users: VirkiUserStore;
};

const SCOPE = 'openid profile email';
const CLOCK_SKEW_SECONDS = 30;

function httpsUrl(value: string, label: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid Virki ${label}`);
  }

  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`Invalid Virki ${label}`);
  }

  return url;
}

/** What differs between the two providers. */
function providerRules(config: VirkiOidcConfig): {
  alg: string;
  origins: string[];
  /** Extra parameters when a fresh decision is wanted / on every request. */
  fresh: Record<string, string>;
  always: Record<string, string>;
} {
  if (config.provider === 'google') {
    return {
      alg: 'RS256',
      // Google serves the token and JWKS endpoints from its API hosts.
      origins: [
        GOOGLE_ISSUER,
        'https://oauth2.googleapis.com',
        'https://www.googleapis.com',
      ],
      // Google has no prompt=login, and only sends auth_time when asked (and
      // enabled as "Session age claims" in the Google Cloud project).
      fresh: { prompt: 'select_account' },
      always: {
        claims: JSON.stringify({
          id_token: { auth_time: { essential: true } },
        }),
      },
    };
  }
  return {
    alg: 'ES256',
    origins: [new URL(config.issuer).origin],
    fresh: { prompt: 'login', max_age: '0' },
    always: {},
  };
}

type ProviderRules = ReturnType<typeof providerRules>;

function ensureTrustedMetadata(
  config: oidc.Configuration,
  issuer: URL,
  rules: ProviderRules,
) {
  const metadata = config.serverMetadata();
  if (
    metadata.issuer !== issuer.href.replace(/\/$/, '') &&
    metadata.issuer !== issuer.href
  ) {
    throw new Error('Virki issuer mismatch');
  }

  if (!metadata.id_token_signing_alg_values_supported?.includes(rules.alg)) {
    throw new Error(`Virki ${rules.alg} ID tokens are required`);
  }
  if (!metadata.code_challenge_methods_supported?.includes('S256')) {
    throw new Error('Virki PKCE S256 is required');
  }
  if (
    metadata.token_endpoint_auth_methods_supported &&
    !metadata.token_endpoint_auth_methods_supported.includes(
      'client_secret_basic',
    )
  ) {
    throw new Error('Virki client_secret_basic is required');
  }

  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.jwks_uri,
  ]) {
    if (!endpoint) throw new Error('Incomplete Virki OIDC metadata');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || !rules.origins.includes(url.origin)) {
      throw new Error('Virki OIDC endpoint is outside the configured issuer');
    }
  }
}

function callbackParameters(callbackUrl: URL) {
  const states = callbackUrl.searchParams.getAll('state');
  const codes = callbackUrl.searchParams.getAll('code');
  const errors = callbackUrl.searchParams.getAll('error');
  if (states.length !== 1 || !states[0]) throw new VirkiOidcError();
  return { state: states[0], codeCount: codes.length, errors };
}

function verifiedIdentity(
  claims: oidc.IDToken,
  config: VirkiOidcConfig,
  flow: VirkiFlowData,
) {
  const virkiIdp = (claims as oidc.IDToken & { virki_idp?: unknown }).virki_idp;
  const audience = claims.aud;
  const audiences = Array.isArray(audience) ? audience : [audience];
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== config.issuer ||
    !audiences.includes(config.clientId) ||
    (audiences.length > 1 && claims.azp !== config.clientId) ||
    typeof claims.exp !== 'number' ||
    claims.exp <= now ||
    claims.nonce !== flow.nonce ||
    typeof claims.sub !== 'string' ||
    !claims.sub
  ) {
    throw new VirkiOidcError();
  }

  return {
    subject: claims.sub,
    virkiIdp: typeof virkiIdp === 'string' ? virkiIdp : null,
    name:
      typeof claims.name === 'string' ? claims.name.trim().slice(0, 100) : '',
    email:
      claims.email_verified === true &&
      typeof claims.email === 'string' &&
      claims.email.trim()
        ? claims.email.trim().toLowerCase()
        : null,
  };
}

export function createVirkiOidcService(deps: VirkiOidcDependencies) {
  const issuer = httpsUrl(deps.config.issuer, 'issuer');
  const redirectUri = httpsUrl(deps.config.redirectUri, 'redirect URI');
  const rules = providerRules(deps.config);
  let configPromise: Promise<oidc.Configuration> | undefined;

  const customFetch: oidc.CustomFetch | undefined = deps.fetch
    ? (url, options) =>
        deps.fetch!(url, {
          method: options.method,
          headers: options.headers,
          body: options.body as BodyInit,
          redirect: options.redirect,
          signal: options.signal,
        })
    : undefined;

  async function getConfiguration() {
    if (!configPromise) {
      configPromise = oidc
        .discovery(
          issuer,
          deps.config.clientId,
          {
            client_secret: deps.config.clientSecret,
            id_token_signed_response_alg: rules.alg,
          },
          oidc.ClientSecretBasic(deps.config.clientSecret),
          customFetch ? { [oidc.customFetch]: customFetch } : undefined,
        )
        .then((configuration) => {
          ensureTrustedMetadata(configuration, issuer, rules);
          // Sem isto o openid-client confia no TLS e não confere a assinatura.
          oidc.enableNonRepudiationChecks(configuration);
          return configuration;
        });
      configPromise.catch(() => {
        configPromise = undefined;
      });
    }
    return configPromise;
  }

  async function beginFlow(
    mode: 'login' | 'signup' | 'link',
    binding: string,
    linkContext?: { userId: string; sessionVersion: number },
    idpHint?: 'google',
    reauth?: { userId: string; sessionVersion: number },
  ) {
    if (!binding) throw new Error('Missing Virki browser binding');
    const configuration = await getConfiguration();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);

    await deps.flows.create(state, binding, {
      nonce,
      codeVerifier,
      mode,
      ...(linkContext ?? {}),
      ...(reauth
        ? {
            userId: reauth.userId,
            sessionVersion: reauth.sessionVersion,
            reauthAt: Math.floor(Date.now() / 1000),
          }
        : {}),
    });

    const authorizationUrl = oidc.buildAuthorizationUrl(configuration, {
      redirect_uri: redirectUri.href,
      response_type: 'code',
      scope: SCOPE,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      ...(idpHint ? { idp_hint: idpHint } : {}),
      ...rules.always,
      ...(mode === 'signup' || reauth ? rules.fresh : {}),
    });
    return { state, authorizationUrl: authorizationUrl.href };
  }

  async function finishFlow(
    callbackUrl: URL,
    parameters: ReturnType<typeof callbackParameters>,
    flow: VirkiFlowData,
  ): Promise<VirkiCallbackResult> {
    if (
      parameters.codeCount !== 1 ||
      parameters.errors.length !== 0
    ) {
      throw new VirkiOidcError();
    }

    const configuration = await getConfiguration();
    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(configuration, callbackUrl, {
        expectedState: parameters.state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.codeVerifier,
        idTokenExpected: true,
      });
    } catch {
      throw new VirkiOidcError();
    }
    const claims = tokens.claims();
    if (!claims) throw new VirkiOidcError();
    const identity = verifiedIdentity(claims, deps.config, flow);
    const linkedIdp = identity.virkiIdp === 'google' ? 'google' : undefined;
    // Only Virki says when the person logged in. The browser can strip
    // prompt/max_age from the URL, so a reauthentication checks the age.
    // A missing or future value proves nothing.
    const authTime =
      typeof claims.auth_time === 'number' &&
      claims.auth_time <= Math.floor(Date.now() / 1000) + CLOCK_SKEW_SECONDS
        ? claims.auth_time
        : undefined;
    if (
      flow.reauthAt !== undefined &&
      (authTime === undefined ||
        authTime < flow.reauthAt - CLOCK_SKEW_SECONDS)
    ) {
      throw new VirkiOidcError();
    }
    const login = (account: VirkiAccount) => ({
      kind: 'login' as const,
      user: account,
      ...(authTime === undefined ? {} : { authTime }),
    });

    // Confirming identity only ever renews the session that asked for it:
    // no other account is signed in, linked or created.
    if (flow.reauthAt !== undefined) {
      const own = await deps.users.findByVirkiIdentity(
        deps.config.issuer,
        identity.subject,
      );
      if (
        !own ||
        own.id !== flow.userId ||
        own.sessionVersion !== flow.sessionVersion
      ) {
        throw new VirkiOidcError();
      }
      const confirmed = linkedIdp
        ? await deps.users.recordGoogleIdp(
            own.id,
            own.sessionVersion,
            deps.config.issuer,
            identity.subject,
          )
        : own;
      if (!confirmed) throw new VirkiOidcError();
      return { ...login(confirmed), reauth: true };
    }

    if (flow.mode === 'link') {
      const sessionVersion = flow.sessionVersion;
      if (
        !flow.userId ||
        typeof sessionVersion !== 'number' ||
        !Number.isSafeInteger(sessionVersion)
      ) {
        throw new VirkiOidcError();
      }
      const user = await deps.users.linkVirkiIdentity(
        flow.userId,
        sessionVersion,
        deps.config.issuer,
        identity.subject,
        linkedIdp,
      );
      if (!user) throw new VirkiOidcError();
      return { kind: 'linked', user };
    }

    const user = await deps.users.findByVirkiIdentity(
      deps.config.issuer,
      identity.subject,
    );
    if (user) {
      const confirmed = linkedIdp
        ? await deps.users.recordGoogleIdp(
            user.id,
            user.sessionVersion,
            deps.config.issuer,
            identity.subject,
          )
        : user;
      return confirmed
        ? login(confirmed)
        : { kind: 'unlinked', emailMatch: false };
    }
    const emailMatch = identity.email
      ? await deps.users.hasVerifiedEmailMatch(identity.email)
      : false;
    if (emailMatch) {
      const linkedUser = await deps.users.findByVirkiIdentity(
        deps.config.issuer,
        identity.subject,
      );
      if (linkedUser) {
        const confirmed = linkedIdp
          ? await deps.users.recordGoogleIdp(
              linkedUser.id,
              linkedUser.sessionVersion,
              deps.config.issuer,
              identity.subject,
            )
          : linkedUser;
        if (confirmed) return login(confirmed);
      }
      return { kind: 'unlinked', emailMatch };
    }
    if (flow.mode !== 'signup') {
      return { kind: 'unlinked', emailMatch: false };
    }
    // Through Virki, only its Google logins may create an account.
    const fromGoogle =
      deps.config.provider === 'google' || identity.virkiIdp === 'google';
    // Passwordless accounts confirm sensitive actions by auth_time only: a
    // provider that omits it would create an account nobody can recover or delete.
    if (
      !deps.autoSignup ||
      !fromGoogle ||
      !identity.email ||
      authTime === undefined
    )
      return { kind: 'signup-rejected' };

    const created = await deps.users.createPasswordlessAccount({
      name:
        identity.name ||
        identity.email.slice(0, identity.email.indexOf('@')) ||
        identity.email,
      email: identity.email,
      issuer: deps.config.issuer,
      subject: identity.subject,
      virkiIdp: linkedIdp,
    });
    if (created) return login(created);
    return {
      kind: 'unlinked',
      emailMatch: true,
    };
  }

  return {
    beginLogin(
      binding: string,
      idpHint?: 'google',
      reauth?: { userId: string; sessionVersion: number },
    ) {
      return beginFlow('login', binding, undefined, idpHint, reauth);
    },

    beginSignup(binding: string) {
      return beginFlow('signup', binding, undefined, 'google');
    },

    beginLink(userId: string, sessionVersion: number, binding: string) {
      return beginFlow('link', binding, { userId, sessionVersion });
    },

    async completeCallback(
      callbackUrlValue: string,
      binding: string,
    ): Promise<VirkiCallbackResult> {
      let callbackUrl: URL;
      try {
        callbackUrl = new URL(callbackUrlValue);
      } catch {
        throw new VirkiOidcError();
      }
      if (
        callbackUrl.origin !== redirectUri.origin ||
        callbackUrl.pathname !== redirectUri.pathname
      ) {
        throw new VirkiOidcError();
      }

      const parameters = callbackParameters(callbackUrl);
      const flow = await deps.flows.consume(parameters.state, binding);
      if (!flow) throw new VirkiOidcError();
      try {
        return await finishFlow(callbackUrl, parameters, flow);
      } catch (error) {
        if (flow.reauthAt !== undefined) throw new VirkiOidcError(true);
        throw error;
      }
    },
  };
}

export type VirkiOidcService = ReturnType<typeof createVirkiOidcService>;
