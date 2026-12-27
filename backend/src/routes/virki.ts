import { randomBytes } from 'node:crypto';
import {
  type NextFunction,
  type Request,
  type Response,
  Router,
} from 'express';

import { forbidden, unauthorized } from '@/http/errors';
import { bodyOf, requireUserId } from '@/http/request';
import {
  AUTH_COOKIE_NAME,
  comparePassword,
  setAuthCookie,
  signAuthToken,
  verifyAuthToken,
} from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { strictBrowserOrigin } from '@/middlewares/csrf-protection';
import { requireAuth } from '@/middlewares/require-auth';
import { parseCurrentPassword } from '@/services/auth';
import { APP_URL } from '@/utils/var';

import { getSsoConfig } from '../virki/config';
import { createVirkiFlowStore } from '../virki/flow-store';
import {
  createVirkiOidcService,
  type VirkiOidcConfig,
  VirkiOidcError,
  type VirkiOidcService,
} from '../virki/oidc';
import { createVirkiUserStore } from '../virki/user-store';

const PREAUTH_COOKIE = '__Host-demanage-virki-preauth';
const FLOW_MAX_AGE_MS = 10 * 60 * 1000;

const virkiRoutes = Router();
let cachedConfigKey: string | undefined;
let cachedService: VirkiOidcService | undefined;

// The /auth/virki/* paths serve whichever provider is configured; Google also
// has its own callback path, the one registered in Google Cloud.
virkiRoutes.use(['/auth/virki', '/auth/google'], (_req, res, next) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

function currentConfig() {
  return getSsoConfig();
}

function providerName(config: VirkiOidcConfig) {
  return config.provider === 'google' ? 'Google' : 'Virki';
}

function googleSignupEnabled(config: VirkiOidcConfig) {
  if (config.provider === 'google') {
    return process.env.GOOGLE_AUTO_SIGNUP === 'true';
  }
  return (
    process.env.VIRKI_GOOGLE_HINT === 'true' &&
    process.env.VIRKI_AUTO_SIGNUP === 'true'
  );
}

// One effective configuration per request kind: what a flow starts with is what
// its callback finishes with.
function serviceFor(config: VirkiOidcConfig) {
  const autoSignup = googleSignupEnabled(config);
  const key = JSON.stringify({ config, autoSignup });
  if (cachedConfigKey !== key || !cachedService) {
    cachedConfigKey = key;
    cachedService = createVirkiOidcService({
      config,
      flows: createVirkiFlowStore(),
      users: createVirkiUserStore(),
      autoSignup,
    });
  }
  return cachedService;
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: FLOW_MAX_AGE_MS,
  };
}

function clearPreauthCookie(res: Response) {
  const options = cookieOptions();
  res.clearCookie(PREAUTH_COOKIE, {
    httpOnly: options.httpOnly,
    secure: options.secure,
    sameSite: options.sameSite,
    path: options.path,
  });
}

function frontEndUrl(path: string, params?: Record<string, string>) {
  const url = new URL(path, APP_URL ?? 'http://localhost:5180');
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.href;
}

// Não apaga o cookie preauth: um retorno que falhou pode ser de uma tentativa
// antiga, e o cookie atual já é o da mais nova (expira sozinho).
function redirectToLogin(res: Response, params: Record<string, string> = {}) {
  return res.redirect(303, frontEndUrl('/login', params));
}

/** Para onde o navegador volta depois de um callback aceito. */
export function virkiResultUrl(
  result:
    | { kind: 'login'; reauth?: boolean }
    | { kind: 'reauth-failed' }
    | { kind: 'signup-rejected' }
    | { kind: 'linked' }
    | { kind: 'unlinked'; emailMatch: boolean },
) {
  if (result.kind === 'linked') {
    return frontEndUrl('/perfil', { virki: 'vinculada' });
  }
  if (result.kind === 'signup-rejected') {
    return frontEndUrl('/login', { virki: 'cadastro-nao-confirmado' });
  }
  if (result.kind === 'reauth-failed') {
    return frontEndUrl('/perfil', { virki: 'reauth-erro' });
  }
  if (result.kind === 'login' && result.reauth) {
    return frontEndUrl('/perfil', { virki: 'confirmada' });
  }
  if (result.kind === 'login') {
    // A tela de login libera o bloqueio de um logout local anterior.
    return frontEndUrl('/login', { virki: 'entrou' });
  }
  return frontEndUrl('/login', {
    virki: 'nao-vinculada',
    ...(result.emailMatch ? { sugestao: 'conta-existente' } : {}),
  });
}

function oneCookie(req: Request, name: string) {
  const cookieHeader = req.get('cookie') ?? '';
  const matches = cookieHeader
    .split(';')
    .map((part) => part.trim().split('=', 1)[0])
    .filter((key) => key === name);
  // Ausente ou duplicado vira '', que nenhum fluxo armazenado aceita.
  const value: unknown = matches.length === 1 ? req.cookies?.[name] : '';
  return typeof value === 'string' ? value : '';
}

function callbackMatchesRequest(req: Request, config: VirkiOidcConfig) {
  const expected = new URL(config.redirectUri);
  const host = req.get('host');
  // O nginx do frontend publica a API em /api e remove o prefixo.
  return (
    req.secure &&
    host?.toLowerCase() === expected.host.toLowerCase() &&
    [req.path, `/api${req.path}`].includes(expected.pathname)
  );
}

virkiRoutes.get('/auth/virki/status', (_req, res) => {
  let config: VirkiOidcConfig | null = null;
  try {
    config = currentConfig();
  } catch {
    // An incomplete configuration keeps the buttons hidden.
  }
  const googleHintEnabled =
    config !== null &&
    (config.provider === 'google' || process.env.VIRKI_GOOGLE_HINT === 'true');
  res.json({
    enabled: config !== null,
    provider: config && (config.provider ?? 'virki'),
    googleHintEnabled,
    autoSignupEnabled: config !== null && googleSignupEnabled(config),
  });
});

async function startVirkiFlow(req: Request, res: Response, signup: boolean) {
  let config: VirkiOidcConfig | null;
  try {
    config = currentConfig();
  } catch {
    return res.status(503).json({ error: 'Login externo indisponível' });
  }
  if (!config)
    return res.status(404).json({ error: 'Login externo indisponível' });

  const body = bodyOf(req);
  if (signup && !googleSignupEnabled(config)) {
    return res.status(404).json({ error: 'Cadastro com Google indisponível' });
  }

  const idpHint =
    !signup &&
    !config.provider &&
    process.env.VIRKI_GOOGLE_HINT === 'true' &&
    body.idpHint === 'google'
      ? 'google'
      : undefined;
  const binding = randomBytes(32).toString('base64url');
  try {
    const service = serviceFor(config);
    const flow = signup
      ? await service.beginSignup(binding)
      : await service.beginLogin(
          binding,
          idpHint,
          // `requireAuth` already ran for a reauthentication.
          body.reauth === true
            ? {
                userId: requireUserId(req),
                sessionVersion: req.authSession?.sessionVersion ?? 0,
              }
            : undefined,
        );
    res.cookie(PREAUTH_COOKIE, binding, cookieOptions());
    return res.json({ authorizationUrl: flow.authorizationUrl });
  } catch {
    return res
      .status(503)
      .json({ error: `Não foi possível iniciar o login com ${providerName(config)}` });
  }
}

/** Only a signed-in person can ask to confirm who they are. */
function requireAuthToReauthenticate(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (bodyOf(req).reauth !== true) return next();
  return requireAuth(req, res, next);
}

/** The browser may have switched accounts while the person was at Virki. */
function holdsSessionOf(req: Request, userId: string, sessionVersion: number) {
  const token: unknown = req.cookies?.[AUTH_COOKIE_NAME];
  if (typeof token !== 'string') return false;
  try {
    const claims = verifyAuthToken(token);
    return (
      claims.userId === userId &&
      (claims.sessionVersion ?? 0) === sessionVersion
    );
  } catch {
    return false;
  }
}

/**
 * Signs with the session version the flow validated: a reset or revocation
 * that lands before the cookie is issued refuses it instead of renewing it.
 */
export async function virkiSessionToken(
  req: Request,
  result: {
    user: { id: string; sessionVersion: number };
    authTime?: number;
    reauth?: boolean;
  },
  findUser: (id: string) => Promise<{ sessionVersion: number } | null> = (id) =>
    prisma.user.findUnique({ where: { id } }),
) {
  const { id, sessionVersion } = result.user;
  const current = await findUser(id);
  if (current?.sessionVersion !== sessionVersion) return null;
  if (result.reauth && !holdsSessionOf(req, id, sessionVersion)) return null;
  return signAuthToken(id, sessionVersion, result.authTime);
}

virkiRoutes.post(
  '/auth/virki/start',
  requireAuthToReauthenticate,
  async (req, res) => {
    return startVirkiFlow(req, res, false);
  },
);

virkiRoutes.post('/auth/virki/signup/start', async (req, res) => {
  return startVirkiFlow(req, res, true);
});

virkiRoutes.post(
  '/auth/virki/link/start',
  requireAuth,
  strictBrowserOrigin,
  async (req, res) => {
    let config: VirkiOidcConfig | null;
    try {
      config = currentConfig();
    } catch {
      return res.status(503).json({ error: 'Login externo indisponível' });
    }
    if (!config)
      return res.status(404).json({ error: 'Login externo indisponível' });
    const currentPassword = parseCurrentPassword(bodyOf(req));
    const user = await prisma.user.findUnique({
      where: { id: requireUserId(req) },
    });
    if (!user) throw unauthorized();
    // 403, não 401: senha digitada errada não é sessão expirada.
    if (!(await comparePassword(currentPassword, user.passwordHash))) {
      throw forbidden('Senha atual inválida', 'INVALID_PASSWORD');
    }

    const binding = randomBytes(32).toString('base64url');
    try {
      const flow = await serviceFor(config).beginLink(
        user.id,
        user.sessionVersion,
        binding,
      );
      res.cookie(PREAUTH_COOKIE, binding, cookieOptions());
      return res.json({ authorizationUrl: flow.authorizationUrl });
    } catch {
      return res
        .status(503)
        .json({ error: `Não foi possível iniciar o vínculo com ${providerName(config)}` });
    }
  },
);

virkiRoutes.get(
  ['/auth/virki/callback', '/auth/google/callback'],
  async (req, res) => {
    let config: VirkiOidcConfig | null;
    try {
      config = currentConfig();
    } catch {
      return redirectToLogin(res, { virki: 'erro' });
    }
    if (!config || !callbackMatchesRequest(req, config)) {
      return redirectToLogin(res, { virki: 'erro' });
    }

    const binding = oneCookie(req, PREAUTH_COOKIE);

    try {
      // Caminho da URI cadastrada (com o prefixo do proxy), query do retorno.
      const callbackUrl = new URL(config.redirectUri);
      callbackUrl.search = new URL(req.originalUrl, callbackUrl).search;
      const result = await serviceFor(config).completeCallback(
        callbackUrl.href,
        binding,
      );
      clearPreauthCookie(res);

      if (result.kind !== 'login') {
        return res.redirect(303, virkiResultUrl(result));
      }

      const token = await virkiSessionToken(req, result);
      if (!token) {
        return result.reauth
          ? res.redirect(303, virkiResultUrl({ kind: 'reauth-failed' }))
          : redirectToLogin(res, { virki: 'erro' });
      }
      setAuthCookie(res, token, req);
      return res.redirect(303, virkiResultUrl(result));
    } catch (error) {
      if (error instanceof VirkiOidcError && error.reauth) {
        return res.redirect(303, virkiResultUrl({ kind: 'reauth-failed' }));
      }
      return redirectToLogin(res, { virki: 'erro' });
    }
  },
);

export default virkiRoutes;
