import { useEffect, useState } from 'react';

import { api } from '@/lib/api';

export type SsoProvider = 'virki' | 'google';
/** 'provedor externo' stands in while the installation's provider is unknown. */
export type SsoName = 'Virki' | 'Google' | 'provedor externo';

export function ssoNameForLinkedProvider(
  linkedProvider: SsoProvider | null | undefined,
  fallback: SsoName,
  linkedIdp?: 'google' | null,
): SsoName {
  if (linkedProvider === 'google' || linkedIdp === 'google') return 'Google';
  if (linkedProvider === 'virki') return 'Virki';
  return fallback;
}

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
  const [outcome, setOutcome] = useState<'pending' | 'loaded' | 'failed'>(
    'pending',
  );

  useEffect(() => {
    let active = true;
    void api
      .get<SsoStatus>('/auth/virki/status')
      .then(({ data }) => {
        if (!active) return;
        setStatus(data);
        setOutcome('loaded');
      })
      .catch(() => {
        if (active) setOutcome('failed');
      });
    return () => {
      active = false;
    };
  }, []);

  const provider: SsoProvider = status.provider ?? 'virki';
  // Do not name a provider nobody reported: no answer yet, a failed query or a
  // disabled installation. An older API omits it on an enabled (Virki) one.
  const known = outcome === 'loaded' && (status.provider || status.enabled);
  const name: SsoName = !known
    ? 'provedor externo'
    : provider === 'google'
      ? 'Google'
      : 'Virki';
  // settled: the query is over, so a callback result can be announced once.
  return { ...status, settled: outcome !== 'pending', provider, name };
}
