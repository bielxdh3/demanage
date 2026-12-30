import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { toast } from 'sonner';

import { AuthCard, AuthLoading } from '@/components/auth/auth-card';
import { PasswordFields } from '@/components/auth/password-fields';
import { validatePasswordPair } from '@/components/auth/password-validation';
import { RecoveryCodePanel } from '@/components/auth/recovery-code-panel';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage, getApiErrorStatus } from '@/lib/api-error';
import { useAuthEmailStatus } from '@/lib/auth-email';
import { useSsoStatus } from '@/lib/sso';
import { markVirkiLoginStarted, useAuthStore } from '@/stores/auth-store';

export function RegisterPage() {
  const navigate = useNavigate();
  const register = useAuthStore((state) => state.register);
  const acknowledgeRecoveryCode = useAuthStore(
    (state) => state.acknowledgeRecoveryCode,
  );
  const fetchMe = useAuthStore((state) => state.fetchMe);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isLoading = useAuthStore((state) => state.isLoading);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [confirmPasswordError, setConfirmPasswordError] = useState<
    string | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState<string | null>(null);
  const [verificationMessage, setVerificationMessage] = useState<string | null>(
    null,
  );
  const authEmail = useAuthEmailStatus();
  const sso = useSsoStatus();
  const nativeGoogle = sso.enabled && sso.provider === 'google';
  const virkiEnabled = sso.enabled && !nativeGoogle;
  const googleSignupEnabled =
    sso.enabled && sso.googleHintEnabled && sso.autoSignupEnabled;
  const [externalStarting, setExternalStarting] = useState<
    'google' | 'virki' | null
  >(null);
  const recoveryCode = useAuthStore((state) => state.pendingRecoveryCode);
  const [error, setError] = useState<string | null>(null);
  const resendVerificationEmail = useAuthStore(
    (state) => state.resendVerificationEmail,
  );

  useEffect(() => {
    void fetchMe();
  }, [fetchMe]);

  if (isLoading) return <AuthLoading />;

  // The session remount after signup must not hide the one-time code.
  if (!authEmail.settled && !recoveryCode) return <AuthLoading />;

  if (isAuthenticated && !recoveryCode) {
    return <Navigate to='/' replace />;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setEmailError(null);
    setConfirmPasswordError(null);

    const withPassword = !authEmail.emailAuthEnabled;
    const issue = withPassword
      ? validatePasswordPair(password, confirmPassword)
      : null;
    if (issue) {
      if (issue.field === 'confirm-password') {
        setConfirmPasswordError(issue.message);
      } else {
        setError(issue.message);
      }
      toast.error(issue.message);
      document.getElementById(`register-${issue.field}`)?.focus();
      return;
    }

    setSubmitting(true);

    try {
      const result = await register(
        name.trim(),
        email.trim(),
        withPassword ? password : undefined,
      );
      if ('recoveryCode' in result) {
        toast.success('Conta criada');
        return;
      }
      setVerificationEmail(email.trim());
      setVerificationMessage(
        result.message ??
          'Se o cadastro puder ser concluído, enviaremos um link para confirmar o e-mail.',
      );
    } catch (err) {
      const message = getApiErrorMessage(err, 'Não foi possível criar a conta');
      if (getApiErrorStatus(err) === 409) {
        setEmailError(message);
      } else {
        setError(message);
      }
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResendVerification() {
    if (!verificationEmail) return;
    setError(null);
    setResending(true);
    try {
      await resendVerificationEmail(verificationEmail);
      setVerificationMessage(
        'Se a conta puder ser confirmada, enviaremos um novo link.',
      );
    } catch (err) {
      const message = getApiErrorMessage(
        err,
        'Não foi possível enviar o link',
      );
      setError(message);
      toast.error(message);
    } finally {
      setResending(false);
    }
  }

  async function handleGoogleSignup() {
    setError(null);
    setExternalStarting('google');
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/signup/start',
        {},
      );
      markVirkiLoginStarted();
      window.location.assign(data.authorizationUrl);
    } catch {
      const message = 'Não foi possível iniciar o cadastro com Google';
      setError(message);
      toast.error(message);
    } finally {
      setExternalStarting(null);
    }
  }

  async function handleVirkiLogin() {
    setError(null);
    setExternalStarting('virki');
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/start',
        {},
      );
      markVirkiLoginStarted();
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      const message = getApiErrorMessage(
        err,
        'Não foi possível iniciar a entrada com Virki',
      );
      setError(message);
      toast.error(message);
    } finally {
      setExternalStarting(null);
    }
  }

  if (recoveryCode) {
    return (
      <AuthCard
        title='Seu código offline'
        footer={
          <Button
            type='button'
            className='w-full'
            onClick={() => {
              acknowledgeRecoveryCode();
              navigate('/', { replace: true });
            }}
          >
            Já guardei, continuar
          </Button>
        }
      >
        <RecoveryCodePanel recoveryCode={recoveryCode} />
      </AuthCard>
    );
  }

  if (verificationEmail) {
    return (
      <AuthCard
        title='Confirme seu e-mail'
        footer={
          <FieldDescription>
            <Link to='/login' className='underline underline-offset-4'>
              Entrar
            </Link>
          </FieldDescription>
        }
      >
        <FieldGroup>
          <p role='status' className='text-sm text-muted-foreground'>
            {verificationMessage} {verificationEmail}
          </p>
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          <Button
            type='button'
            variant='outline'
            className='w-full'
            disabled={resending}
            onClick={() => void handleResendVerification()}
          >
            {resending ? <Spinner data-icon='inline-start' /> : null}
            Reenviar confirmação
          </Button>
        </FieldGroup>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title='Criar conta'
      footer={
        <FieldDescription>
          Já tem conta?{' '}
          <Link to='/login' className='underline underline-offset-4'>
            Entrar
          </Link>
        </FieldDescription>
      }
    >
      <form onSubmit={handleSubmit}>
        <FieldGroup>
          {googleSignupEnabled ? (
            <Button
              type='button'
              variant='outline'
              className='min-h-11 w-full'
              disabled={submitting || externalStarting !== null}
              aria-busy={externalStarting === 'google'}
              onClick={() => void handleGoogleSignup()}
            >
              {externalStarting === 'google' ? (
                <Spinner data-icon='inline-start' />
              ) : null}
              {nativeGoogle ? 'Cadastrar com Google' : 'Entrar com Google'}
            </Button>
          ) : null}
          {virkiEnabled ? (
            <Button
              type='button'
              variant='outline'
              className='min-h-11 w-full'
              disabled={submitting || externalStarting !== null}
              aria-busy={externalStarting === 'virki'}
              onClick={() => void handleVirkiLogin()}
            >
              {externalStarting === 'virki' ? (
                <Spinner data-icon='inline-start' />
              ) : null}
              Entrar com Virki
            </Button>
          ) : null}
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          {authEmail.emailAuthEnabled ? (
            <>
              <Field>
                <FieldLabel htmlFor='register-name'>Nome</FieldLabel>
                <Input
                  id='register-name'
                  type='text'
                  autoComplete='name'
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field data-invalid={emailError ? true : undefined}>
                <FieldLabel htmlFor='register-email'>E-mail</FieldLabel>
                <Input
                  id='register-email'
                  type='email'
                  autoComplete='email'
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    setEmailError(null);
                  }}
                  aria-invalid={Boolean(emailError)}
                  aria-describedby={
                    emailError ? 'register-email-error' : undefined
                  }
                  required
                />
                {emailError ? (
                  <FieldError id='register-email-error'>{emailError}</FieldError>
                ) : null}
              </Field>
              {authEmail.emailAuthEnabled ? null : (
                <PasswordFields
                  idPrefix='register'
                  password={password}
                  confirmPassword={confirmPassword}
                  confirmError={confirmPasswordError}
                  onPasswordChange={(value) => {
                    setPassword(value);
                    setConfirmPasswordError(null);
                  }}
                  onConfirmPasswordChange={(value) => {
                    setConfirmPassword(value);
                    setConfirmPasswordError(null);
                  }}
                />
              )}
              <Button
                type='submit'
                className='w-full'
                disabled={submitting || externalStarting !== null}
              >
                {submitting ? <Spinner data-icon='inline-start' /> : null}
                Criar conta
              </Button>
            </>
          ) : null}
        </FieldGroup>
      </form>
    </AuthCard>
  );
}
