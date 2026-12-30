import { useEffect, useState } from 'react';

import { api } from '@/lib/api';

type AuthEmailCapabilities = { emailAuthEnabled: boolean };

export function useAuthEmailStatus() {
  const [emailAuthEnabled, setEmailAuthEnabled] = useState(false);
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .get<AuthEmailCapabilities>('/auth/capabilities')
      .then(({ data }) => {
        if (!active) return;
        setEmailAuthEnabled(data.emailAuthEnabled === true);
        setSettled(true);
      })
      .catch(() => {
        if (!active) return;
        setEmailAuthEnabled(false);
        setSettled(true);
      });
    return () => {
      active = false;
    };
  }, []);

  return { emailAuthEnabled, settled };
}
