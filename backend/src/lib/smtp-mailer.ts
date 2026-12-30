import nodemailer from 'nodemailer';

export type AuthEmailMessage = {
  to: string;
  subject: string;
  text: string;
};

type AuthEmailSettings = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  user?: string;
  password?: string;
  from: string;
};

export function getAuthEmailSettings(
  env: NodeJS.ProcessEnv = process.env,
): AuthEmailSettings | null {
  const host = env.SMTP_HOST?.trim() ?? '';
  const from = env.SMTP_FROM?.trim() ?? '';
  const user = env.SMTP_USER?.trim() ?? '';
  const password = env.SMTP_PASS ?? '';
  const configured = Boolean(host || from || user || password);
  if (!configured) return null;
  if (!host || !from) {
    throw new Error('SMTP_HOST and SMTP_FROM must be configured together');
  }
  if (Boolean(user) !== Boolean(password)) {
    throw new Error('SMTP_USER and SMTP_PASS must be configured together');
  }

  const portText = env.SMTP_PORT?.trim();
  const port = portText ? Number(portText) : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SMTP_PORT must be an integer from 1 to 65535');
  }

  const secureText = env.SMTP_SECURE?.trim().toLowerCase();
  if (secureText && secureText !== 'true' && secureText !== 'false') {
    throw new Error('SMTP_SECURE must be true or false');
  }
  const requireTlsText = env.SMTP_REQUIRE_TLS?.trim().toLowerCase();
  if (requireTlsText && requireTlsText !== 'true' && requireTlsText !== 'false') {
    throw new Error('SMTP_REQUIRE_TLS must be true or false');
  }
  const secure = secureText ? secureText === 'true' : port === 465;

  return {
    host,
    port,
    secure,
    requireTLS: !secure && requireTlsText !== 'false',
    ...(user ? { user, password } : {}),
    from,
  };
}

export function isAuthEmailEnabled() {
  return getAuthEmailSettings() !== null;
}

export function createAuthEmailLink(path: string, token: string) {
  const baseUrl = process.env.APP_URL?.trim() || 'http://localhost:5180';
  const url = new URL(path, baseUrl);
  url.hash = token;
  return url.toString();
}

export async function sendAuthEmail(message: AuthEmailMessage) {
  const settings = getAuthEmailSettings();
  if (!settings) throw new Error('SMTP is not configured');

  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    requireTLS: settings.requireTLS,
    ...(settings.user && settings.password
      ? { auth: { user: settings.user, pass: settings.password } }
      : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  try {
    await transport.sendMail({
      from: settings.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    });
  } finally {
    transport.close();
  }
}
