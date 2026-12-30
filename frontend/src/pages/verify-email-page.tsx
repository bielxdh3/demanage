import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { AuthCard, AuthLoading } from '@/components/auth/auth-card';
import { PasswordFields } from '@/components/auth/password-fields';
import { validatePasswordPair } from '@/components/auth/password-validation';
import { RecoveryCodePanel } from '@/components/auth/recovery-code-panel';
import { Button } from '@/components/ui/button';
import { FieldGroup } from '@/components/ui/field';
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthStore } from '@/stores/auth-store';

export function VerifyEmailPage() {
  const navigate = useNavigate();
  const fetchMe = useAuthStore((state) => state.fetchMe);
  const verifyEmail = useAuthStore((state) => state.verifyEmail);
  const acknowledgeRecoveryCode = useAuthStore(
    (state) => state.acknowledgeRecoveryCode,
  );
  const recoveryCode = useAuthStore((state) => state.pendingRecoveryCode);
  const isLoading = useAuthStore((state) => state.isLoading);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmPasswordError, setConfirmPasswordError] = useState<
    string | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const token = window.location.hash.slice(1);
  const [error, setError] = useState<string | null>(
    token ? null : 'Link inválido ou expirado',
  );
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    void fetchMe();
  }, [fetchMe]);

  if (isLoading) return <AuthLoading />;

  async function handleVerify(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setFormError(null);
    setConfirmPasswordError(null);
    const issue = validatePasswordPair(password, confirmPassword);
    if (issue) {
      if (issue.field === 'confirm-password') {
        setConfirmPasswordError(issue.message);
      } else {
        setFormError(issue.message);
      }
      document.getElementById(`verify-email-${issue.field}`)?.focus();
      return;
    }

    setSubmitting(true);
    try {
      await verifyEmail(token, password);
    } catch (err) {
      const message = getApiErrorMessage(err, 'Não foi possível confirmar o e-mail');
      if (message === 'Link inválido ou expirado') setError(message);
      else setFormError(message);
    } finally {
      setSubmitting(false);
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

  return (
    <AuthCard
      title='Confirmar e-mail'
      footer={
        <Link to='/login' className='text-sm underline underline-offset-4'>
          Voltar para o login
        </Link>
      }
    >
      {error ? (
        <p role='alert' className='mb-4 text-sm text-destructive'>
          {error}
        </p>
      ) : null}
      {!error ? (
        <form onSubmit={handleVerify}>
          <FieldGroup>
            {formError ? (
              <p role='alert' className='text-sm text-destructive'>
                {formError}
              </p>
            ) : null}
            <PasswordFields
              idPrefix='verify-email'
              passwordLabel='Criar senha'
              confirmLabel='Confirmar senha'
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
            <Button type='submit' className='w-full' disabled={submitting}>
              Confirmar e-mail
            </Button>
          </FieldGroup>
        </form>
      ) : null}
    </AuthCard>
  );
}
