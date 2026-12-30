import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';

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
  const isLoading = useAuthStore((state) => state.isLoading);

  const token = window.location.hash.slice(1);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmPasswordError, setConfirmPasswordError] = useState<
    string | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(
    token ? null : 'Link inválido ou expirado',
  );
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    void fetchMe();
  }, [fetchMe]);

  if (isLoading) return <AuthLoading />;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setLinkError(null);
    setFormError(null);
    setConfirmPasswordError(null);
    const issue = validatePasswordPair(password, confirmPassword);
    if (issue) {
      if (issue.field === 'confirm-password') {
        setConfirmPasswordError(issue.message);
      } else {
        setFormError(issue.message);
      }
      document.getElementById(`email-reset-${issue.field}`)?.focus();
      return;
    }

    setSubmitting(true);
    try {
      await resetPasswordWithEmail(token, password);
    } catch (err) {
      const message = getApiErrorMessage(err, 'Não foi possível redefinir a senha');
      if (message === 'Link inválido ou expirado') setLinkError(message);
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
          {linkError ? (
            <p role='alert' className='text-sm text-destructive'>
              {linkError}
            </p>
          ) : null}
          {!linkError ? (
            <>
              {formError ? (
                <p role='alert' className='text-sm text-destructive'>
                  {formError}
                </p>
              ) : null}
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
