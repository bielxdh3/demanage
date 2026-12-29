import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from 'node:crypto';
import test from 'node:test';

import {
  createVirkiOidcService,
  type VirkiAccount,
  type VirkiFlowData,
  type VirkiFlowStore,
  type VirkiOidcConfig,
  VirkiOidcError,
  type VirkiUserStore,
} from './oidc';

const config: VirkiOidcConfig = {
  issuer: 'https://virki.test',
  clientId: 'demanage-client',
  clientSecret: 'test-secret',
  redirectUri: 'https://app.test/api/auth/virki/callback',
};

const signedInAt = () => Math.floor(Date.now() / 1000);

function base64url(value: Buffer | string) {
  return Buffer.from(value).toString('base64url');
}

function pkceChallenge(verifier: string) {
  return createHash('sha256').update(verifier).digest('base64url');
}

type TokenClaims = {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  virki_idp?: string;
  auth_time?: number;
  nonce?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
};

class SimulatedVirkiIssuer {
  constructor(private readonly issuerConfig: VirkiOidcConfig = config) {}

  private get google() {
    return this.issuerConfig.provider === 'google';
  }
  private readonly ecKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private readonly rsaKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private get keyPair() {
    return this.google ? this.rsaKeys : this.ecKeys;
  }
  private get alg() {
    return this.google ? 'RS256' : 'ES256';
  }
  // Endpoint override to simulate a provider that points somewhere else.
  tokenEndpoint?: string;
  private readonly codes = new Map<
    string,
    { challenge: string; claims: TokenClaims }
  >();
  private readonly usedCodes = new Set<string>();
  tokenRequests = 0;
  // Chave fora do JWKS publicado, para forjar a assinatura com o mesmo kid.
  forgedKey?: KeyObject;

  issueCode(authorizationUrl: string, code: string, claims: TokenClaims = {}) {
    const url = new URL(authorizationUrl);
    const challenge = url.searchParams.get('code_challenge');
    assert.ok(
      challenge,
      'authorization request should contain an S256 challenge',
    );
    assert.equal(
      url.searchParams.get('redirect_uri'),
      this.issuerConfig.redirectUri,
    );
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.ok(url.searchParams.get('state'));
    assert.ok(url.searchParams.get('nonce'));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), 'openid profile email');
    this.codes.set(code, {
      challenge,
      claims: {
        iss: this.issuerConfig.issuer,
        aud: this.issuerConfig.clientId,
        sub: 'virki-subject-1',
        email: 'pessoa@example.test',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 120,
        nonce: url.searchParams.get('nonce') ?? '',
        ...claims,
      },
    });
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (url.pathname === '/.well-known/openid-configuration') {
      return this.json({
        issuer: this.issuerConfig.issuer,
        // Google publishes these on three different hosts.
        authorization_endpoint: `${this.issuerConfig.issuer}/authorize`,
        token_endpoint:
          this.tokenEndpoint ??
          `${this.google ? 'https://oauth2.googleapis.com' : this.issuerConfig.issuer}/token`,
        jwks_uri: `${this.google ? 'https://www.googleapis.com' : this.issuerConfig.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: [this.alg],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') {
      return this.json({
        keys: [
          {
            ...this.keyPair.publicKey.export({ format: 'jwk' }),
            kid: 'virki-test-key',
            use: 'sig',
            alg: this.alg,
          },
        ],
      });
    }
    if (url.pathname === '/token') {
      this.tokenRequests += 1;
      const body = new URLSearchParams(String(init?.body ?? ''));
      const code = body.get('code') ?? '';
      const record = this.codes.get(code);
      const authorization = new Headers(init?.headers).get('authorization');
      assert.match(authorization ?? '', /^Basic /);
      assert.equal(
        decodeURIComponent(
          Buffer.from(
            authorization?.slice('Basic '.length) ?? '',
            'base64',
          ).toString(),
        ),
        `${this.issuerConfig.clientId}:${this.issuerConfig.clientSecret}`,
      );
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('redirect_uri'), this.issuerConfig.redirectUri);
      if (this.usedCodes.has(code) || !record) {
        return this.json({ error: 'invalid_grant' }, 400);
      }
      if (pkceChallenge(body.get('code_verifier') ?? '') !== record.challenge) {
        return this.json({ error: 'invalid_grant' }, 400);
      }
      this.usedCodes.add(code);
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        ...record.claims,
        iat: now,
      };
      const inputToken = `${base64url(JSON.stringify({ alg: this.alg, kid: 'virki-test-key' }))}.${base64url(JSON.stringify(claims))}`;
      const signature = sign('sha256', Buffer.from(inputToken), {
        key: this.forgedKey ?? this.keyPair.privateKey,
        ...(this.google ? {} : { dsaEncoding: 'ieee-p1363' as const }),
      });
      return this.json({
        access_token: 'synthetic-access-token',
        token_type: 'Bearer',
        expires_in: 300,
        id_token: `${inputToken}.${base64url(signature)}`,
      });
    }
    throw new Error(`Unexpected simulated issuer request: ${url.pathname}`);
  };

  private json(value: unknown, status = 200) {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
}

class MemoryFlowStore implements VirkiFlowStore {
  private readonly records = new Map<
    string,
    { binding: string; data: VirkiFlowData }
  >();

  async create(state: string, binding: string, data: VirkiFlowData) {
    this.records.set(state, { binding, data });
  }

  async consume(state: string, binding: string) {
    const record = this.records.get(state);
    if (!record || record.binding !== binding) return null;
    this.records.delete(state);
    return record.data;
  }
}

class MemoryUserStore implements VirkiUserStore {
  readonly createdAccounts: Array<{
    name: string;
    email: string;
    issuer: string;
    subject: string;
    virkiIdp?: 'google';
  }> = [];

  constructor(readonly users: VirkiAccount[]) {}

  async findByVirkiIdentity(issuer: string, subject: string) {
    return (
      this.users.find(
        (user) => user.virkiIssuer === issuer && user.virkiSubject === subject,
      ) ?? null
    );
  }

  async recordGoogleIdp(
    userId: string,
    sessionVersion: number,
    issuer: string,
    subject: string,
  ) {
    const user = this.users.find(
      (item) =>
        item.id === userId &&
        item.sessionVersion === sessionVersion &&
        item.virkiIssuer === issuer &&
        item.virkiSubject === subject,
    );
    if (user) user.virkiIdp = 'google';
    return user ?? null;
  }

  async hasVerifiedEmailMatch(email: string) {
    return this.users.some(
      (user) => user.email.toLowerCase() === email.toLowerCase(),
    );
  }

  async createPasswordlessAccount(input: {
    name: string;
    email: string;
    issuer: string;
    subject: string;
    virkiIdp?: 'google';
  }) {
    this.createdAccounts.push(input);
    const user = account({
      id: `created-user-${this.createdAccounts.length}`,
      name: input.name,
      email: input.email,
      virkiIssuer: input.issuer,
      virkiSubject: input.subject,
      virkiIdp: input.virkiIdp ?? null,
    });
    this.users.push(user);
    return user;
  }

  async linkVirkiIdentity(
    userId: string,
    sessionVersion: number,
    issuer: string,
    subject: string,
    virkiIdp?: 'google',
  ) {
    const user = this.users.find((item) => item.id === userId);
    if (
      !user ||
      user.sessionVersion !== sessionVersion ||
      (user.virkiIssuer === issuer && user.virkiSubject) ||
      this.users.some(
        (item) => item.virkiIssuer === issuer && item.virkiSubject === subject,
      )
    ) {
      return null;
    }
    user.virkiIssuer = issuer;
    user.virkiSubject = subject;
    user.virkiIdp = virkiIdp ?? null;
    return user;
  }
}

function account(overrides: Partial<VirkiAccount> = {}): VirkiAccount {
  return {
    id: 'local-user-1',
    email: 'pessoa@example.test',
    name: 'Pessoa',
    sessionVersion: 0,
    virkiIssuer: null,
    virkiSubject: null,
    ...overrides,
  };
}

function setup(
  users: VirkiAccount[] = [],
  issuerConfig = config,
  autoSignup = false,
) {
  const issuer = new SimulatedVirkiIssuer(issuerConfig);
  const store = new MemoryFlowStore();
  const userStore = new MemoryUserStore(users);
  const dependencies = {
    config: issuerConfig,
    fetch: issuer.fetch,
    flows: store,
    users: userStore,
    autoSignup,
  };
  const service = createVirkiOidcService(dependencies);
  return { issuer, service, userStore };
}

async function startLogin(service: ReturnType<typeof createVirkiOidcService>) {
  const binding = 'browser-preauth-value';
  return { ...(await service.beginLogin(binding)), binding };
}

async function startSignup(service: ReturnType<typeof createVirkiOidcService>) {
  const binding = 'browser-preauth-value';
  return { ...(await service.beginSignup(binding)), binding };
}

function callbackFor(state: string, code: string) {
  const url = new URL(config.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code', code);
  return url.toString();
}

test('rejects a callback whose state was not created for this browser', async () => {
  const { issuer, service } = setup([
    account({ virkiSubject: 'virki-subject-1' }),
  ]);
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'valid-code');

  await assert.rejects(
    service.completeCallback(
      callbackFor('different-state', 'valid-code'),
      flow.binding,
    ),
    /Invalid Virki sign-in response/,
  );
  assert.equal(issuer.tokenRequests, 0);
});

test('adds the Google identity-provider hint only to an explicitly hinted login', async () => {
  const { service } = setup();
  const flow = await Reflect.apply(service.beginLogin, service, [
    'browser-preauth-value',
    'google',
  ]);
  const url = new URL(flow.authorizationUrl);

  assert.equal(url.searchParams.get('idp_hint'), 'google');
  assert.ok(url.searchParams.get('state'));
  assert.ok(url.searchParams.get('nonce'));
  assert.ok(url.searchParams.get('code_challenge'));
});

test('rejects an ID token with a nonce that differs from the stored flow', async () => {
  const { issuer, service } = setup([
    account({ virkiSubject: 'virki-subject-1' }),
  ]);
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'wrong-nonce-code', {
    nonce: 'wrong-nonce',
  });

  await assert.rejects(
    service.completeCallback(
      callbackFor(flow.state, 'wrong-nonce-code'),
      flow.binding,
    ),
    /Invalid Virki sign-in response/,
  );
});

test('rejects ID tokens with an untrusted issuer, audience, expiry, or subject', async (t) => {
  const invalidClaims: Array<[string, TokenClaims]> = [
    ['issuer', { iss: 'https://other.test' }],
    ['audience', { aud: 'another-client' }],
    ['expiry', { exp: Math.floor(Date.now() / 1000) - 1 }],
    ['subject', { sub: '' }],
  ];

  for (const [name, claims] of invalidClaims) {
    await t.test(name, async () => {
      const { issuer, service } = setup([
        account({ virkiSubject: 'virki-subject-1' }),
      ]);
      const flow = await startLogin(service);
      issuer.issueCode(flow.authorizationUrl, `bad-${name}`, claims);

      await assert.rejects(
        service.completeCallback(
          callbackFor(flow.state, `bad-${name}`),
          flow.binding,
        ),
        /Invalid Virki sign-in response/,
      );
    });
  }
});

test('rejects an ID token whose signature does not match the published keys', async () => {
  const { issuer, service } = setup([
    account({ virkiIssuer: config.issuer, virkiSubject: 'virki-subject-1' }),
  ]);
  issuer.forgedKey = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  }).privateKey;
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'forged-signature-code');

  await assert.rejects(
    service.completeCallback(
      callbackFor(flow.state, 'forged-signature-code'),
      flow.binding,
    ),
    /Invalid Virki sign-in response/,
  );
});

test('rejects a reused authorization code even when a new state is valid', async () => {
  const { issuer, service } = setup([
    account({
      virkiIssuer: config.issuer,
      virkiSubject: 'virki-subject-1',
    }),
  ]);
  const first = await startLogin(service);
  issuer.issueCode(first.authorizationUrl, 'one-time-code');
  await service.completeCallback(
    callbackFor(first.state, 'one-time-code'),
    first.binding,
  );

  const second = await startLogin(service);
  issuer.issueCode(second.authorizationUrl, 'one-time-code');
  await assert.rejects(
    service.completeCallback(
      callbackFor(second.state, 'one-time-code'),
      second.binding,
    ),
    /Invalid Virki sign-in response/,
  );
  assert.equal(issuer.tokenRequests, 2);
});

test('does not auto-link an unlinked Virki subject to an email match', async () => {
  const user = account();
  const { issuer, service, userStore } = setup([user], config, true);
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'unlinked-code', {
    sub: 'new-virki-subject',
    email: user.email,
    email_verified: true,
  });

  const result = await service.completeCallback(
    callbackFor(flow.state, 'unlinked-code'),
    flow.binding,
  );

  assert.deepEqual(result, { kind: 'unlinked', emailMatch: true });
  assert.equal(user.virkiSubject, null);
  assert.equal(userStore.createdAccounts.length, 0);
});

test('creates an account only from the explicit signup flow with a signed Google IdP claim', async () => {
  const { issuer, service, userStore } = setup([], config, true);
  const flow = await startSignup(service);
  issuer.issueCode(flow.authorizationUrl, 'auto-signup-code', {
    sub: 'new-virki-subject',
    email: '  nova@example.test  ',
    email_verified: true,
    name: 'Nova Pessoa',
    virki_idp: 'google',
    auth_time: signedInAt(),
  });

  assert.equal(
    new URL(flow.authorizationUrl).searchParams.get('idp_hint'),
    'google',
  );

  const result = await service.completeCallback(
    callbackFor(flow.state, 'auto-signup-code'),
    flow.binding,
  );

  assert.equal(result.kind, 'login');
  assert.equal(userStore.createdAccounts.length, 1);
  assert.deepEqual(userStore.createdAccounts[0], {
    name: 'Nova Pessoa',
    email: 'nova@example.test',
    issuer: config.issuer,
    subject: 'new-virki-subject',
    virkiIdp: 'google',
  });
  assert.equal(userStore.users[0]?.virkiIssuer, config.issuer);
  assert.equal(userStore.users[0]?.virkiSubject, 'new-virki-subject');
});

test('records a verified Google IdP for an existing Virki identity', async () => {
  const existing = account({
    virkiIssuer: config.issuer,
    virkiSubject: 'virki-subject-1',
  });
  const { issuer, service, userStore } = setup([existing]);
  const flow = await service.beginLogin('browser-preauth-value', 'google');
  issuer.issueCode(flow.authorizationUrl, 'google-login-code', {
    sub: 'virki-subject-1',
    virki_idp: 'google',
  });

  const result = await service.completeCallback(
    callbackFor(flow.state, 'google-login-code'),
    'browser-preauth-value',
  );

  assert.equal(result.kind, 'login');
  assert.equal(userStore.users[0]?.virkiIdp, 'google');
});

test('requests Google reauthentication when signup starts with an existing password session', async () => {
  const { issuer, service, userStore } = setup([], config, true);
  const passwordSession = await startSignup(service);
  const passwordSessionAuthorization = new URL(
    passwordSession.authorizationUrl,
  );

  assert.equal(
    passwordSessionAuthorization.searchParams.get('idp_hint'),
    'google',
  );
  assert.equal(
    passwordSessionAuthorization.searchParams.get('prompt'),
    'login',
  );

  issuer.issueCode(passwordSession.authorizationUrl, 'password-session-code', {
    sub: 'password-session-subject',
    email: 'new-user@example.test',
    email_verified: true,
    virki_idp: 'password',
    auth_time: signedInAt(),
  });
  const passwordSessionResult = await service.completeCallback(
    callbackFor(passwordSession.state, 'password-session-code'),
    passwordSession.binding,
  );

  assert.deepEqual(passwordSessionResult, { kind: 'signup-rejected' });
  assert.equal(userStore.createdAccounts.length, 0);

  const googleReauthentication = await startSignup(service);
  issuer.issueCode(
    googleReauthentication.authorizationUrl,
    'google-reauthentication-code',
    {
      sub: 'google-reauthenticated-subject',
      email: 'new-user@example.test',
      email_verified: true,
      virki_idp: 'google',
      auth_time: signedInAt(),
    },
  );
  const googleResult = await service.completeCallback(
    callbackFor(googleReauthentication.state, 'google-reauthentication-code'),
    googleReauthentication.binding,
  );

  assert.equal(googleResult.kind, 'login');
  assert.equal(userStore.createdAccounts.length, 1);
});

test('does not create an account when a new Virki subject has no verified email', async () => {
  for (const claims of [
    { email: 'nova@example.test', email_verified: false },
    { email: 'nova@example.test', email_verified: undefined },
    { email: undefined, email_verified: true },
  ]) {
    const { issuer, service, userStore } = setup([], config, true);
    const flow = await startSignup(service);
    const code = `unverified-${userStore.createdAccounts.length}-${Math.random()}`;
    issuer.issueCode(flow.authorizationUrl, code, {
      sub: 'new-virki-subject',
      virki_idp: 'google',
      auth_time: signedInAt(),
      ...claims,
    });

    const result = await service.completeCallback(
      callbackFor(flow.state, code),
      flow.binding,
    );

    assert.deepEqual(result, { kind: 'signup-rejected' });
    assert.equal(userStore.createdAccounts.length, 0);
  }
});

test('keeps signup disabled by default for a verified Google identity', async () => {
  const { issuer, service, userStore } = setup();
  const flow = await startSignup(service);
  issuer.issueCode(flow.authorizationUrl, 'auto-signup-disabled-code', {
    sub: 'new-virki-subject',
    virki_idp: 'google',
    auth_time: signedInAt(),
  });

  const result = await service.completeCallback(
    callbackFor(flow.state, 'auto-signup-disabled-code'),
    flow.binding,
  );

  assert.deepEqual(result, { kind: 'signup-rejected' });
  assert.equal(userStore.createdAccounts.length, 0);
});

test('a normal Virki login cannot create an account even when the signed IdP is Google', async () => {
  const { issuer, service, userStore } = setup([], config, true);
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'login-with-google-claim', {
    sub: 'new-virki-subject',
    virki_idp: 'google',
    auth_time: signedInAt(),
  });

  const result = await service.completeCallback(
    callbackFor(flow.state, 'login-with-google-claim'),
    flow.binding,
  );

  assert.deepEqual(result, { kind: 'unlinked', emailMatch: false });
  assert.equal(userStore.createdAccounts.length, 0);
});

test('signup requires the signed virki_idp claim to be exactly google', async (t) => {
  const cases: Array<{
    name: string;
    virkiIdp?: string;
    expectedKind: 'signup-rejected' | 'login';
  }> = [
    { name: 'claim absent', expectedKind: 'signup-rejected' },
    {
      name: 'another identity provider',
      virkiIdp: 'virki',
      expectedKind: 'signup-rejected',
    },
    {
      name: 'Google identity provider',
      virkiIdp: 'google',
      expectedKind: 'login',
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const { issuer, service, userStore } = setup([], config, true);
      const flow = await startSignup(service);
      const code = `provider-${scenario.name}`;
      issuer.issueCode(flow.authorizationUrl, code, {
        sub: 'new-virki-subject',
        ...(scenario.virkiIdp ? { virki_idp: scenario.virkiIdp } : {}),
        auth_time: signedInAt(),
      });

      const result = await service.completeCallback(
        callbackFor(flow.state, code),
        flow.binding,
      );

      assert.equal(result.kind, scenario.expectedKind);
      assert.equal(
        userStore.createdAccounts.length,
        scenario.expectedKind === 'login' ? 1 : 0,
      );
    });
  }
});

test('rechecks a matching email identity after another callback creates it', async () => {
  const { issuer, service, userStore } = setup([], config, true);
  const first = await startSignup(service);
  const second = await startSignup(service);
  issuer.issueCode(first.authorizationUrl, 'first-racing-code', {
    sub: 'shared-virki-subject',
    email: 'race@example.test',
    email_verified: true,
    virki_idp: 'google',
    auth_time: signedInAt(),
  });
  issuer.issueCode(second.authorizationUrl, 'second-racing-code', {
    sub: 'shared-virki-subject',
    email: 'race@example.test',
    email_verified: true,
    virki_idp: 'google',
    auth_time: signedInAt(),
  });

  let releaseInitialLookups!: () => void;
  const bothInitialLookups = new Promise<void>((resolve) => {
    releaseInitialLookups = resolve;
  });
  const findByVirkiIdentity = userStore.findByVirkiIdentity.bind(userStore);
  let identityLookups = 0;
  userStore.findByVirkiIdentity = async (issuer, subject) => {
    identityLookups += 1;
    if (identityLookups <= 2) {
      if (identityLookups === 2) releaseInitialLookups();
      await bothInitialLookups;
      return null;
    }
    return findByVirkiIdentity(issuer, subject);
  };

  let releaseAccountCreated!: () => void;
  const accountCreated = new Promise<void>((resolve) => {
    releaseAccountCreated = resolve;
  });
  const hasVerifiedEmailMatch = userStore.hasVerifiedEmailMatch.bind(userStore);
  let emailChecks = 0;
  userStore.hasVerifiedEmailMatch = async (email) => {
    emailChecks += 1;
    if (emailChecks === 1) return false;
    await accountCreated;
    return hasVerifiedEmailMatch(email);
  };
  const createPasswordlessAccount =
    userStore.createPasswordlessAccount.bind(userStore);
  userStore.createPasswordlessAccount = async (input) => {
    const user = await createPasswordlessAccount(input);
    releaseAccountCreated();
    return user;
  };

  const results = await Promise.all([
    service.completeCallback(
      callbackFor(first.state, 'first-racing-code'),
      first.binding,
    ),
    service.completeCallback(
      callbackFor(second.state, 'second-racing-code'),
      second.binding,
    ),
  ]);

  assert.deepEqual(
    results.map((result) => result.kind),
    ['login', 'login'],
  );
  assert.equal(userStore.createdAccounts.length, 1);
  assert.equal(identityLookups, 3);
});

test('does not authenticate a subject from a different OIDC issuer', async () => {
  const user = account({
    virkiIssuer: config.issuer,
    virkiSubject: 'virki-subject-1',
  });
  const otherIssuer = { ...config, issuer: 'https://another-issuer.test' };
  const { issuer, service } = setup([user], otherIssuer);
  const flow = await startLogin(service);
  issuer.issueCode(flow.authorizationUrl, 'same-subject-other-issuer-code');

  const result = await service.completeCallback(
    callbackFor(flow.state, 'same-subject-other-issuer-code'),
    flow.binding,
  );

  assert.deepEqual(result, { kind: 'unlinked', emailMatch: true });
});

test('links an identity only through the authenticated explicit link flow', async () => {
  const user = account();
  const { issuer, service } = setup([user]);
  const binding = 'current-local-session-jwt';
  const flow = await service.beginLink(user.id, user.sessionVersion, binding);
  assert.equal(
    new URL(flow.authorizationUrl).searchParams.has('idp_hint'),
    false,
  );
  issuer.issueCode(flow.authorizationUrl, 'confirmed-link-code', {
    sub: 'new-virki-subject',
    email: user.email,
    email_verified: true,
  });

  const result = await service.completeCallback(
    callbackFor(flow.state, 'confirmed-link-code'),
    binding,
  );

  assert.deepEqual(result, { kind: 'linked', user });
  assert.equal(user.virkiSubject, 'new-virki-subject');
});

test('only a provider-proven or forced authentication counts as a recent Virki login', async () => {
  const account: VirkiAccount = {
    id: 'user-1',
    email: 'pessoa@example.test',
    name: 'Pessoa',
    sessionVersion: 0,
    virkiIssuer: config.issuer,
    virkiSubject: 'virki-subject-1',
  };
  const issuer = new SimulatedVirkiIssuer();
  const service = createVirkiOidcService({
    config,
    fetch: issuer.fetch,
    flows: new MemoryFlowStore(),
    users: new MemoryUserStore([account]),
  });
  async function login(code: string, reauth: boolean, claims: TokenClaims) {
    const flow = await service.beginLogin(
      'binding',
      undefined,
      reauth ? { userId: account.id, sessionVersion: 0 } : undefined,
    );
    assert.equal(
      new URL(flow.authorizationUrl).searchParams.get('prompt'),
      reauth ? 'login' : null,
    );
    assert.equal(
      new URL(flow.authorizationUrl).searchParams.get('max_age'),
      reauth ? '0' : null,
    );
    issuer.issueCode(flow.authorizationUrl, code, claims);
    const result = await service.completeCallback(
      `${config.redirectUri}?code=${code}&state=${flow.state}`,
      'binding',
    );
    assert.equal(result.kind, 'login');
    return result.kind === 'login' ? result.authTime : undefined;
  }
  const now = Math.floor(Date.now() / 1000);

  // A silent single sign-on proves nothing about who is at the browser.
  assert.equal(await login('silent', false, {}), undefined);
  assert.equal(await login('old', false, { auth_time: now - 3600 }), now - 3600);
  assert.ok(((await login('forced', true, { auth_time: now })) ?? 0) >= now);
  // Dropping prompt/max_age from the URL leaves no fresh proof: refused.
  await assert.rejects(login('stripped', true, {}), VirkiOidcError);
  await assert.rejects(
    login('stale', true, { auth_time: now - 3600 }),
    VirkiOidcError,
  );
});

test('a reauthentication is bound to the session user and never signs in anyone else', async () => {
  const account = (id: string, subject: string): VirkiAccount => ({
    id,
    email: `${id}@example.test`,
    name: id,
    sessionVersion: 0,
    virkiIssuer: config.issuer,
    virkiSubject: subject,
  });
  const issuer = new SimulatedVirkiIssuer();
  const users = new MemoryUserStore([
    account('user-1', 'virki-subject-1'),
    account('user-2', 'virki-subject-2'),
  ]);
  const service = createVirkiOidcService({
    config,
    fetch: issuer.fetch,
    flows: new MemoryFlowStore(),
    users,
  });
  async function reauth(
    code: string,
    sub: string,
    sessionVersion = 0,
    virkiIdp?: string,
  ) {
    const flow = await service.beginLogin('binding', undefined, {
      userId: 'user-1',
      sessionVersion,
    });
    issuer.issueCode(flow.authorizationUrl, code, {
      sub,
      ...(virkiIdp ? { virki_idp: virkiIdp } : {}),
      auth_time: Math.floor(Date.now() / 1000),
    });
    return service.completeCallback(
      `${config.redirectUri}?code=${code}&state=${flow.state}`,
      'binding',
    );
  }
  const refused = (error: unknown) =>
    error instanceof VirkiOidcError && error.reauth;

  const own = await reauth('own', 'virki-subject-1', 0, 'google');
  assert.equal(own.kind, 'login');
  assert.equal(own.kind === 'login' && own.reauth, true);
  assert.equal(users.users[0]?.virkiIdp, 'google');
  await assert.rejects(reauth('other', 'virki-subject-2'), refused);
  await assert.rejects(
    reauth('other-google', 'virki-subject-2', 0, 'google'),
    refused,
  );
  assert.equal(users.users[1]?.virkiIdp, undefined);
  await assert.rejects(reauth('nobody', 'virki-subject-9'), refused);
  await assert.rejects(reauth('revoked', 'virki-subject-1', 7), refused);
  assert.equal(users.createdAccounts.length, 0);
});

const googleConfig: VirkiOidcConfig = {
  provider: 'google',
  issuer: 'https://accounts.google.com',
  clientId: 'demanage.apps.googleusercontent.com',
  clientSecret: 'test-secret',
  redirectUri: 'https://app.test/api/auth/google/callback',
};

function googleCallback(state: string) {
  const url = new URL(googleConfig.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code', 'code');
  return url.toString();
}

test('native Google signs in a linked account and asks for auth_time', async () => {
  const { issuer, service } = setup(
    [
      account({
        virkiIssuer: googleConfig.issuer,
        virkiSubject: 'virki-subject-1',
      }),
    ],
    googleConfig,
  );
  const flow = await startLogin(service);
  const url = new URL(flow.authorizationUrl);
  assert.deepEqual(JSON.parse(url.searchParams.get('claims') ?? 'null'), {
    id_token: { auth_time: { essential: true } },
  });
  assert.equal(url.searchParams.get('idp_hint'), null);
  issuer.issueCode(flow.authorizationUrl, 'code');

  const result = await service.completeCallback(
    googleCallback(flow.state),
    flow.binding,
  );
  assert.equal(result.kind, 'login');
});

test('native Google signup creates a passwordless account, never merging by e-mail', async () => {
  for (const existing of [false, true]) {
    const { issuer, service, userStore } = setup(
      existing ? [account()] : [],
      googleConfig,
      true,
    );
    const flow = await startSignup(service);
    const url = new URL(flow.authorizationUrl);
    // Google only documents none, consent and select_account.
    assert.equal(url.searchParams.get('prompt'), 'select_account');
    issuer.issueCode(flow.authorizationUrl, 'code', {
      name: 'Pessoa Nova',
      auth_time: signedInAt(),
    });

    const result = await service.completeCallback(
      googleCallback(flow.state),
      flow.binding,
    );
    assert.equal(result.kind, existing ? 'unlinked' : 'login');
    assert.equal(userStore.createdAccounts.length, existing ? 0 : 1);
  }
});

test('native Google refuses an unverified e-mail, a forged signature and a foreign endpoint', async () => {
  const unverified = setup([], googleConfig, true);
  const flow = await startSignup(unverified.service);
  unverified.issuer.issueCode(flow.authorizationUrl, 'code', {
    email_verified: false,
    auth_time: signedInAt(),
  });
  const result = await unverified.service.completeCallback(
    googleCallback(flow.state),
    flow.binding,
  );
  assert.equal(result.kind, 'signup-rejected');

  const forged = setup([], googleConfig);
  forged.issuer.forgedKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  }).privateKey;
  const forgedFlow = await startLogin(forged.service);
  forged.issuer.issueCode(forgedFlow.authorizationUrl, 'code');
  await assert.rejects(
    forged.service.completeCallback(
      googleCallback(forgedFlow.state),
      forgedFlow.binding,
    ),
    VirkiOidcError,
  );

  const foreign = setup([], googleConfig);
  foreign.issuer.tokenEndpoint = 'https://evil.example/token';
  await assert.rejects(startLogin(foreign.service), /outside/);
});

test('native Google reauthentication needs a fresh auth_time', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const [authTime, accepted] of [
    [undefined, false],
    [now - 3600, false],
    [now, true],
  ] as const) {
    const { issuer, service } = setup(
      [
        account({
          virkiIssuer: googleConfig.issuer,
          virkiSubject: 'virki-subject-1',
        }),
      ],
      googleConfig,
    );
    const binding = 'browser-preauth-value';
    const flow = await service.beginLogin(binding, undefined, {
      userId: 'local-user-1',
      sessionVersion: 0,
    });
    issuer.issueCode(flow.authorizationUrl, 'code', { auth_time: authTime });
    const done = service.completeCallback(
      googleCallback(flow.state),
      binding,
    );
    if (accepted) assert.equal((await done).kind, 'login');
    else await assert.rejects(done, VirkiOidcError);
  }
});

test('no passwordless account without a usable auth_time', async () => {
  // Without it the account could never issue a recovery code or be deleted.
  for (const provider of [config, googleConfig]) {
    for (const authTime of [undefined, signedInAt() + 3600]) {
      const { issuer, service, userStore } = setup([], provider, true);
      const flow = await startSignup(service);
      issuer.issueCode(flow.authorizationUrl, 'code', {
        virki_idp: 'google',
        auth_time: authTime,
      });

      const result = await service.completeCallback(
        `${provider.redirectUri}?code=code&state=${flow.state}`,
        flow.binding,
      );

      assert.deepEqual(result, { kind: 'signup-rejected' }, `${authTime}`);
      assert.equal(userStore.createdAccounts.length, 0);
    }
  }
});
