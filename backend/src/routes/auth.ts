import { Router } from 'express';

import { bodyOf, requireUserId } from '@/http/request';
import {
  clearAuthCookie,
  setAuthCookie,
  signAuthToken,
  toPublicUser,
} from '@/lib/auth';
import { createLogoutHandler } from '@/lib/logout-handler';
import { isAuthEmailEnabled } from '@/lib/smtp-mailer';
import {
  authenticateTrustedDevice,
  beginTrustedDeviceChallenge,
  clearTrustedDeviceCookie,
  denyTrustedLogin,
  enrollTrustedDevice,
  listTrustedDevices,
  revokeTrustedDevice,
  setTrustedDeviceCookie,
} from '@/lib/trusted-device-login';
import { strictBrowserOrigin } from '@/middlewares/csrf-protection';
import { requireAuth } from '@/middlewares/require-auth';
import {
  authenticate,
  changePassword,
  deleteAccount,
  parseChangePassword,
  parseDeleteAccount,
  parseLogin,
  parseOptionalCurrentPassword,
  parseRecoverPassword,
  parseRegister,
  parseRegisterPassword,
  recoverPasswordWithSession,
  registerPendingUser,
  registerUser,
  rotateRecoveryCode,
} from '@/services/auth';
import {
  parseEmailFlowPassword,
  parseEmailRequest,
  parseEmailToken,
  requestPasswordReset,
  resendVerificationEmail,
  resetPasswordWithEmail,
  sendVerificationEmail,
  verifyEmailToken,
} from '@/services/email-auth';
import {
  parseUpdateProfile,
  salaryReceiveDayOf,
  updateProfile,
} from '@/services/profile';

const authRoutes = Router();

authRoutes.get('/auth/capabilities', (_req, res) => {
  res.json({ emailAuthEnabled: isAuthEmailEnabled() });
});

// A trusted-device cookie remains after routine logout. The global browser
// CSRF guard only applies when an auth JWT cookie exists, so these POSTs must
// require a trusted browser Origin or Referer independently.
authRoutes.use('/auth/trusted-device', (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'POST') return strictBrowserOrigin(req, res, next);
  next();
});

authRoutes.post(
  '/auth/trusted-device/enroll',
  requireAuth,
  async (req, res) => {
    const { id, label, expiresAt, cookie } = await enrollTrustedDevice(req);
    setTrustedDeviceCookie(res, cookie, req);
    res.status(201).json({ id, label, expiresAt });
  },
);

authRoutes.get('/auth/trusted-device', requireAuth, async (req, res) => {
  res.json({ devices: await listTrustedDevices(requireUserId(req)) });
});

authRoutes.post(
  '/auth/trusted-device/revoke',
  requireAuth,
  async (req, res) => {
    if (await revokeTrustedDevice(req)) clearTrustedDeviceCookie(res, req);
    res.json({ ok: true });
  },
);

authRoutes.post('/auth/trusted-device/challenge', async (req, res) => {
  res.json(await beginTrustedDeviceChallenge(req));
});

authRoutes.post('/auth/trusted-device/login', async (req, res) => {
  const proof = await authenticateTrustedDevice(req);
  if (proof.kind !== 'ok') return denyTrustedLogin(proof.kind);
  const user = await (
    await import('@/lib/prisma')
  ).prisma.user.findUnique({
    where: { id: proof.userId },
  });
  if (!user) return denyTrustedLogin('denied');
  setAuthCookie(res, signAuthToken(user.id, proof.sessionVersion), req);
  const salaryReceiveDay = await salaryReceiveDayOf(user.id);
  res.json({ user: toPublicUser(user, salaryReceiveDay) });
});

authRoutes.post('/auth/register', async (req, res) => {
  const body = bodyOf(req);
  const input = parseRegister(body);
  if (!isAuthEmailEnabled()) {
    const { user, recoveryCode } = await registerUser(
      input,
      parseRegisterPassword(body),
    );
    setAuthCookie(res, signAuthToken(user.id, user.sessionVersion), req);
    res.status(201).json({ user: toPublicUser(user, null), recoveryCode });
    return;
  }

  const registration = await registerPendingUser(input);
  if (registration) {
    void sendVerificationEmail(
      registration.user.id,
      registration.user.email,
      registration.verificationToken,
    );
  }
  res.status(202).json({
    ok: true,
    message:
      'Se o cadastro puder ser concluído, enviaremos um link para confirmar o e-mail.',
  });
});

authRoutes.post('/auth/resend-verification', async (req, res) => {
  const { email } = parseEmailRequest(bodyOf(req));
  await resendVerificationEmail(email);
  res.status(202).json({
    ok: true,
    message: 'Se a conta puder ser confirmada, enviaremos um novo link.',
  });
});

authRoutes.post('/auth/request-password-reset', async (req, res) => {
  const { email } = parseEmailRequest(bodyOf(req));
  await requestPasswordReset(email);
  res.status(202).json({
    ok: true,
    message:
      'Se houver uma conta com esse e-mail, enviaremos um link para redefinir a senha.',
  });
});

authRoutes.post('/auth/verify-email', async (req, res) => {
  const body = bodyOf(req);
  const { user, recoveryCode } = await verifyEmailToken(
    parseEmailToken(body),
    parseEmailFlowPassword(body),
  );
  setAuthCookie(res, signAuthToken(user.id, user.sessionVersion), req);
  res.json({
    ok: true,
    recoveryCode,
    user: toPublicUser(user, await salaryReceiveDayOf(user.id)),
  });
});

authRoutes.post('/auth/reset-password', async (req, res) => {
  const body = bodyOf(req);
  const result = await resetPasswordWithEmail(
    parseEmailToken(body),
    parseEmailFlowPassword(body),
  );
  setAuthCookie(
    res,
    signAuthToken(result.user.id, result.user.sessionVersion),
    req,
  );
  res.json({
    ok: true,
    recoveryCode: result.recoveryCode,
    user: toPublicUser(
      result.user,
      await salaryReceiveDayOf(result.user.id),
    ),
  });
});

authRoutes.post('/auth/login', async (req, res) => {
  const { email, password } = parseLogin(bodyOf(req));
  const user = await authenticate(email, password);

  setAuthCookie(res, signAuthToken(user.id, user.sessionVersion), req);
  const salaryReceiveDay = await salaryReceiveDayOf(user.id);
  res.json({ user: toPublicUser(user, salaryReceiveDay) });
});

authRoutes.post('/auth/recovery-code', requireAuth, async (req, res) => {
  const currentPassword = parseOptionalCurrentPassword(bodyOf(req));
  const recoveryCode = await rotateRecoveryCode(
    requireUserId(req),
    currentPassword,
    req.authSession?.virkiAuthAt,
  );
  res.json({ recoveryCode });
});

authRoutes.post('/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = parseChangePassword(bodyOf(req));
  const user = await changePassword(
    requireUserId(req),
    currentPassword,
    newPassword,
  );
  setAuthCookie(res, signAuthToken(user.id, user.sessionVersion), req);
  res.json({ user: toPublicUser(user, await salaryReceiveDayOf(user.id)) });
});

authRoutes.post('/auth/recover-password', async (req, res) => {
  const { user, recoveryCode } = await recoverPasswordWithSession(
    parseRecoverPassword(bodyOf(req)),
  );
  // Recovery code is already a one-time high-entropy account credential.
  // A new session needs no further password check, which would be blocked
  // by an attacker exhausting the independent failed-login budget.
  setAuthCookie(res, signAuthToken(user.id, user.sessionVersion), req);
  res.json({ ok: true, recoveryCode, user: toPublicUser(user, null) });
});

authRoutes.post('/auth/logout', createLogoutHandler());

authRoutes.get('/auth/me', requireAuth, async (req, res) => {
  const salaryReceiveDay = await salaryReceiveDayOf(requireUserId(req));
  res.json({ user: { ...req.user, salaryReceiveDay } });
});

authRoutes.patch('/auth/me', requireAuth, async (req, res) => {
  const userId = requireUserId(req);
  const input = parseUpdateProfile(bodyOf(req));
  const user = await updateProfile(userId, input);

  res.json({ user: toPublicUser(user, await salaryReceiveDayOf(userId)) });
});

authRoutes.delete('/auth/me', requireAuth, async (req, res) => {
  const currentPassword = parseDeleteAccount(bodyOf(req));
  await deleteAccount(
    requireUserId(req),
    currentPassword,
    req.authSession?.virkiAuthAt,
  );

  clearAuthCookie(res, req);
  res.json({ ok: true });
});

export default authRoutes;
