# Publicação da release da #207: backup, ensaio, aplicação e retorno

Nada aqui foi executado. A trava está **fechada** (`EVIDENCE = None` em
`ops/cd/issue207_release_gate.py`) e cada passo que toca o servidor precisa de
autorização explícita do dono.

## O que a trava já fixa

- Versão no ar: `13f860b851d1e2a8ae8789bfe2aeb99909d73be4`.
- Arquivos protegidos revisados: 13 migrations novas, `backend/prisma/schema.prisma`
  e `docker-compose.prod.yml`, byte a byte, a partir do commit
  `REVIEWED_SOURCE_COMMIT`. `entrypoint.sh` e `prisma.config.ts` não mudaram.
- A reescrita de histórico de 23/11/2026 tirou `13f860b` da `master`. O commit
  `65a9294`, que está na `master`, tem a mesma árvore e o substitui só na
  checagem de ancestralidade desta release. **Não apague** o branch
  `backup/master-before-codex-coauthor-20261123` antes de publicar: é por ele que
  o workflow encontra o commit no ar.

Falta registrar, num PR próprio e revisado: SHA do merge na `master`, os dois
digests, os SHA-256 do backup e do ensaio e o horário do fim do ensaio. A
evidência vale 48 horas.

## O que as migrations fazem com os dados

| Migration | Efeito em dados existentes |
| --- | --- |
| `20261216230000_statement_import_idempotency` | Cria `statementImportKey` em `Expense` e `Entry`, **preenche** a partir do marcador `arquivo-import:` das notas (só na linha mais antiga de cada marcador) e cria índice único |
| `20261221130000_open_finance_provider_foundation` | Acrescenta o valor `openFinance` a `LedgerOrigin`, colunas e índices únicos novos em `Expense` e `Entry` (nulos) |
| `20261223221500_virki_passwordless_accounts` | `User.passwordHash` passa a aceitar nulo |
| Demais | Tabelas, colunas e índices do Open Finance, Virki e chaves de importação em pagamentos e recebimentos |

`Expense` e `Entry` ficam bloqueadas durante o `UPDATE` e a criação dos índices.

## 1. Backup

No servidor, com o app no ar (o `pg_dump` é consistente e só lê):

```bash
umask 077
dir=/opt/demanage/backups/issue207-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$dir"
docker exec <container-db> pg_dump -U demanage -d demanage -Fc --no-owner --no-privileges > "$dir/demanage.dump"
sha256sum "$dir/demanage.dump"
```

Copie o dump para outro dispositivo. Dumps e provas nunca entram no Git.

## 2. Ensaio em PostgreSQL descartável

Use o digest do backend da release e o mesmo PostgreSQL 18 de
`ops/cd/local_migration_rehearsal.py`, numa rede `--internal` sem portas
publicadas.

```bash
docker network create --internal issue207-rehearsal
docker run -d --name issue207-db --network issue207-rehearsal \
  -e POSTGRES_USER=demanage -e POSTGRES_DB=demanage -e POSTGRES_PASSWORD=<descartavel> \
  <imagem-postgres-18>
docker exec -i issue207-db pg_restore -U demanage -d demanage --no-owner --no-privileges < "$dir/demanage.dump"
```

Rode a consulta abaixo **antes** e **depois** de migrar e compare:

```sql
SELECT 'User' t, count(*), NULL::numeric total FROM "User"
UNION ALL SELECT 'Expense', count(*), sum("amount") FROM "Expense"
UNION ALL SELECT 'Entry', count(*), sum("amount") FROM "Entry"
UNION ALL SELECT 'ExpensePayment', count(*), sum("amount") FROM "ExpensePayment"
UNION ALL SELECT 'EntryReceipt', count(*), sum("amount") FROM "EntryReceipt";
```

Migre com a imagem nova:

```bash
docker run --rm --network issue207-rehearsal \
  -e DATABASE_URL='postgresql://demanage:<descartavel>@issue207-db:5432/demanage?schema=public' \
  --entrypoint ./node_modules/.bin/prisma <backend-novo> migrate deploy
```

Aprova somente se: as contagens e somas forem idênticas; o `migrate deploy`
terminar bem abaixo dos 150 segundos de espera do agente; e, nas duas imagens
(a nova e a que está no ar) apontadas para a **cópia migrada**, login, leitura de
`/auth/me`, despesas, entradas, cartões e cofrinhos e uma escrita funcionarem com
uma conta de teste. Guarde num arquivo a data (UTC), os digests, as contagens e o
resultado, e calcule o `sha256sum` dele. Depois:

```bash
docker rm -f -v issue207-db && docker network rm issue207-rehearsal
```

## 3. Aplicação

1. Abrir o PR que preenche `EVIDENCE` e esperar CI e CodeQL verdes na `master`,
   tanto no SHA da release quanto no do PR da trava.
2. Conferir que o `.env` e os arquivos Compose **instalados no servidor** repassam
   as variáveis novas que forem usadas (`VIRKI_*` nesta instância; `GOOGLE_*` em
   quem não usa Virki). O agente troca só as imagens: o `docker-compose.prod.yml`
   do repositório não é instalado sozinho.
3. Com autorização, rodar **Approve production release** em `master` com
   `commit_sha` do merge e os dois campos `reviewed_issue207_*`, e aprovar o
   ambiente `production`.
4. O agente faz um novo dump, troca as imagens e o `entrypoint` roda
   `prisma migrate deploy` antes de a API subir.
5. Conferir `DEPLOYED_AND_VERIFIED`, saúde por HTTPS, login, despesas, entradas,
   `_prisma_migrations` (13 novas, nenhuma incompleta) e a consulta de contagens.

## 4. Retorno

Como as migrations alteram o histórico do Prisma, o agente **não** faz rollback
automático: ele para em `rollback-failed` e espera o operador.

- **Voltar só as imagens** (preferido): o schema novo fica. Só é seguro se o
  ensaio aprovou a imagem antiga na cópia migrada **e** ainda não houver dados que
  ela não entende. Conferir antes:

  ```sql
  SELECT count(*) FROM "User" WHERE "passwordHash" IS NULL;
  SELECT count(*) FROM "Expense" WHERE "systemOrigin" = 'openFinance';
  SELECT count(*) FROM "Entry" WHERE "systemOrigin" = 'openFinance';
  ```

  Todos precisam dar zero.
- **Restaurar o dump**: último recurso. Apaga tudo o que foi registrado depois do
  backup. Parar o backend, preservar um dump do estado atual, restaurar o dump
  anterior num banco vazio, subir a imagem antiga e conferir as contagens. Exige
  autorização separada.

Nunca rode `docker compose down -v`, apague o volume, publique `production.json`
à mão ou afrouxe a trava para destravar.
