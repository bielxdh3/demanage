import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { restartOpenFinanceSync } from '@/hooks/use-open-finance-sync';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import {
  getConnectionNotices,
  type ProviderConnection,
} from '@/lib/open-finance-connection';
import { queryKeys } from '@/lib/query-keys';
import { useCalendarStore } from '@/stores/calendar-store';

const CONNECTION_URL = '/open-finance/provider/connection';
type ConnectionAction = 'pause' | 'resume' | 'disconnect';

export function OpenFinanceConnectionCard() {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.openFinanceConnection;
  const dayKey = useCalendarStore((state) => state.dayKey);
  // Without data the card stays hidden; the page does not depend on it.
  const { data } = useQuery({
    queryKey,
    queryFn: async () =>
      (await api.get<ProviderConnection | { available: false }>(CONNECTION_URL))
        .data,
  });
  const connection = data?.available ? data : null;
  const [busyAction, setBusyAction] = useState<ConnectionAction | null>(null);
  const busy = busyAction !== null;
  const progressLabel =
    busyAction === 'pause'
      ? 'Pausando sincronização…'
      : busyAction === 'resume'
        ? 'Retomando sincronização…'
        : busyAction === 'disconnect'
          ? 'Desconectando banco…'
          : null;
  const [error, setError] = useState<string | null>(null);

  async function run(
    action: ConnectionAction,
    previous: ProviderConnection,
    request: () => Promise<{ data: ProviderConnection }>,
  ) {
    setBusyAction(action);
    setError(null);
    try {
      const { data: next } = await request();
      // An older read still in flight must not overwrite this answer.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, next);
      if (previous.paused && !next.paused) {
        restartOpenFinanceSync(queryClient, dayKey);
      }
    } catch (cause) {
      setError(
        getApiErrorMessage(
          cause,
          'Não foi possível concluir. Tente novamente.',
        ),
      );
    } finally {
      setBusyAction(null);
    }
  }

  if (!connection) return null;

  return (
    <section
      aria-labelledby='open-finance-connection-title'
      className='space-y-3 rounded-2xl border border-border bg-card/30 p-4 sm:p-6'
    >
      <h2 id='open-finance-connection-title' className='text-lg font-medium'>
        Sincronização do banco
      </h2>
      <p role='status' className='text-sm text-muted-foreground'>
        {connection.paused
          ? 'Pausada. Nada é consultado no banco.'
          : 'Ativa, uma consulta por dia ao abrir o app.'}{' '}
        Última consulta com sucesso:{' '}
        {connection.lastSyncedAt
          ? new Date(connection.lastSyncedAt).toLocaleString('pt-BR')
          : 'nenhuma'}
        .
        {connection.pendingCount > 0
          ? ` Movimentações para revisar na última sincronização: ${connection.pendingCount}.`
          : ''}
      </p>
      {connection.consentExpiresAt && !connection.consentExpired ? (
        <p className='text-sm text-muted-foreground'>
          Autorização válida até{' '}
          {new Date(connection.consentExpiresAt).toLocaleDateString('pt-BR')}.
        </p>
      ) : null}
      <p className='text-sm text-muted-foreground'>
        Última verificação do consentimento:{' '}
        {connection.consentCheckedAt
          ? new Date(connection.consentCheckedAt).toLocaleString('pt-BR')
          : 'não registrada'}
        .
      </p>
      <div role='status' aria-atomic='true'>
        {getConnectionNotices(connection).map((notice) => (
          <p key={notice} className='text-sm text-amber-400'>
            {notice}
          </p>
        ))}
      </div>
      {error ? (
        <p role='alert' className='text-sm text-destructive'>
          {error}
        </p>
      ) : null}
      {progressLabel ? (
        <p role='status' className='sr-only'>
          {progressLabel}
        </p>
      ) : null}
      <div aria-busy={busy} className='flex flex-col gap-2 sm:flex-row'>
        <Button
          type='button'
          variant='outline'
          className='min-h-11 w-full sm:w-auto'
          disabled={busy}
          onClick={() =>
            void run(connection.paused ? 'resume' : 'pause', connection, () =>
              api.put(CONNECTION_URL, { paused: !connection.paused }),
            )
          }
        >
          {busyAction === 'pause'
            ? 'Pausando sincronização…'
            : busyAction === 'resume'
              ? 'Retomando sincronização…'
              : connection.paused
                ? 'Retomar sincronização'
                : 'Pausar sincronização'}
        </Button>
        <Button
          type='button'
          variant='ghost'
          className='min-h-11 w-full sm:w-auto'
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                'Desconectar o banco? Os vínculos locais de contas e cartões serão removidos, mas os lançamentos já importados continuam. A autorização bancária permanece ativa até você revogá-la no Meu Pluggy.',
              )
            ) {
              void run('disconnect', connection, () =>
                api.delete(CONNECTION_URL),
              );
            }
          }}
        >
          {busyAction === 'disconnect'
            ? 'Desconectando banco…'
            : 'Desconectar banco'}
        </Button>
      </div>
    </section>
  );
}
