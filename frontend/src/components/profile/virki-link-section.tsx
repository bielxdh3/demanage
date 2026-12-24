import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';

type VirkiLinkSectionProps = {
  linked: boolean;
};

export function VirkiLinkSection({ linked }: VirkiLinkSectionProps) {
  const [enabled, setEnabled] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .get<{ enabled: boolean }>('/auth/virki/status')
      .then(({ data }) => {
        if (active) setEnabled(data.enabled);
      })
      .catch(() => {
        if (active) setEnabled(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleLink(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setStarting(true);
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/link/start',
        { currentPassword },
      );
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      setError(
        getApiErrorMessage(err, 'Não foi possível iniciar o vínculo com Virki'),
      );
    } finally {
      setStarting(false);
    }
  }

  if (!enabled) return null;

  return (
    <section className='space-y-4 rounded-2xl border border-border bg-card/30 p-4 sm:p-6'>
      <div>
        <h2 className='text-lg font-medium'>Conta Virki</h2>
        <p className='mt-1 text-sm text-muted-foreground'>
          {linked
            ? 'Sua conta Virki está vinculada a este perfil.'
            : 'Confirme sua senha atual antes de vincular uma conta Virki.'}
        </p>
      </div>

      {linked ? (
        <p role='status' className='text-sm text-emerald-400'>
          Vínculo ativo
        </p>
      ) : (
        <form onSubmit={(event) => void handleLink(event)} className='space-y-3'>
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          ) : null}
          <div className='space-y-2 sm:max-w-sm'>
            <Label htmlFor='virki-link-password'>Senha atual</Label>
            <Input
              id='virki-link-password'
              type='password'
              autoComplete='current-password'
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </div>
          <Button type='submit' disabled={starting || !currentPassword}>
            {starting ? <Spinner data-icon='inline-start' /> : null}
            Vincular com Virki
          </Button>
        </form>
      )}
    </section>
  );
}
