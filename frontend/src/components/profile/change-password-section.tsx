import { useState } from 'react';
import { toast } from 'sonner';

import { PasswordFields } from '@/components/auth/password-fields';
import { validatePasswordPair } from '@/components/auth/password-validation';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { getApiErrorMessage } from '@/lib/api-error';
import { useAuthStore } from '@/stores/auth-store';

export function ChangePasswordSection() {
  const changePassword = useAuthStore((state) => state.changePassword);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setConfirmError(null);
    const issue = validatePasswordPair(newPassword, confirmPassword);
    if (issue) {
      if (issue.field === 'confirm-password') {
        setConfirmError(issue.message);
      } else {
        setError(issue.message);
      }
      document.getElementById(`change-password-${issue.field}`)?.focus();
      return;
    }

    setSubmitting(true);
    try {
      await changePassword(currentPassword, newPassword);
      toast.success('Senha alterada');
    } catch (err) {
      const message = getApiErrorMessage(err, 'Não foi possível alterar a senha');
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className='space-y-4 rounded-2xl border border-border bg-card/20 p-4 sm:p-6'>
      <h2 className='text-lg font-medium'>Alterar senha</h2>
      <form onSubmit={handleSubmit}>
        <FieldGroup>
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          <Field>
            <FieldLabel htmlFor='change-password-current'>Senha atual</FieldLabel>
            <Input
              id='change-password-current'
              type='password'
              autoComplete='current-password'
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </Field>
          <PasswordFields
            idPrefix='change-password'
            passwordLabel='Nova senha'
            confirmLabel='Confirmar nova senha'
            password={newPassword}
            confirmPassword={confirmPassword}
            confirmError={confirmError}
            onPasswordChange={(value) => {
              setNewPassword(value);
              setConfirmError(null);
            }}
            onConfirmPasswordChange={(value) => {
              setConfirmPassword(value);
              setConfirmError(null);
            }}
          />
          <Button
            type='submit'
            className='w-full sm:w-auto'
            disabled={submitting}
          >
            {submitting ? <Spinner data-icon='inline-start' /> : null}
            Alterar senha
          </Button>
        </FieldGroup>
      </form>
    </section>
  );
}
