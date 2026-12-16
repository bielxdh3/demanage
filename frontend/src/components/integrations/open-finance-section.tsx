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
  const summaryRef = useRef<HTMLDivElement>(null);
  const focusSummary = useRef(false);

  useEffect(() => {
    let active = true;
    void api
      .get<OpenFinanceState>('/open-finance')
      .then(({ data }) => {
        if (active) setStatus(data);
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
          {status.configured ? (
            <div className='space-y-1 rounded-xl border border-border bg-background/40 p-4'>
              <p role='status' className='text-sm font-medium'>Chaves sintéticas configuradas; os valores não são exibidos.</p>
              {status.syncedAt ? (
                <p className='text-sm text-muted-foreground'>Última sincronização local: {new Date(status.syncedAt).toLocaleString('pt-BR')}</p>
              ) : null}
            </div>
          ) : null}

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
                              {transaction.direction === 'credit' ? 'Entrada' : 'Saída'} · {transaction.date.split('-').reverse().join('/')}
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
                            Período {bill.periodStart.split('-').reverse().join('/')}–{bill.periodEnd.split('-').reverse().join('/')}
                            {' · '}Vence {bill.dueDate.split('-').reverse().join('/')}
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
