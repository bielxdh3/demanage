import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { api } from '@/lib/api';
import {
  resetDailyMaintenance,
  runDailyMaintenance,
} from '@/lib/daily-maintenance';
import type { DayKey } from '@/lib/dates';
import { needsSyncRetry, type SyncResult } from '@/lib/open-finance-connection';
import { queryKeys } from '@/lib/query-keys';
import { useCalendarStore } from '@/stores/calendar-store';

function startOpenFinanceMaintenance(queryClient: QueryClient, dayKey: DayKey) {
  runDailyMaintenance(queryClient, 'openFinance', dayKey, {
    run: async () => {
      try {
        return (await api.post<SyncResult>('/open-finance/provider/sync'))
          .data;
      } finally {
        // Also after a failure: the server records it on the connection.
        const queryKey = queryKeys.openFinanceConnection;
        // A first read still in flight would otherwise be reused as is.
        await queryClient.cancelQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey });
      }
    },
    needsRetry: needsSyncRetry,
  });
}

export function restartOpenFinanceSync(
  queryClient: QueryClient,
  dayKey: DayKey,
) {
  resetDailyMaintenance(queryClient, 'openFinance');
  startOpenFinanceMaintenance(queryClient, dayKey);
}

/** Reads the connected bank once a day; it never writes to the ledger. */
export function useOpenFinanceSync() {
  const queryClient = useQueryClient();
  const dayKey = useCalendarStore((state) => state.dayKey);

  useEffect(() => {
    startOpenFinanceMaintenance(queryClient, dayKey);
  }, [queryClient, dayKey]);
}
