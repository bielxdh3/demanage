import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { api } from '@/lib/api';
import { getApiErrorMessage } from '@/lib/api-error';
import { formatCurrency } from '@/lib/format';
import {
  buildOpenFinanceReviewRows,
  getOpenFinanceReviewCounts,
  type OpenFinanceReviewRow,
  type OpenFinanceReviewStatus,
  resolveOpenFinanceReviewRow,
  selectOpenFinanceReviewRecord,
} from '@/lib/open-finance-review';
import { OPEN_FINANCE_DEMO_RECORDS } from '@/lib/open-finance-review-mock';
import {
  clearSubmittedCredentialValue,
  isFakePluggyKey,
} from '@/lib/open-finance-validation';

type FakePluggySnapshot = {
  provider: 'fake-pluggy-local';
  accounts: Array<{
    id: string;
    name: string;
    balance: string;
    currency: 'BRL';
  }>;
  transactions: Array<{
    id: string;
    accountId: string;
    description: string;
    amount: string;
    direction: 'credit' | 'debit';
    date: string;
    billId: string | null;
  }>;
  bills: Array<{
    id: string;
    cardName: string;
    periodStart: string;
    periodEnd: string;
    dueDate: string;
    totalAmount: string;
    status: 'open' | 'paid';
  }>;
};

type OpenFinanceState = {
  enabled: boolean;
  configured: boolean;
  syncedAt: string | null;
  snapshot: FakePluggySnapshot | null;
};

type CredentialField = 'clientId' | 'clientSecret';
type CredentialErrors = Partial<Record<CredentialField, string>>;

type ReviewableStatus = Exclude<OpenFinanceReviewStatus, 'pending'> | 'pending';

function fieldError(value: string, label: string) {
  if (!value) return `Informe ${label}.`;
  return isFakePluggyKey(value)
    ? undefined
    : 'Use somente um valor fictício começando com fake_ (até 128 caracteres).';
}

function formatAmount(value: string) {
  const amount = Number(value);
  return Number.isFinite(amount) ? formatCurrency(amount) : '—';
}

function dateLabel(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-');
  return year && month && day ? `${day}/${month}/${year}` : value;
}

export function OpenFinanceSection() {
  const [status, setStatus] = useState<OpenFinanceState | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'sync' | 'disconnect' | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<CredentialErrors>({});
  const [showErrorSummary, setShowErrorSummary] = useState(false);
  const [reviewRows, setReviewRows] = useState<OpenFinanceReviewRow[]>([]);
  const summaryRef = useRef<HTMLDivElement>(null);
  const focusSummary = useRef(false);

  useEffect(() => {
    let active = true;
    void api
      .get<OpenFinanceState>('/open-finance')
      .then(({ data }) => {
        if (active) {
          setStatus(data);
          setReviewRows(data.snapshot
            ? buildOpenFinanceReviewRows(data.snapshot.transactions, OPEN_FINANCE_DEMO_RECORDS)
            : []);
        }
      })
      .catch(() => {
        if (active) setLoadError('Não foi possível carregar a demonstração local.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [reloadKey]);

  useEffect(() => {
    if (!focusSummary.current) return;
    focusSummary.current = false;
    summaryRef.current?.focus();
  }, [fieldErrors, showErrorSummary]);

  function validateField(field: CredentialField, value: string, label: string) {
    const error = fieldError(value, label);
    const nextErrors = { ...fieldErrors };
    if (error) nextErrors[field] = error;
    else delete nextErrors[field];
    setFieldErrors(nextErrors);
    if (!Object.values(nextErrors).some(Boolean)) setShowErrorSummary(false);
  }

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setActionError(null);
    setNotice(null);

    const nextErrors: CredentialErrors = {
      clientId: fieldError(clientId, 'a identificação sintética'),
      clientSecret: fieldError(clientSecret, 'a chave secreta sintética'),
    };
    setFieldErrors(nextErrors);
    if (Object.values(nextErrors).some(Boolean)) {
      focusSummary.current = true;
      setShowErrorSummary(true);
      return;
    }

    setShowErrorSummary(false);
    setBusy('save');
    const submittedCredentials = { clientId, clientSecret };
    try {
      const { data } = await api.put<OpenFinanceState>('/open-finance/credentials', {
        ...submittedCredentials,
      });
      setStatus(data);
      setReviewRows(data.snapshot
        ? buildOpenFinanceReviewRows(data.snapshot.transactions, OPEN_FINANCE_DEMO_RECORDS)
        : []);
      setClientId((currentValue) =>
        clearSubmittedCredentialValue(currentValue, submittedCredentials.clientId),
      );
      setClientSecret((currentValue) =>
        clearSubmittedCredentialValue(currentValue, submittedCredentials.clientSecret),
      );
      setShowSecret(false);
      setNotice('Chaves enviadas foram salvas. Os valores enviados não serão exibidos novamente.');
    } catch (error) {
      setActionError(getApiErrorMessage(error, 'Não foi possível salvar as chaves sintéticas. Revise os valores e tente novamente.'));
    } finally {
      setBusy(null);
    }
  }

  async function handleSync() {
    setBusy('sync');
    setActionError(null);
    setNotice(null);
    try {
      const { data } = await api.post<OpenFinanceState>('/open-finance/sync', {});
      setStatus(data);
      setReviewRows(data.snapshot
        ? buildOpenFinanceReviewRows(data.snapshot.transactions, OPEN_FINANCE_DEMO_RECORDS)
        : []);
      setNotice('Dados fictícios sincronizados localmente.');
    } catch (error) {
      setActionError(getApiErrorMessage(error, 'Não foi possível sincronizar os dados fictícios. Tente novamente.'));
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    if (!window.confirm('Remover as chaves sintéticas e os dados fictícios desta demonstração local?')) return;

    setBusy('disconnect');
    setActionError(null);
    setNotice(null);
    try {
      const { data } = await api.delete<OpenFinanceState>('/open-finance/credentials');
      setStatus(data);
      setReviewRows([]);
      setNotice('Configuração e dados fictícios removidos.');
    } catch (error) {
      setActionError(getApiErrorMessage(error, 'Não foi possível remover a configuração local. Tente novamente.'));
    } finally {
      setBusy(null);
    }
  }

  const summaryErrors = [
    { field: 'clientId' as const, label: 'Identificação', id: 'open-finance-client-id' },
    { field: 'clientSecret' as const, label: 'Chave secreta', id: 'open-finance-client-secret' },
  ].filter(({ field }) => fieldErrors[field]);

  return (
    <section
      aria-labelledby='open-finance-title'
      className='space-y-5 rounded-2xl border border-border bg-card/30 p-4 sm:p-6'
    >
      <div className='flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between'>
        <div className='space-y-2'>
          <h2 id='open-finance-title' className='text-lg font-medium'>
            Pluggy local (demonstração)
          </h2>
          <p className='max-w-3xl text-sm text-muted-foreground'>
            Use apenas chaves fictícias começando com <code>fake_</code>. Esta tela usa dados sintéticos,
            não acessa a Pluggy e não altera Despesas, Entradas ou Patrimônio.
          </p>
        </div>
        <span className='w-fit rounded-full border border-border px-3 py-1 text-xs font-medium text-muted-foreground'>
          Somente local
        </span>
      </div>

      {loading ? (
        <p role='status' className='flex items-center gap-2 text-sm text-muted-foreground'>
          <Spinner aria-label='Carregando demonstração local' />
          Carregando demonstração local…
        </p>
      ) : loadError ? (
        <div className='space-y-3'>
          <p role='alert' className='text-sm text-destructive'>{loadError}</p>
          <Button
            type='button'
            variant='outline'
            className='min-h-11'
            onClick={() => {
              setLoading(true);
              setLoadError(null);
              setReloadKey((value) => value + 1);
            }}
          >
            Tentar novamente
          </Button>
        </div>
      ) : !status?.enabled ? (
        <div className='space-y-3 rounded-xl border border-border p-4'>
          {notice ? <p role='status' aria-live='polite' className='text-sm text-emerald-400'>{notice}</p> : null}
          {actionError ? <p role='alert' className='text-sm text-destructive'>{actionError}</p> : null}
          <p role='status' className='text-sm text-muted-foreground'>
            A demonstração local está desativada. Você ainda pode remover qualquer configuração ou dado fictício salvo.
          </p>
          <Button
            type='button'
            variant='destructive'
            className='min-h-11'
            disabled={busy !== null}
            onClick={() => void handleDisconnect()}
          >
            {busy === 'disconnect' ? <Spinner data-icon='inline-start' aria-label='Removendo configuração' /> : null}
            Remover configuração local
          </Button>
        </div>
      ) : (
        <div className='space-y-5'>
          <div className='flex flex-col gap-3 rounded-xl border border-border bg-background/40 p-4 sm:flex-row sm:items-center sm:justify-between'>
            <div className='space-y-1'>
              <p role='status' aria-live='polite' className='text-sm font-medium'>
                {status.configured
                  ? status.syncedAt
                    ? 'Demonstração configurada e sincronizada.'
                    : 'Demonstração configurada; aguardando sincronização.'
                  : 'Demonstração local sem configuração.'}
              </p>
              <p className='text-sm text-muted-foreground'>
                {status.configured
                  ? 'As chaves sintéticas ficam ocultas depois de salvas.'
                  : 'Nenhuma conexão de provedor está ativa neste ambiente.'}
              </p>
              {status.syncedAt ? (
                <p className='text-sm text-muted-foreground'>Última sincronização local: {new Date(status.syncedAt).toLocaleString('pt-BR')}</p>
              ) : null}
            </div>
            <span className='w-fit shrink-0 rounded-full border border-border px-3 py-1 text-xs font-medium text-muted-foreground'>
              {status.configured ? status.syncedAt ? 'Dados sintéticos atualizados' : 'Aguardando sincronização' : 'Não conectada'}
            </span>
          </div>

          {notice ? <p role='status' aria-live='polite' className='text-sm text-emerald-400'>{notice}</p> : null}
          {actionError ? <p role='alert' className='text-sm text-destructive'>{actionError}</p> : null}

          <form
            id='open-finance-credentials-form'
            noValidate
            onSubmit={(event) => void handleSave(event)}
            className='space-y-4 rounded-xl border border-border p-4'
          >
            <FieldSet className='gap-4'>
              <FieldLegend variant='label'>Chaves de teste</FieldLegend>

              {showErrorSummary && summaryErrors.length > 0 ? (
                <div
                  id='open-finance-error-summary'
                  ref={summaryRef}
                  role='alert'
                  tabIndex={-1}
                  aria-labelledby='open-finance-error-title'
                  className='space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm'
                >
                  <h3 id='open-finance-error-title' className='font-medium'>Revise as chaves informadas</h3>
                  <ul className='list-inside list-disc space-y-1'>
                    {summaryErrors.map(({ field, label, id }) => (
                      <li key={field}>
                        <a className='underline underline-offset-4' href={`#${id}`}>
                          {label}: {fieldErrors[field]}
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className='grid gap-4 md:grid-cols-2'>
                <Field data-invalid={Boolean(fieldErrors.clientId)}>
                  <FieldLabel htmlFor='open-finance-client-id'>Identificação sintética</FieldLabel>
                  <Input
                    id='open-finance-client-id'
                    type='password'
                    autoComplete='off'
                    autoCapitalize='none'
                    spellCheck={false}
                    abnt2={false}
                    value={clientId}
                    aria-required='true'
                    aria-invalid={Boolean(fieldErrors.clientId)}
                    aria-describedby={`open-finance-client-id-help${fieldErrors.clientId ? ' open-finance-client-id-error' : ''}`}
                    onChange={(event) => setClientId(event.target.value)}
                    onBlur={() => validateField('clientId', clientId, 'a identificação sintética')}
                    className='min-h-11 rounded-lg'
                  />
                  <FieldDescription id='open-finance-client-id-help'>Valor fictício no formato fake_…</FieldDescription>
                  {fieldErrors.clientId ? <FieldError id='open-finance-client-id-error'>{fieldErrors.clientId}</FieldError> : null}
                </Field>

                <Field data-invalid={Boolean(fieldErrors.clientSecret)}>
                  <FieldLabel htmlFor='open-finance-client-secret'>Chave secreta sintética</FieldLabel>
                  <div className='relative'>
                    <Input
                      id='open-finance-client-secret'
                      type={showSecret ? 'text' : 'password'}
                      autoComplete='off'
                      autoCapitalize='none'
                      spellCheck={false}
                      abnt2={false}
                      value={clientSecret}
                      aria-required='true'
                      aria-invalid={Boolean(fieldErrors.clientSecret)}
                      aria-describedby={`open-finance-client-secret-help${fieldErrors.clientSecret ? ' open-finance-client-secret-error' : ''}`}
                      onChange={(event) => setClientSecret(event.target.value)}
                      onBlur={() => validateField('clientSecret', clientSecret, 'a chave secreta sintética')}
                      className='min-h-11 rounded-lg pr-14'
                    />
                    <Button
                      type='button'
                      variant='ghost'
                      size='icon-lg'
                      className='absolute right-1 top-1/2 min-h-11 min-w-11 -translate-y-1/2'
                      aria-label={showSecret ? 'Ocultar chave secreta' : 'Mostrar chave secreta'}
                      aria-pressed={showSecret}
                      onClick={() => setShowSecret((visible) => !visible)}
                    >
                      {showSecret ? <EyeOff aria-hidden='true' /> : <Eye aria-hidden='true' />}
                    </Button>
                  </div>
                  <FieldDescription id='open-finance-client-secret-help'>Valor fictício no formato fake_…</FieldDescription>
                  {fieldErrors.clientSecret ? <FieldError id='open-finance-client-secret-error'>{fieldErrors.clientSecret}</FieldError> : null}
                </Field>
              </div>
            </FieldSet>

            <Button type='submit' className='min-h-11 w-full sm:w-auto' disabled={busy !== null}>
              {busy === 'save' ? <Spinner data-icon='inline-start' aria-label='Salvando chaves' /> : null}
              Salvar chaves sintéticas
            </Button>
          </form>

          {status.configured ? (
            <div className='space-y-4'>
              <div className='flex flex-wrap gap-3'>
                <Button
                  type='button'
                  className='min-h-11'
                  disabled={busy !== null}
                  onClick={() => void handleSync()}
                >
                  {busy === 'sync' ? <Spinner data-icon='inline-start' aria-label='Sincronizando dados fictícios' /> : null}
                  Sincronizar dados fictícios
                </Button>
                <Button
                  type='button'
                  variant='destructive'
                  className='min-h-11'
                  disabled={busy !== null}
                  onClick={() => void handleDisconnect()}
                >
                  {busy === 'disconnect' ? <Spinner data-icon='inline-start' aria-label='Desconectando demonstração' /> : null}
                  Desconectar demonstração
                </Button>
              </div>

              {status.snapshot ? (
                <>
                  <div className='grid gap-4 lg:grid-cols-3'>
                    <section aria-labelledby='open-finance-balances-title' className='space-y-3 rounded-xl border border-border p-4'>
                      <h3 id='open-finance-balances-title' className='font-medium'>Saldos fictícios</h3>
                      <ul className='space-y-3'>
                        {status.snapshot.accounts.map((account) => (
                          <li key={account.id} className='flex items-start justify-between gap-3'>
                            <span className='text-sm text-muted-foreground'>{account.name}</span>
                            <strong className='text-right text-sm font-semibold'>{formatAmount(account.balance)}</strong>
                          </li>
                        ))}
                      </ul>
                    </section>

                    <section aria-labelledby='open-finance-transactions-title' className='space-y-3 rounded-xl border border-border p-4'>
                      <h3 id='open-finance-transactions-title' className='font-medium'>Transações fictícias</h3>
                      <ul className='space-y-3'>
                        {status.snapshot.transactions.map((transaction) => (
                          <li key={transaction.id} className='flex items-start justify-between gap-3'>
                            <div className='min-w-0 space-y-1'>
                              <p className='text-sm'>{transaction.description}</p>
                              <p className='text-xs text-muted-foreground'>
                                {transaction.direction === 'credit' ? 'Entrada' : 'Saída'} · {dateLabel(transaction.date)}
                              </p>
                            </div>
                            <strong className='shrink-0 text-right text-sm font-semibold'>{formatAmount(transaction.amount)}</strong>
                          </li>
                        ))}
                      </ul>
                    </section>

                    <section aria-labelledby='open-finance-bills-title' className='space-y-3 rounded-xl border border-border p-4'>
                      <h3 id='open-finance-bills-title' className='font-medium'>Faturas fictícias</h3>
                      <ul className='space-y-3'>
                        {status.snapshot.bills.map((bill) => (
                          <li key={bill.id} className='space-y-1'>
                            <p className='font-medium'>{bill.cardName}</p>
                            <p className='text-xs text-muted-foreground'>
                              Período {dateLabel(bill.periodStart)}–{dateLabel(bill.periodEnd)}
                              {' · '}Vence {dateLabel(bill.dueDate)}
                            </p>
                            <p className='flex justify-between gap-3 text-sm'>
                              <span>{bill.status === 'paid' ? 'Paga' : 'Em aberto'}</span>
                              <strong>{formatAmount(bill.totalAmount)}</strong>
                            </p>
                          </li>
                        ))}
                      </ul>
                    </section>
                  </div>

                  <OpenFinanceReviewPanel
                    rows={reviewRows}
                    disabled={busy !== null}
                    onSelectRecord={(transactionId, recordId) => {
                      setReviewRows((current) => selectOpenFinanceReviewRecord(current, transactionId, recordId));
                    }}
                    onResolve={(transactionId, reviewStatus) => {
                      setReviewRows((current) => resolveOpenFinanceReviewRow(current, transactionId, reviewStatus));
                    }}
                  />
                </>
              ) : (
                <p className='text-sm text-muted-foreground'>Ainda não há dados fictícios sincronizados.</p>
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function OpenFinanceReviewPanel({
  rows,
  disabled,
  onSelectRecord,
  onResolve,
}: {
  rows: OpenFinanceReviewRow[];
  disabled: boolean;
  onSelectRecord: (transactionId: string, recordId: string | null) => void;
  onResolve: (transactionId: string, status: ReviewableStatus) => void;
}) {
  const counts = getOpenFinanceReviewCounts(rows);
  const reviewedCount = counts.draft + counts.ignored + counts.unmatched;

  return (
    <section aria-labelledby='open-finance-review-title' className='space-y-4 rounded-xl border border-border p-4 sm:p-5'>
      <div className='space-y-2'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <h3 id='open-finance-review-title' className='font-medium'>Revisar e conciliar movimentações</h3>
          <span className='rounded-full border border-border px-3 py-1 text-xs font-medium text-muted-foreground'>
            {counts.pending} pendentes
          </span>
        </div>
        <p className='max-w-3xl text-sm text-muted-foreground'>
          Confira cada movimento e escolha um lançamento fictício correspondente. A prévia usa apenas registros sintéticos.
        </p>
        <p className='rounded-lg border border-neon-amber/20 bg-neon-amber/5 p-3 text-sm text-muted-foreground'>
          Esta conciliação é um rascunho desta sessão: não é salva e não altera Despesas, Entradas ou faturas. Compras ligadas a uma fatura são tratadas como movimentações de cartão, não como débito bancário.
        </p>
        <p role='status' aria-live='polite' className='text-xs text-muted-foreground'>
          {reviewedCount} de {rows.length} revisadas nesta sessão
          {counts.draft > 0 ? ` · ${counts.draft} rascunho${counts.draft === 1 ? '' : 's'}` : ''}
          {counts.ignored > 0 ? ` · ${counts.ignored} ignorada${counts.ignored === 1 ? '' : 's'}` : ''}
          {counts.unmatched > 0 ? ` · ${counts.unmatched} sem correspondência` : ''}
        </p>
      </div>

      {rows.length === 0 ? (
        <div className='rounded-lg border border-dashed border-border px-4 py-6 text-sm text-muted-foreground'>
          Ainda não há movimentações fictícias. Sincronize a demonstração local para iniciar a revisão.
        </div>
      ) : (
        <ul className='space-y-3'>
          {rows.map((row, index) => {
            const selectedMatch = row.matches.find((match) => match.id === row.selectedRecordId);
            const suggestedMatch = row.matches.find((match) => match.id === row.suggestedRecordId);
            const selectId = `open-finance-review-record-${index}`;
            const statusLabel = row.status === 'draft'
              ? `Rascunho · ${selectedMatch?.name ?? 'registro fictício'}`
              : row.status === 'ignored'
                ? 'Ignorada nesta sessão'
                : row.status === 'unmatched'
                  ? 'Revisada sem correspondência'
                  : 'Pendente de revisão';

            return (
              <li key={row.transaction.id} className='space-y-3 rounded-xl border border-border bg-background/40 p-4'>
                <div className='grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(15rem,0.85fr)] sm:items-start'>
                  <div className='min-w-0 space-y-1'>
                    <p className='break-words text-sm font-medium'>{row.transaction.description}</p>
                    <p className='text-xs text-muted-foreground'>
                      {row.transaction.billId ? 'Compra de cartão · fatura fictícia' : row.transaction.direction === 'credit' ? 'Entrada' : 'Saída'}
                      {' · '}{dateLabel(row.transaction.date)}
                    </p>
                    <p className='text-sm font-semibold'>
                      {row.transaction.direction === 'credit' ? '+' : '−'}{formatAmount(row.transaction.amount)}
                    </p>
                  </div>

                  <div className='space-y-2'>
                    <label htmlFor={selectId} className='text-sm font-medium'>
                      Lançamento fictício correspondente
                    </label>
                    <select
                      id={selectId}
                      aria-label={`Lançamento correspondente para ${row.transaction.description}`}
                      value={row.selectedRecordId ?? ''}
                      disabled={disabled || row.status !== 'pending'}
                      onChange={(event) => onSelectRecord(row.transaction.id, event.target.value || null)}
                      className='min-h-11 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-70'
                    >
                      <option value=''>Nenhum lançamento selecionado</option>
                      {row.matches.map((match) => (
                        <option key={`${match.id}:${match.occurrenceMonth}`} value={match.id}>
                          {match.name} · {match.reason}
                        </option>
                      ))}
                    </select>
                    {selectedMatch ? (
                      <p className='text-xs text-muted-foreground'>Registro selecionado · {selectedMatch.reason.toLocaleLowerCase('pt-BR')}.</p>
                    ) : suggestedMatch ? (
                      <p className='text-xs text-muted-foreground'>Sugestão: {suggestedMatch.name} · {suggestedMatch.reason.toLocaleLowerCase('pt-BR')}. Selecione para preparar um rascunho.</p>
                    ) : (
                      <p className='text-xs text-muted-foreground'>Nenhuma correspondência sugerida; compare os dados antes de concluir.</p>
                    )}
                  </div>
                </div>

                <div className='flex flex-col gap-3 border-t border-border/70 pt-3 sm:flex-row sm:items-center sm:justify-between'>
                  <p className='text-xs text-muted-foreground' role={row.status === 'pending' ? undefined : 'status'}>
                    {statusLabel}
                  </p>
                  {row.status === 'pending' ? (
                    <div className='flex flex-col gap-2 sm:flex-row'>
                      <Button
                        type='button'
                        className='min-h-11 w-full sm:w-auto'
                        disabled={disabled || !row.selectedRecordId}
                        onClick={() => onResolve(row.transaction.id, 'draft')}
                      >
                        Salvar rascunho
                      </Button>
                      <Button
                        type='button'
                        variant='outline'
                        className='min-h-11 w-full sm:w-auto'
                        disabled={disabled}
                        onClick={() => onResolve(row.transaction.id, 'unmatched')}
                      >
                        Sem correspondência
                      </Button>
                      <Button
                        type='button'
                        variant='ghost'
                        className='min-h-11 w-full sm:w-auto'
                        disabled={disabled}
                        onClick={() => onResolve(row.transaction.id, 'ignored')}
                      >
                        Ignorar
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type='button'
                      variant='outline'
                      className='min-h-11 w-full sm:w-auto'
                      disabled={disabled}
                      onClick={() => onResolve(row.transaction.id, 'pending')}
                    >
                      Reabrir revisão
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
