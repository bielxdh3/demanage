import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { listCards } from '@/lib/cards-api';
import {
  describeProviderCandidate,
  formatProviderCurrency,
  getNextProviderActionKey,
  getProviderRowView,
  summarizeProviderRows,
} from '@/lib/open-finance-provider-view';
import { invalidateDomain, queryKeys } from '@/lib/query-keys';

type Preview = {
  syncedAt: string;
  consentExpired?: boolean;
  accounts: Array<{
    id: string;
    type: string;
    name: string | null;
    balance: number | null;
    currencyCode?: string | null;
    cardId: string | null;
  }>;
  transactions: Array<{
    accountId: string;
    date: string;
    description: string;
    amount: string;
    currencyCode?: string | null;
    providerImportKey: string;
    fingerprint: string;
    reconciliation: string;
    candidates: Array<{
      id: string;
      kind: 'expense' | 'entry';
      name?: string;
      date?: string;
      imported?: boolean;
    }>;
  }>;
};

const MAX_LISTED_CANDIDATES = 5;

export function OpenFinanceProviderSection() {
  const queryClient = useQueryClient();
  const [available, setAvailable] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [cards, setCards] = useState<Array<{ id: string; name: string }>>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const rowActionRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusAfterPreviewRef = useRef<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  // `key` is the action that failed, so a row failure is shown on that row.
  const [error, setError] = useState<{ key: string; message: string } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let active = true;
    void api
      .get<{ available: boolean }>('/open-finance/provider')
      .then(({ data }) => {
        if (active) setAvailable(data.available);
      })
      .catch(() => {
        // The section stays hidden; the rest of the page does not depend on it.
      });
    return () => {
      active = false;
    };
  }, []);

  async function loadPreview(refresh = false) {
    const [{ data }, cardList] = await Promise.all([
      api.get<Preview>(
        '/open-finance/provider/preview',
        refresh ? { params: { refresh: true } } : undefined,
      ),
      listCards(),
    ]);
    setPreview(data);
    // The sync card on the same page shows the pending count this read stored.
    void queryClient.invalidateQueries({
      queryKey: queryKeys.openFinanceConnection,
    });
    setCards(cardList);
  }

  useEffect(() => {
    if (busy !== null) return;
    const completedKey = focusAfterPreviewRef.current;
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (completedKey === null) {
      // Disabling the control dropped its focus; give it back unless it moved.
      const focused = document.activeElement;
      if (trigger && (!focused || focused === document.body))
        (trigger.isConnected ? trigger : reviewButtonRef.current)?.focus();
      return;
    }
    if (!preview) {
      reviewButtonRef.current?.focus();
      focusAfterPreviewRef.current = null;
      return;
    }
    const nextKey = getNextProviderActionKey(
      preview.transactions,
      completedKey,
    );
    const nextButton = nextKey ? rowActionRefs.current.get(nextKey) : undefined;
    if (nextButton) nextButton.focus();
    else reviewButtonRef.current?.focus();
    focusAfterPreviewRef.current = null;
  }, [busy, preview]);

  async function run(
    key: string,
    action: () => Promise<string | null>,
    refresh = false,
    focusAfterPreview = false,
  ) {
    triggerRef.current = document.activeElement as HTMLElement | null;
    setBusy(key);
    setError(null);
    setNotice(null);
    let written: string | null = null;
    try {
      written = await action();
      setNotice(written);
      await loadPreview(refresh);
      if (focusAfterPreview) focusAfterPreviewRef.current = key;
    } catch (cause) {
      if (written) {
        // The write is committed; only the refresh failed. Drop the stale rows.
        setPreview(null);
        if (focusAfterPreview) focusAfterPreviewRef.current = key;
        setError({
          key,
          message:
            'A prévia não pôde ser atualizada. Use “Revisar importação” para atualizá-la.',
        });
      } else {
        setError({
          key,
          message: getApiErrorMessage(
            cause,
            'Não foi possível concluir. Tente novamente.',
          ),
        });
      }
    } finally {
      setBusy(null);
    }
  }

  if (!available) return null;

  const summary = preview ? summarizeProviderRows(preview.transactions) : null;
  const failedRow = preview?.transactions.find(
    (row) => row.providerImportKey === error?.key,
  )?.providerImportKey;

  return (
    <section
      aria-labelledby='open-finance-provider-title'
      className='space-y-4 rounded-2xl border border-border bg-card/30 p-4 sm:p-6'
    >
      <div className='space-y-2'>
        <h2 id='open-finance-provider-title' className='text-lg font-medium'>
          Banco conectado (Meu Pluggy)
        </h2>
        <p className='max-w-3xl text-sm text-muted-foreground'>
          Somente leitura do banco. Nada entra em Despesas ou Entradas sem a sua
          confirmação, linha por linha. Não importe transferências entre suas
          próprias contas nem salário que já está cadastrado.
        </p>
      </div>

      <Button
        ref={reviewButtonRef}
        type='button'
        className='min-h-11 w-full sm:w-auto'
        disabled={busy !== null}
        onClick={() => void run('preview', async () => null, true)}
      >
        {busy === 'preview' ? (
          <Spinner data-icon='inline-start' aria-label='Consultando o banco' />
        ) : null}
        Revisar importação
      </Button>

      {error && !failedRow ? (
        <p role='alert' className='text-sm text-destructive'>
          {error.message}
        </p>
      ) : null}
      <p role='status' className='text-sm text-emerald-400'>
        {notice}
        {preview?.consentExpired ? (
          <span className='block text-amber-400'>
            A autorização do banco venceu, então nada foi consultado. Renove no
            Meu Pluggy e revise de novo.
          </span>
        ) : null}
      </p>

      {preview && !preview.consentExpired && summary ? (
        <>
          <p className='text-sm text-muted-foreground'>
            Última consulta:{' '}
            {new Date(preview.syncedAt).toLocaleString('pt-BR')}.{' '}
            {summary.actionable} para revisar, {summary.imported} já importadas,{' '}
            {summary.held} retidas.
          </p>

          <ul aria-label='Contas conectadas' className='space-y-3'>
            {preview.accounts.map((account) => (
              <li
                key={account.id}
                className='flex flex-col gap-2 rounded-xl border border-border p-4 sm:flex-row sm:items-center sm:justify-between'
              >
                <div className='min-w-0'>
                  <p className='break-words text-sm font-medium'>
                    {account.name ?? 'Conta'}
                  </p>
                  <p className='text-base text-muted-foreground sm:text-sm'>
                    {account.type === 'CREDIT'
                      ? 'Saldo do cartão informado pelo banco'
                      : 'Saldo informado pelo banco'}
                    :{' '}
                    {account.balance === null
                      ? '—'
                      : formatProviderCurrency(
                          account.balance,
                          account.currencyCode,
                        )}
                  </p>
                </div>
                {account.type === 'CREDIT' ? (
                  <label className='flex flex-col gap-1 text-xs text-muted-foreground'>
                    Cartão no deManage
                    <select
                      value={account.cardId ?? ''}
                      disabled={busy !== null}
                      onChange={(event) => {
                        const cardId = event.target.value || null;
                        void run(account.id, async () => {
                          await api.put(
                            `/open-finance/provider/accounts/${encodeURIComponent(account.id)}/card`,
                            { cardId },
                          );
                          return 'Cartão atualizado.';
                        });
                      }}
                      className='min-h-11 rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:ring-3 focus-visible:ring-ring/30'
                    >
                      <option value=''>Nenhum</option>
                      {cards.map((card) => (
                        <option key={card.id} value={card.id}>
                          {card.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </li>
            ))}
          </ul>

          {preview.transactions.length === 0 ? (
            <p className='text-sm text-muted-foreground'>
              O banco não devolveu movimentações.
            </p>
          ) : (
            <ul aria-label='Movimentações do banco' className='space-y-3'>
              {preview.transactions.map((row) => {
                const view = getProviderRowView(row.reconciliation);
                const [year, month, day] = row.date.split('-');
                const sourceAccount = preview.accounts.find(
                  ({ id }) => id === row.accountId,
                );
                const sourceAccountLabel = `Conta de origem: ${sourceAccount?.name ?? 'Conta sem nome'}`;
                const creditPurchase =
                  sourceAccount?.type === 'CREDIT' && Number(row.amount) < 0;
                const destinationCardLabel = creditPurchase
                  ? `Cartão de destino no deManage: ${cards.find(({ id }) => id === sourceAccount?.cardId)?.name ?? 'Nenhum cartão vinculado'}`
                  : null;
                const linking = row.reconciliation === 'review_match';
                const pendingReceipt =
                  row.reconciliation === 'review_pending_receipt';
                const possibleDuplicate =
                  row.reconciliation === 'review_possible_duplicate';
                const target =
                  linking || pendingReceipt ? row.candidates[0] : undefined;
                // Every record to compare against, before any choice is made.
                const comparable =
                  possibleDuplicate || row.reconciliation === 'ambiguous'
                    ? row.candidates
                    : [];
                const showingAll = expanded.has(row.providerImportKey);
                const listed = showingAll
                  ? comparable
                  : comparable.slice(0, MAX_LISTED_CANDIDATES);
                const extra = Math.max(
                  comparable.length - MAX_LISTED_CANDIDATES,
                  0,
                );
                const listId = `candidates-${row.providerImportKey}`;
                const targetText = target?.name
                  ? `${target.kind === 'expense' ? 'despesa' : 'entrada'} “${target.name}”, de ${target.date?.split('-').reverse().join('/')}`
                  : null;
                return (
                  <li
                    key={row.providerImportKey}
                    className='flex flex-col gap-3 rounded-xl border border-border bg-background/40 p-4 sm:flex-row sm:items-center sm:justify-between'
                  >
                    <div className='min-w-0 space-y-1'>
                      <p className='break-words text-sm font-medium'>
                        {row.description}
                      </p>
                      <p className='text-base text-muted-foreground sm:text-sm'>
                        {day}/{month}/{year} ·{' '}
                        {Number(row.amount) < 0 ? 'Saída' : 'Entrada'} ·{' '}
                        {formatProviderCurrency(
                          Math.abs(Number(row.amount)),
                          row.currencyCode,
                        )}
                      </p>
                      <p className='break-words text-xs text-muted-foreground'>
                        {sourceAccountLabel}
                      </p>
                      {destinationCardLabel ? (
                        <p className='break-words text-xs text-muted-foreground'>
                          {destinationCardLabel}
                        </p>
                      ) : null}
                      <p className='text-xs text-muted-foreground'>
                        {view.label}
                      </p>
                      {targetText ? (
                        <p className='break-words text-xs text-foreground'>
                          {pendingReceipt
                            ? `Entrada correspondente: ${targetText}`
                            : `Será vinculado à ${targetText}`}
                        </p>
                      ) : null}
                      {listed.length ? (
                        <ul
                          id={listId}
                          aria-label={`Lançamentos parecidos com ${row.description}`}
                          className='space-y-1 text-xs text-foreground'
                        >
                          {listed.map((candidate) => (
                            <li key={candidate.id} className='break-words'>
                              {describeProviderCandidate({
                                ...candidate,
                                // Only imported records make a possible duplicate.
                                imported:
                                  possibleDuplicate || candidate.imported,
                              })}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {extra ? (
                        <Button
                          type='button'
                          variant='ghost'
                          className='h-auto min-h-11 py-2 whitespace-normal'
                          aria-expanded={showingAll}
                          aria-controls={listId}
                          onClick={() =>
                            setExpanded((keys) => {
                              const next = new Set(keys);
                              if (!next.delete(row.providerImportKey))
                                next.add(row.providerImportKey);
                              return next;
                            })
                          }
                        >
                          {showingAll
                            ? 'Mostrar menos'
                            : `Mostrar mais ${extra}`}
                        </Button>
                      ) : null}
                      {failedRow === row.providerImportKey ? (
                        <p role='alert' className='text-sm text-destructive'>
                          {error?.message}
                        </p>
                      ) : null}
                    </div>
                    {view.action && (!linking || targetText) ? (
                      <Button
                        ref={(element) => {
                          if (element)
                            rowActionRefs.current.set(
                              row.providerImportKey,
                              element,
                            );
                          else
                            rowActionRefs.current.delete(row.providerImportKey);
                        }}
                        type='button'
                        variant='outline'
                        className='h-auto min-h-11 w-full py-2 text-center whitespace-normal sm:w-auto'
                        disabled={busy !== null}
                        aria-describedby={listed.length ? listId : undefined}
                        aria-label={`${view.action}: ${row.description}, ${day}/${month}, ${sourceAccountLabel}${destinationCardLabel ? `, ${destinationCardLabel}` : ''}${targetText ? `, ${targetText}` : ''}`}
                        onClick={() =>
                          void run(
                            row.providerImportKey,
                            async () => {
                              await api.post('/open-finance/provider/import', {
                                providerImportKey: row.providerImportKey,
                                fingerprint: row.fingerprint,
                                // What this button offered; the server refuses if it changed.
                                reconciliation: row.reconciliation,
                                candidateId: row.candidates[0]?.id ?? null,
                                candidateIds: row.candidates.map(
                                  ({ id }) => id,
                                ),
                                cardId: sourceAccount?.cardId ?? null,
                              });
                              const ledgerKind =
                                row.candidates[0]?.kind ??
                                (Number(row.amount) < 0 ? 'expense' : 'entry');
                              void invalidateDomain(
                                queryClient,
                                ledgerKind === 'expense'
                                  ? 'expenses'
                                  : 'entries',
                              );
                              return 'Movimentação registrada.';
                            },
                            false,
                            true,
                          )
                        }
                      >
                        {busy === row.providerImportKey ? (
                          <Spinner
                            data-icon='inline-start'
                            aria-label='Registrando'
                          />
                        ) : null}
                        {view.action}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}
