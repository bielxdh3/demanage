import { formatCurrency } from '@/lib/format';

const ROW_VIEWS: Record<string, { label: string; action: string | null }> = {
  new: { label: 'Nova movimentação', action: 'Importar' },
  review_match: {
    label: 'Parece um lançamento que você já fez',
    action: 'Vincular ao lançamento existente',
  },
  duplicate: { label: 'Já importada', action: null },
  pending: { label: 'Pendente no banco', action: null },
  needs_card: { label: 'Escolha o cartão desta conta acima', action: null },
  review_possible_bill: {
    label: 'Pode ser pagamento de fatura: importe só se for outra despesa',
    action: 'Importar como outra despesa',
  },
  review_possible_duplicate: {
    label:
      'Possível duplicata: já há um lançamento importado com o mesmo valor, na mesma data ou na véspera',
    action: 'Importar mesmo assim (é outra movimentação)',
  },
  review_invoice_payment: {
    label: 'Pagamento de fatura: não vira nova despesa',
    action: null,
  },
  review_changed: {
    label: 'Alterada no banco depois da importação: confira o lançamento',
    action: null,
  },
  review_recurring: {
    label: 'Valor igual a uma recorrência ou divisão já registrada',
    action: null,
  },
  review_pending_receipt: {
    label:
      'Entrada avulsa aguardando recebimento: confirme em Entradas e atualize a revisão antes de vincular',
    action: null,
  },
  ambiguous: {
    label: 'Mais de um lançamento parecido: confira manualmente',
    action: null,
  },
};

export function describeProviderCandidate({
  kind,
  name,
  date,
  imported,
}: {
  kind: 'expense' | 'entry';
  name?: string;
  date?: string;
  imported?: boolean;
}) {
  const origin = imported ? 'Já importada do banco' : 'Lançamento manual';
  const record = kind === 'expense' ? 'despesa' : 'entrada';
  return `${origin}: ${record} “${name ?? 'sem nome'}”, de ${date?.split('-').reverse().join('/') ?? 'data não informada'}`;
}

export function getProviderRowView(reconciliation: string) {
  return ROW_VIEWS[reconciliation] ?? { label: 'Revisão manual', action: null };
}

export function getNextProviderActionKey(
  rows: Array<{
    providerImportKey: string;
    reconciliation: string;
    candidates?: Array<{ name?: string }>;
  }>,
  completedKey: string,
) {
  const completedIndex = rows.findIndex(
    ({ providerImportKey }) => providerImportKey === completedKey,
  );
  return (
    rows.slice(completedIndex + 1).find(({ reconciliation, candidates }) => {
      const actionable = Boolean(getProviderRowView(reconciliation).action);
      return (
        actionable &&
        (reconciliation !== 'review_match' || Boolean(candidates?.[0]?.name))
      );
    })?.providerImportKey ?? null
  );
}

export function formatProviderCurrency(
  value: number,
  currencyCode?: string | null,
) {
  const currency = currencyCode?.trim();
  if (!currency) return 'Moeda não informada';
  try {
    return formatCurrency(value, currency);
  } catch {
    return 'Moeda indisponível';
  }
}

export function summarizeProviderRows(rows: Array<{ reconciliation: string }>) {
  const summary = { actionable: 0, imported: 0, held: 0 };
  for (const { reconciliation } of rows) {
    if (getProviderRowView(reconciliation).action) summary.actionable += 1;
    else if (reconciliation === 'duplicate') summary.imported += 1;
    else summary.held += 1;
  }
  return summary;
}
