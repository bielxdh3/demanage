import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { api } from '@/lib/api';
import { runDailyMaintenance } from '@/lib/daily-maintenance';
import { needsSyncRetry, type SyncResult } from '@/lib/open-finance-connection';
import { useCalendarStore } from '@/stores/calendar-store';

/** Reads the connected bank once a day; it never writes to the ledger. */
export function useOpenFinanceSync() {
  const queryClient = useQueryClient();
  const dayKey = useCalendarStore((state) => state.dayKey);

  useEffect(() => {
    runDailyMaintenance(queryClient, 'openFinance', dayKey, {
      run: async () =>
        (await api.post<SyncResult>('/open-finance/provider/sync')).data,
      needsRetry: needsSyncRetry,
    });
  }, [queryClient, dayKey]);
}
