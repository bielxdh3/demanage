import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { ssoNameForLinkedProvider, useSsoStatus } from '@/lib/sso';
import { useAuthStore } from '@/stores/auth-store';

/** Asks for a fresh external login, required before sensitive actions on accounts
 * without a local password. */
export function VirkiReauthButton() {
  const [starting, setStarting] = useState(false);
  const linkedProvider = useAuthStore((state) => state.user?.linkedProvider);
  const linkedIdp = useAuthStore((state) => state.user?.linkedIdp);
  const { name: configuredName } = useSsoStatus();
  const name = ssoNameForLinkedProvider(
    linkedProvider,
    configuredName,
    linkedIdp,
  );
  const googleViaVirki =
    linkedProvider === 'virki' && linkedIdp === 'google';

  async function handleClick() {
    setStarting(true);
    try {
      const { data } = await api.post<{ authorizationUrl: string }>(
        '/auth/virki/start',
        {
          reauth: true,
          ...(googleViaVirki ? { idpHint: 'google' } : {}),
        },
      );
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      toast.error(
        linkedProvider === 'google' || googleViaVirki
          ? 'Não foi possível iniciar a entrada com Google'
          : getApiErrorMessage(
              err,
              `Não foi possível iniciar a entrada com ${name}`,
            ),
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
