import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { markVirkiLoginStarted } from '@/stores/auth-store';

/** Forces a fresh Virki login, required before sensitive actions on accounts
 * without a local password. */
export function VirkiReauthButton() {
  const [starting, setStarting] = useState(false);

  async function handleClick() {
    setStarting(true);
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/start',
        { reauth: true },
      );
      markVirkiLoginStarted();
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      toast.error(
        getApiErrorMessage(err, 'Não foi possível iniciar a entrada com Virki'),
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
      Entrar de novo com o Virki
    </Button>
  );
}
