import { useEffect, useState } from 'react';

import { api } from '@/lib/api';

export type SsoProvider = 'virki' | 'google';
export type SsoName = 'Virki' | 'Google';

type SsoStatus = {
  enabled: boolean;
  provider?: SsoProvider | null;
  googleHintEnabled: boolean;
  autoSignupEnabled: boolean;
};

const DISABLED: SsoStatus = {
  enabled: false,
  googleHintEnabled: false,
  autoSignupEnabled: false,
};

/** Which external sign-in this installation offers: Virki, Google or none. */
export function useSsoStatus() {
  const [status, setStatus] = useState(DISABLED);
  // Until the answer arrives the provider is unknown: do not name it.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .get<SsoStatus>('/auth/virki/status')
      .then(({ data }) => {
        if (!active) return;
        setStatus(data);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setStatus(DISABLED);
      });
    return () => {
      active = false;
    };
  }, []);

  const provider: SsoProvider = status.provider ?? 'virki';
  const name: SsoName = provider === 'google' ? 'Google' : 'Virki';
  return { ...status, loaded, provider, name };
}
