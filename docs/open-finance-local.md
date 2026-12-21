# Demonstração Open Finance local

Esta tela demonstra um fluxo BYOK de Open Finance usando somente dados sintéticos gerados pelo próprio backend. Ela não chama a Pluggy nem outro provedor, não usa contas ou credenciais reais e não importa dados para Despesas, Entradas, Cartões ou Patrimônio.

## Habilitar em desenvolvimento

1. Configure `backend/.env` com `OPEN_FINANCE_LOCAL_DEMO_ENABLED=true`.
2. Gere uma chave local de 32 bytes, por exemplo com `openssl rand -hex 32`, e defina o resultado em `OPEN_FINANCE_ENCRYPTION_KEY`. O valor deve ter 64 caracteres hexadecimais. Mantenha-o fora do Git e dos logs.
3. Inicie a API e o frontend seguindo as instruções do repositório e abra **Integrações**.
4. Use dois valores fictícios no formato `fake_` seguido de pelo menos oito caracteres alfanuméricos, `_` ou `-`. Por exemplo, `fake_client_12345678` e `fake_secret_87654321`.
5. Salve as chaves sintéticas e selecione **Sincronizar dados fictícios** para ver o snapshot local. Use **Desconectar demonstração** para apagar a configuração e o snapshot daquele usuário.

O backend cifra as chaves com AES-256-GCM e as associa ao usuário autenticado. A API nunca devolve os valores salvos. A sincronização calcula um snapshot determinístico e sintético; ela não grava no ledger financeiro.

Depois da sincronização, **Revisar e conciliar movimentações** permite comparar os movimentos com registros fictícios tipados. As decisões ficam em rascunho somente na tela atual, desaparecem ao sair ou sincronizar de novo e não registram pagamentos, recebimentos ou compras no ledger. Compras ligadas a uma fatura são tratadas como movimentações de cartão.

## Rotas locais

- `GET /open-finance` retorna o estado da demonstração daquele usuário.
- `PUT /open-finance/credentials` salva somente as duas chaves `fake_`.
- `POST /open-finance/sync` gera os saldos, as transações e a fatura sintéticos.
- `DELETE /open-finance/credentials` remove a configuração e o snapshot do usuário, inclusive quando a demonstração está desativada.

As rotas exigem autenticação. `OPEN_FINANCE_LOCAL_DEMO_ENABLED` é desligada por padrão e não habilita o fluxo quando `NODE_ENV=production`. A aceitação de qualquer provedor real continua pendente da confirmação humana registrada em `plans.md`.
