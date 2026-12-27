import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { useSsoStatus } from '@/lib/sso';

/** Asks for a fresh external login, required before sensitive actions on accounts
 * without a local password. */
export function VirkiReauthButton() {
  const [starting, setStarting] = useState(false);
  const { name } = useSsoStatus();

  async function handleClick() {
    setStarting(true);
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/start',
        { reauth: true },
      );
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      toast.error(
        getApiErrorMessage(err, `Não foi possível iniciar a entrada com ${name}`),
      );
      setStarting(false);
    }
  }

  return (
    <Button
      type='button'
      variant='outline'
      className='h-auto min-h-11 w-full py-2 text-center whitespace-normal'
      disabled={starting}
      onClick={() => void handleClick()}
    >
      {starting ? <Spinner data-icon='inline-start' /> : null}
      Entrar de novo com o {name}
    </Button>
  );
}
