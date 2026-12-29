import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { type SsoProvider, useSsoStatus } from '@/lib/sso';

type VirkiLinkSectionProps = {
  linkedProvider: SsoProvider | null | undefined;
};

export function VirkiLinkSection({ linkedProvider }: VirkiLinkSectionProps) {
  const { enabled, provider, name: configuredName, googleHintEnabled } =
    useSsoStatus();
  const googleViaVirki =
    provider === 'virki' &&
    googleHintEnabled &&
    linkedProvider === 'google';
  const name = googleViaVirki ? 'Google' : configuredName;
  const linked = linkedProvider === provider || googleViaVirki;
  const [currentPassword, setCurrentPassword] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        getApiErrorMessage(err, `Não foi possível iniciar o vínculo com ${name}`),
      );
    } finally {
      setStarting(false);
    }
  }

  if (!enabled) return null;

  return (
    <section className='space-y-4 rounded-2xl border border-border bg-card/30 p-4 sm:p-6'>
      <div>
        <h2 className='text-lg font-medium'>Conta {name}</h2>
        <p className='mt-1 text-sm text-muted-foreground'>
          {linked
            ? `Sua conta ${name} está vinculada a este perfil.`
            : `Confirme sua senha atual antes de vincular uma conta ${name}.`}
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
            Vincular com {name}
          </Button>
        </form>
      )}
    </section>
  );
}
