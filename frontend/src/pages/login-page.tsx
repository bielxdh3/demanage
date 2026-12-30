import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';

import { AuthCard, AuthLoading } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthEmailStatus } from '@/lib/auth-email';
import { authenticatedRedirect, loginRedirect } from '@/lib/login-redirect';
import { useSsoStatus } from '@/lib/sso';
import { markVirkiLoginStarted, useAuthStore } from '@/stores/auth-store';

const TRANSIENT_MESSAGE =
  'A API não respondeu. Tenta de novo em alguns segundos.';

/** Timeouts, network drops and gateway errors: the request may not have reached the API. */
function isTransientFailure(err: unknown) {
  return (
    isAxiosError(err) &&
    (err.code === 'ECONNABORTED' ||
      err.code === 'ERR_NETWORK' ||
      err.response?.status === 504 ||
      err.response?.status === 502)
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const redirect = loginRedirect(location.state);
  const login = useAuthStore((state) => state.login);
  const trustedDeviceLogin = useAuthStore((state) => state.trustedDeviceLogin);
  const fetchMe = useAuthStore((state) => state.fetchMe);
  const completeVirkiLogin = useAuthStore((state) => state.completeVirkiLogin);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isLoading = useAuthStore((state) => state.isLoading);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const sso = useSsoStatus();
  const nativeGoogle = sso.enabled && sso.provider === 'google';
  const virkiEnabled = sso.enabled && !nativeGoogle;
  const virkiGoogleHintEnabled = virkiEnabled && sso.googleHintEnabled;
  const virkiAutoSignupEnabled = sso.enabled && sso.autoSignupEnabled;
  const [virkiStarting, setVirkiStarting] = useState<'virki' | 'google' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const authEmail = useAuthEmailStatus();

  const virkiResult = new URLSearchParams(location.search).get('virki');
  const virkiMessage = !sso.settled
    ? null
    : virkiResult === 'nao-vinculada'
      ? new URLSearchParams(location.search).get('sugestao') ===
        'conta-existente'
        ? 'O e-mail verificado sugere uma conta existente. Entre com a senha local e confirme o vínculo em Perfil.'
        : virkiAutoSignupEnabled
          ? 'Se você já tem conta, entre com sua senha local e confirme o vínculo em Perfil. Para criar uma conta nova pelo Google, use Cadastrar com Google na tela Criar conta.'
          : 'Se você já tem conta, entre com sua senha local e confirme o vínculo em Perfil. Para criar uma conta nova, use Criar conta.'
      : virkiResult === 'cadastro-nao-confirmado'
        ? 'Não foi possível confirmar o cadastro com Google. Nenhuma conta foi criada.'
        : virkiResult === 'erro'
          ? 'Não foi possível concluir a entrada. Tente novamente.'
          : null;

  useEffect(() => {
    if (virkiResult === 'entrou') void completeVirkiLogin();
    else void fetchMe();
  }, [fetchMe, completeVirkiLogin, virkiResult]);

  if (isLoading) return <AuthLoading />;

  if (isAuthenticated) {
    return (
      <Navigate to={authenticatedRedirect(location.search, redirect)} replace />
    );
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      await login(email.trim(), password);
      toast.success('Login realizado');
      navigate(redirect, { replace: true });
    } catch (err) {
      const message = isTransientFailure(err)
        ? TRANSIENT_MESSAGE
        : getApiErrorMessage(err, 'Não foi possível entrar');
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTrustedDeviceLogin() {
    setError(null);
    setSubmitting(true);
    try {
      await trustedDeviceLogin(email.trim(), password);
      toast.success('Login realizado com dispositivo confiável');
      navigate(redirect, { replace: true });
    } catch (err) {
      const message = isTransientFailure(err)
        ? TRANSIENT_MESSAGE
        : getApiErrorMessage(
            err,
            'Dispositivo não cadastrado ou credenciais inválidas',
          );
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVirkiLogin(idpHint?: 'google') {
    setError(null);
    const googleFlow = idpHint === 'google' || nativeGoogle;
    setVirkiStarting(googleFlow ? 'google' : 'virki');
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/start',
        idpHint ? { idpHint } : {},
      );
      markVirkiLoginStarted();
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      const message = isTransientFailure(err)
        ? TRANSIENT_MESSAGE
        : googleFlow
          ? 'Não foi possível iniciar a entrada com Google'
          : getApiErrorMessage(
              err,
              `Não foi possível iniciar a entrada com ${sso.name}`,
            );
      setError(message);
      toast.error(message);
    } finally {
      setVirkiStarting(null);
    }
  }

  return (
    <AuthCard
      title='Entrar'
      footer={
        <div className='flex flex-col gap-2'>
          <FieldDescription>
            Não tem conta?{' '}
            <Link to='/register' className='underline underline-offset-4'>
              Criar conta
            </Link>
          </FieldDescription>
          {authEmail.emailAuthEnabled ? (
            <FieldDescription>
              <Link
                to='/reenviar-confirmacao'
                className='underline underline-offset-4'
              >
                Reenviar confirmação
              </Link>
            </FieldDescription>
          ) : null}
        </div>
      }
    >
      <form onSubmit={handleSubmit}>
        <FieldGroup>
          {virkiMessage ? (
            <p role='status' className='text-sm text-muted-foreground'>
              {virkiMessage}
            </p>
          ) : null}
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          <Field>
            <FieldLabel htmlFor='login-email'>E-mail</FieldLabel>
            <Input
              id='login-email'
              type='email'
              autoComplete='email'
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor='login-password'>Senha</FieldLabel>
            <Input
              id='login-password'
              type='password'
              autoComplete='current-password'
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            <div className='flex flex-wrap gap-x-4 gap-y-2 text-sm'>
              {authEmail.emailAuthEnabled ? (
                <Link
                  to='/esqueci-senha'
                  className='underline underline-offset-4'
                >
                  Recuperar por e-mail
                </Link>
              ) : null}
              <Link
                to='/recuperar-senha'
                className='underline underline-offset-4'
              >
                Usar código offline
              </Link>
            </div>
          </Field>
          {nativeGoogle ? (
            <Button
              type='button'
              variant='outline'
              className='min-h-11 w-full'
              disabled={submitting || virkiStarting !== null}
              onClick={() => void handleVirkiLogin()}
            >
              {virkiStarting === 'google' ? (
                <Spinner data-icon='inline-start' />
              ) : null}
              Entrar com Google
            </Button>
          ) : null}
          {virkiEnabled ? (
            <>
              {virkiGoogleHintEnabled ? (
                <Button
                  type='button'
                  variant='outline'
                  className='min-h-11 w-full'
                  disabled={submitting || virkiStarting !== null}
                  onClick={() => void handleVirkiLogin('google')}
                >
                  {virkiStarting === 'google' ? (
                    <Spinner data-icon='inline-start' />
                  ) : null}
                  Entrar com Google
                </Button>
              ) : null}
              <Button
                type='button'
                variant='outline'
                className='min-h-11 w-full'
                disabled={submitting || virkiStarting !== null}
                onClick={() => void handleVirkiLogin()}
              >
                {virkiStarting === 'virki' ? (
                  <Spinner data-icon='inline-start' />
                ) : null}
                Entrar com Virki
              </Button>
            </>
          ) : null}
          <Button
            type='submit'
            className='w-full'
            disabled={submitting || virkiStarting !== null}
          >
            {submitting ? <Spinner data-icon='inline-start' /> : null}
            Entrar
          </Button>
          <Button
            type='button'
            variant='outline'
            className='w-full'
            disabled={
              submitting || virkiStarting !== null || !email.trim() || !password
            }
            onClick={() => void handleTrustedDeviceLogin()}
          >
            Entrar usando dispositivo confiável
          </Button>
        </FieldGroup>
      </form>
    </AuthCard>
  );
}
