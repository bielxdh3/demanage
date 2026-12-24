export type ProviderConnection = {
  available: true;
  paused: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  itemStatus: string | null;
  hasResourcesPendingAuthorization?: boolean | null;
  consentExpiresAt: string | null;
  consentCheckedAt: string | null;
  consentExpired: boolean;
  billsUnavailable: boolean;
  pendingCount: number;
};

export type SyncResult =
  | { status: 'unavailable' | 'paused' | 'fresh' | 'in_progress' }
  | { status: 'synced'; pendingCount: number }
  | { status: 'failed'; reason: string };

const ERRORS: Record<string, string> = {
  rate_limited: 'A última consulta passou do limite de consultas da Pluggy.',
  unauthorized: 'A Pluggy recusou o acesso na última consulta.',
  item_not_found:
    'A conexão configurada não foi encontrada na Pluggy. Após reconectar o banco, o identificador pode mudar.',
  unavailable:
    'A última consulta ao banco falhou. Os dados anteriores foram mantidos.',
};

export function getConnectionNotices(connection: ProviderConnection) {
  const notices: string[] = [];
  if (connection.consentExpired) {
    notices.push('A autorização do banco venceu. Renove no Meu Pluggy.');
  }
  if (
    connection.itemStatus === 'LOGIN_ERROR' ||
    connection.itemStatus === 'WAITING_USER_INPUT' ||
    connection.itemStatus === 'OUTDATED'
  ) {
    notices.push('O banco pede uma ação sua. Abra o Meu Pluggy e reconecte.');
  }
  if (connection.hasResourcesPendingAuthorization) {
    notices.push(
      'Há contas ou recursos aguardando sua autorização no app do banco.',
    );
  }
  if (connection.lastError) {
    notices.push(ERRORS[connection.lastError] ?? ERRORS.unavailable!);
  }
  if (connection.billsUnavailable) {
    notices.push(
      'Este conector não informa faturas. Confira o pagamento da fatura manualmente.',
    );
  }
  return notices;
}

export function needsSyncRetry(result: SyncResult) {
  return (
    result.status === 'in_progress' ||
    (result.status === 'failed' &&
      (result.reason === 'unavailable' || result.reason === 'rate_limited'))
  );
}
