import { useState } from 'react';
import { Link } from 'react-router';

import { AuthCard } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldDescription,
  FieldLabel,
  FieldGroup,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthStore } from '@/stores/auth-store';

export function ResendEmailVerificationPage() {
  const resendVerificationEmail = useAuthStore(
    (state) => state.resendVerificationEmail,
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
      await resendVerificationEmail(email.trim());
      setSent(true);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Não foi possível enviar o link'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCard
      title={sent ? 'Verifique seu e-mail' : 'Reenviar confirmação'}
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
          Se a conta puder ser confirmada, enviaremos um novo link.
        </p>
      ) : (
        <form onSubmit={handleSubmit}>
          <FieldGroup>
            {error ? (
              <p role='alert' className='text-sm text-destructive'>
                {error}
              </p>
            ) : null}
            <Field>
              <FieldLabel htmlFor='resend-verification-email'>E-mail</FieldLabel>
              <Input
                id='resend-verification-email'
                type='email'
                autoComplete='email'
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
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
