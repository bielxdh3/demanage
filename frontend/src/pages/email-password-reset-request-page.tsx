import { useState } from 'react';
import { Link } from 'react-router';

import { AuthCard } from '@/components/auth/auth-card';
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
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthStore } from '@/stores/auth-store';

const SENT_MESSAGE =
  'Se houver uma conta com esse e-mail, enviaremos um link para redefinir a senha.';

export function EmailPasswordResetRequestPage() {
  const requestPasswordReset = useAuthStore(
    (state) => state.requestPasswordReset,
  );
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await requestPasswordReset(email.trim());
      setSent(true);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Não foi possível enviar o link'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCard
      title={sent ? 'Verifique seu e-mail' : 'Recuperar senha por e-mail'}
      footer={
        <FieldDescription>
          <Link to='/login' className='underline underline-offset-4'>
            Voltar para o login
          </Link>
        </FieldDescription>
      }
    >
      {sent ? (
        <p role='status' className='text-sm text-muted-foreground'>
          {SENT_MESSAGE}
        </p>
      ) : (
        <form onSubmit={handleSubmit}>
          <FieldGroup>
            <Field data-invalid={error ? true : undefined}>
              <FieldLabel htmlFor='email-reset-request-email'>E-mail</FieldLabel>
              <Input
                id='email-reset-request-email'
                type='email'
                autoComplete='email'
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                aria-invalid={Boolean(error)}
                aria-describedby={
                  error ? 'email-reset-request-error' : undefined
                }
                required
              />
              {error ? (
                <FieldError id='email-reset-request-error'>{error}</FieldError>
              ) : null}
            </Field>
            <Button type='submit' className='w-full' disabled={submitting}>
              {submitting ? <Spinner data-icon='inline-start' /> : null}
              Enviar link
            </Button>
          </FieldGroup>
        </form>
      )}
    </AuthCard>
  );
}
