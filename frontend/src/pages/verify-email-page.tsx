import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';

import { AuthCard, AuthLoading } from '@/components/auth/auth-card';
import { RecoveryCodePanel } from '@/components/auth/recovery-code-panel';
import { Button } from '@/components/ui/button';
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
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isLoading = useAuthStore((state) => state.isLoading);
  const [submitting, setSubmitting] = useState(false);
  const token = window.location.hash.slice(1);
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

  async function handleVerify() {
    setError(null);
    setSubmitting(true);
    try {
      await verifyEmail(token);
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
      <Button
        type='button'
        className='w-full'
        disabled={submitting || !token}
        onClick={() => void handleVerify()}
      >
        Confirmar e-mail
      </Button>
    </AuthCard>
  );
}
