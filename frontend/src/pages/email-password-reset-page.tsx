import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';

import { AuthCard, AuthLoading } from '@/components/auth/auth-card';
import { PasswordFields } from '@/components/auth/password-fields';
import { validatePasswordPair } from '@/components/auth/password-validation';
import { RecoveryCodePanel } from '@/components/auth/recovery-code-panel';
import { Button } from '@/components/ui/button';
import {
  FieldDescription,
  FieldGroup,
} from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthStore } from '@/stores/auth-store';

export function EmailPasswordResetPage() {
  const navigate = useNavigate();
  const fetchMe = useAuthStore((state) => state.fetchMe);
  const resetPasswordWithEmail = useAuthStore(
    (state) => state.resetPasswordWithEmail,
  );
  const acknowledgeRecoveryCode = useAuthStore(
    (state) => state.acknowledgeRecoveryCode,
  );
  const recoveryCode = useAuthStore((state) => state.pendingRecoveryCode);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isLoading = useAuthStore((state) => state.isLoading);

  const token = window.location.hash.slice(1);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmPasswordError, setConfirmPasswordError] = useState<
    string | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(
    token ? null : 'Link inválido ou expirado',
  );

  useEffect(() => {
    void fetchMe();
  }, [fetchMe]);

  if (isLoading) return <AuthLoading />;
  if (isAuthenticated && !recoveryCode && !submitting) {
    return <Navigate to='/' replace />;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setConfirmPasswordError(null);
    const issue = validatePasswordPair(password, confirmPassword);
    if (issue) {
      if (issue.field === 'confirm-password') {
        setConfirmPasswordError(issue.message);
      } else {
        setError(issue.message);
      }
      document.getElementById(`email-reset-${issue.field}`)?.focus();
      return;
    }

    setSubmitting(true);
    try {
      await resetPasswordWithEmail(token, password);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Link inválido ou expirado'));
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
      title='Redefinir senha'
      footer={
        <FieldDescription>
          <Link to='/login' className='underline underline-offset-4'>
            Voltar para o login
          </Link>
        </FieldDescription>
      }
    >
      <form onSubmit={handleSubmit}>
        <FieldGroup>
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          {!error ? (
            <>
              <PasswordFields
                idPrefix='email-reset'
                passwordLabel='Nova senha'
                confirmLabel='Confirmar nova senha'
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
                {submitting ? <Spinner data-icon='inline-start' /> : null}
                Redefinir senha
              </Button>
            </>
          ) : null}
        </FieldGroup>
      </form>
    </AuthCard>
  );
}
