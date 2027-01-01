# Publicação 347bd5c → 59efe55: backup, ensaio, migração e retorno

Nada aqui foi executado. A trava está **fechada** (`EVIDENCE = None` em
`ops/cd/issue218_release_gate.py`): sem as três provas privadas revisadas e os
dois digests OCI, a promoção deste par continua bloqueada. Cada passo que toca o
servidor precisa de autorização explícita do dono.

## O que a trava fixa

- Versão no ar: `347bd5c88645626fdb28cf376a4cfce387f3c9e7`.
- Versão candidata: `59efe556dc9bd7d20e8341e376305fadcba24b86`.
- Diferença sensível exata, byte a byte:
  - `backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql` (A, blob `94fa038961c0b4d8bb2c5b9db354b2413eb2a7b1`, SHA-256 do SQL `55fdc563d913db897c07104eadeef4453b42d2ef16555e8e358a9aa84a5cc9df`)
  - `backend/prisma/schema.prisma` (M, blob `0c2acfc9793cc1b9f4c256b367f90d59d7508949`)
  - `docker-compose.prod.yml` (M, blob `2d9bb67dbd608d7f81ffb33a8cf5bf1535438fa0`)
- `backend/entrypoint.sh` e `backend/prisma.config.ts` **não** mudaram.
- A base viva tem 52 migrations concluídas; o alvo tem 53 e a nova migration
  precisa aparecer exatamente uma vez em `_prisma_migrations`.

### O que mudou além da migration

- **Schema/migration:** somente aditiva. Cria o enum
  `AuthEmailTokenPurpose`, a coluna `User.emailVerificationPending` com default
  `false`, a tabela `AuthEmailToken`, seus índices e a FK `userId → User` com
  `ON DELETE CASCADE ON UPDATE CASCADE`. Não reescreve dados existentes.
- **Compose do repositório:** acrescenta apenas variáveis **opcionais** de SMTP
  (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_USER`,
  `SMTP_PASS`, `SMTP_FROM`) com defaults seguros e vazios. **Não há variável
  nova obrigatória.** Sem `SMTP_HOST` e `SMTP_FROM`, a confirmação de cadastro
  e a redefinição de senha por e-mail ficam desligadas; entrar com e-mail e
  senha continua funcionando e o código de recuperação offline continua
  disponível.
- **Atenção:** se o `.env`/Compose já instalado no servidor definir SMTP
  parcialmente (por exemplo só `SMTP_HOST`), o backend agora recusa subir com
  `SMTP_HOST and SMTP_FROM must be configured together` ou
  `SMTP_USER and SMTP_PASS must be configured together`. Conferir antes.
- **Dependências/runtime:** `nodemailer` foi adicionado ao backend e o override
  `js-yaml` subiu de `4.3.2` para `4.3.3`; o restante do par é UI/fluxos de
  e-mail/senha e dependências do frontend. O agente de deploy continua trocando
  **somente** as imagens: o Compose do repositório não é instalado sozinho.

## 0. Pré-condições e variáveis

Conferir que o estado do agente e os containers apontam para `347bd5c` e estão
saudáveis, sem diário de deploy pendente. Os arquivos abaixo usam placeholders
da instalação real; não colocar dumps, provas ou senhas no Git.

```bash
set -euo pipefail
umask 077
PREVIOUS=347bd5c88645626fdb28cf376a4cfce387f3c9e7
TARGET=59efe556dc9bd7d20e8341e376305fadcba24b86
MIGRATION=20261230143500_email_auth_flows
POSTGRES_IMAGE='postgres:18.6-alpine3.24@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873'
DB_CONTAINER='<container-db>'
BACKEND_CONTAINER='<container-backend>'
WORKDIR="<diretorio-privado-de-backups>/issue218-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$WORKDIR"

BACKEND_TAG="ghcr.io/bielxdh3/demanage-backend:sha-$TARGET"
FRONTEND_TAG="ghcr.io/bielxdh3/demanage-frontend:sha-$TARGET"
BACKEND_IMAGE="ghcr.io/bielxdh3/demanage-backend@$(docker buildx imagetools inspect "$BACKEND_TAG" --format '{{json .Manifest}}' | jq -er '.digest')"
FRONTEND_IMAGE="ghcr.io/bielxdh3/demanage-frontend@$(docker buildx imagetools inspect "$FRONTEND_TAG" --format '{{json .Manifest}}' | jq -er '.digest')"
docker pull "$BACKEND_IMAGE" && docker pull "$FRONTEND_IMAGE"
docker image inspect "$BACKEND_IMAGE" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }} {{ .Os }}/{{ .Architecture }}'
docker image inspect "$FRONTEND_IMAGE" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }} {{ .Os }}/{{ .Architecture }}'
```

As duas linhas de inspeção devem mostrar `$TARGET linux/amd64`. Guardar os dois
digests (`sha256:...`) para o PR que abrirá `EVIDENCE`.

## 1. Backup e foto do estado antes

A única fonte de escrita é o backend em produção. Para o dump e o inventário
saírem exatamente do mesmo estado, congele o backend durante a captura; sem
isso, uma gravação legítima entre `before.json` e o `pg_dump` condenaria um
backup íntegro no ensaio. O congelamento dura poucos segundos e o `trap` garante
que o backend volte a rodar mesmo se algum comando falhar.

Primeiro crie o inventário SQL (não toca no banco):

```bash
cat > "$WORKDIR/summary.sql" <<'SQL'
SELECT json_build_object(
  'users', (SELECT count(*) FROM "User"),
  'expenses', (SELECT count(*) FROM "Expense"),
  'expense_total', (SELECT coalesce(sum("amount"), 0) FROM "Expense"),
  'entries', (SELECT count(*) FROM "Entry"),
  'entry_total', (SELECT coalesce(sum("amount"), 0) FROM "Entry"),
  'expense_payments', (SELECT count(*) FROM "ExpensePayment"),
  'expense_payment_total', (SELECT coalesce(sum("amount"), 0) FROM "ExpensePayment"),
  'entry_receipts', (SELECT count(*) FROM "EntryReceipt"),
  'entry_receipt_total', (SELECT coalesce(sum("amount"), 0) FROM "EntryReceipt"),
  'migrations', (SELECT count(*) FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL),
  'incomplete', (SELECT count(*) FROM "_prisma_migrations"
                 WHERE "finished_at" IS NULL OR "rolled_back_at" IS NOT NULL),
  'target', (SELECT count(*) FROM "_prisma_migrations"
             WHERE "migration_name" = '20261230143500_email_auth_flows'
               AND "finished_at" IS NOT NULL)
)::text;
SQL
```

Agora a captura com escrita congelada:

```bash
docker pause "$BACKEND_CONTAINER" > /dev/null
resume_backend() { docker unpause "$BACKEND_CONTAINER" > /dev/null 2>&1 || true; }
trap resume_backend EXIT

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/before.json"
cat "$WORKDIR/before.json"

docker exec "$DB_CONTAINER" pg_dump -U demanage -d demanage \
  --format=custom --no-owner --no-privileges > "$WORKDIR/demanage.dump"
docker exec -i "$DB_CONTAINER" pg_restore --list < "$WORKDIR/demanage.dump" > /dev/null
sha256sum "$WORKDIR/demanage.dump" | tee "$WORKDIR/backup.sha256"

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/before-after-dump.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/before-after-dump.json"

docker unpause "$BACKEND_CONTAINER" > /dev/null
trap - EXIT
```

Se o `diff` falhar, existiu outro escritor durante o congelamento: descarte este
dump e repita com todos os escritores parados. Exigir no `before.json`:
`migrations=52`, `incomplete=0` e `target=0`; qualquer outro valor = **PARAR**.
O `before-after-dump.json` igual ao `before.json` comprova que o dump e o
inventário são do mesmo estado. Copiar o dump para outro dispositivo é
recomendado.

## 2. Ensaio em PostgreSQL 18 isolado

Rede interna sem portas publicadas, clone descartável, sem tocar no banco real.

```bash
NET="issue218-rehearsal-$(date -u +%s)"
PG="issue218-db-$(date -u +%s)"
PG_PASS="$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
docker network create --internal "$NET" > /dev/null
docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_USER=demanage -e POSTGRES_PASSWORD="$PG_PASS" -e POSTGRES_DB=demanage \
  "$POSTGRES_IMAGE" > /dev/null
for i in $(seq 1 60); do
  docker exec "$PG" pg_isready -U demanage -d demanage > /dev/null 2>&1 && break
  sleep 1
done
docker exec "$PG" pg_isready -U demanage -d demanage
docker cp "$WORKDIR/demanage.dump" "$PG:/tmp/demanage.dump"
docker exec "$PG" pg_restore -U demanage -d demanage \
  --no-owner --no-privileges --exit-on-error /tmp/demanage.dump

docker exec -i "$PG" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/rehearsal-before.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/rehearsal-before.json"

docker run --rm --network "$NET" --security-opt no-new-privileges:true \
  -e DATABASE_URL="postgresql://demanage:${PG_PASS}@${PG}:5432/demanage?schema=public" \
  --entrypoint ./node_modules/.bin/prisma "$BACKEND_IMAGE" migrate deploy

docker exec -i "$PG" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/rehearsal-after.json"
cat "$WORKDIR/rehearsal-after.json"
```

Exigir no clone migrado: `migrations=53`, `incomplete=0`, `target=1` e todas as
contagens/somas de dados idênticas ao `before.json`:

```bash
jq -e --slurpfile before "$WORKDIR/before.json" \
  '(del(.migrations, .incomplete, .target)) ==
   ($before[0] | del(.migrations, .incomplete, .target))' \
  "$WORKDIR/rehearsal-after.json"

cat > "$WORKDIR/schema-check.sql" <<'SQL'
SELECT to_regclass('"AuthEmailToken"') IS NOT NULL AS token_table,
       EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AuthEmailTokenPurpose') AS purpose_enum,
       EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'User' AND column_name = 'emailVerificationPending'
                 AND data_type = 'boolean' AND is_nullable = 'NO'
                 AND column_default IS NOT NULL) AS pending_column,
       EXISTS (SELECT 1 FROM pg_constraint
               WHERE conname = 'AuthEmailToken_userId_fkey'
                 AND confdeltype = 'c' AND confupdtype = 'c') AS user_fk_cascade;
SQL
docker exec -i "$PG" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/schema-check.sql"
```

A última linha deve ser `t|t|t|t`.

### Compatibilidade da imagem anterior com a cópia migrada (DEM-01)

Com a cópia **já migrada**, subir a imagem atualmente em produção e a imagem
candidata e rodar o mesmo probe: cadastro descartável, login, leituras e uma
escrita de cofrinho. Guardar o resultado no recibo do ensaio.

```bash
OLD_IMAGE="$(docker inspect --format '{{.Image}}' "$BACKEND_CONTAINER")"
JWT_SECRET="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
PROBE_EMAIL="compat-$(date -u +%s)@example.invalid"
PROBE_PASSWORD='Compatibility2026!Strong'

read -r -d '' PROBE <<'JS' || true
const assert = require('node:assert/strict');
const root = 'http://127.0.0.1:8888';
let cookie = '';
async function request(path, method = 'GET', body) {
  const headers = { origin: 'https://demanage.biel.dev.br' };
  if (body) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const response = await fetch(root + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error('status ' + response.status + ' em ' + path);
  if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return response;
}
(async () => {
  if (process.env.COMPAT_MODE === 'previous') {
    assert.equal((await request('/auth/register', 'POST', {
      name: 'Isolated Compatibility Test', email: process.env.COMPAT_TEST_EMAIL,
      password: process.env.COMPAT_TEST_PASSWORD
    })).status, 201);
  } else {
    assert.equal((await request('/auth/login', 'POST', {
      email: process.env.COMPAT_TEST_EMAIL, password: process.env.COMPAT_TEST_PASSWORD
    })).status, 200);
  }
  for (const path of ['/auth/me', '/expenses', '/entries', '/piggy-banks', '/cards']) {
    assert.equal((await request(path)).status, 200);
  }
  if (process.env.COMPAT_MODE === 'previous') {
    assert.equal((await request('/piggy-banks', 'POST', {
      name: 'Isolated Finance Test', goalAmount: 100
    })).status, 201);
  }
  console.log('ISOLATED_COMPATIBILITY_PASS');
})().catch(e => { console.error(e.message); process.exit(1); });
JS

probe() {
  mode="$1"; image="$2"; name="issue218-probe-$mode"
  docker run -d --rm --name "$name" --network "$NET" --read-only \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,noexec,nosuid,size=16m \
    -e DATABASE_URL="postgresql://demanage:${PG_PASS}@${PG}:5432/demanage?schema=public" \
    -e JWT_SECRET="$JWT_SECRET" -e JWT_EXPIRES_IN=7d -e NODE_ENV=production \
    -e API_PORT=8888 -e APP_URL=https://demanage.biel.dev.br \
    -e COMPAT_MODE="$mode" -e COMPAT_TEST_EMAIL="$PROBE_EMAIL" \
    -e COMPAT_TEST_PASSWORD="$PROBE_PASSWORD" "$image" > /dev/null
  for i in $(seq 1 70); do
    if docker exec "$name" node -e \
      "fetch('http://127.0.0.1:8888/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
      break
    fi
    sleep 1
  done
  docker exec "$name" node -e "$PROBE"
  docker rm -f "$name" > /dev/null
}
probe previous "$OLD_IMAGE"
probe candidate "$BACKEND_IMAGE"
```

Só continue se os dois modos imprimirem `ISOLATED_COMPATIBILITY_PASS`.

### Recibo do ensaio

```bash
BACKUP_SHA="$(cut -d' ' -f1 "$WORKDIR/backup.sha256")"
jq -n \
  --arg previous "$PREVIOUS" --arg target "$TARGET" \
  --arg backend "$BACKEND_IMAGE" --arg backup "$BACKUP_SHA" \
  --arg migration "$MIGRATION" \
  --argjson before "$(cat "$WORKDIR/rehearsal-before.json")" \
  --argjson after "$(cat "$WORKDIR/rehearsal-after.json")" \
  --arg completed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{version:1, previous_commit:$previous, source_commit:$target,
    backend_ref:$backend, backup_sha256:$backup, migration:$migration,
    before:$before, after:$after, old_and_new_http_probes:"passed",
    completed_at:$completed}' > "$WORKDIR/rehearsal-proof.json"
sha256sum "$WORKDIR/rehearsal-proof.json" | tee "$WORKDIR/rehearsal-proof.sha256"

docker rm -f "$PG" > /dev/null
docker network rm "$NET" > /dev/null
```

O `sha256sum` do `rehearsal-proof.json` é o `rehearsal_sha256` da trava.

## 3. Migração no banco real

Antes de aplicar, reconfirmar: aplicação viva saudável em `347bd5c`, sem diário
de deploy. A migração é aditiva e feita com a CLI Prisma da imagem imutável
candidata, somente trocando o histórico do Prisma.

Como o backend antigo continua atendendo, uma gravação legítima entre
`live-before.json` e `live-after.json` quebraria a igualdade exigida abaixo.
Para congelar as escritas, pare o backend de forma limpa durante a janela curta
da migração (poucos segundos de indisponibilidade); parar em vez de pausar
fecha as transações abertas que poderiam segurar locks contra o DDL. O `trap`
religa o container antigo se algum comando falhar. Só o backend escreve no
banco; não execute outro escritor durante essa janela.

```bash
docker stop -t 30 "$BACKEND_CONTAINER" > /dev/null
restart_backend() { docker start "$BACKEND_CONTAINER" > /dev/null 2>&1 || true; }
trap restart_backend EXIT

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-before.json"
cat "$WORKDIR/live-before.json"
jq -e '.migrations == 52 and .incomplete == 0 and .target == 0' \
  "$WORKDIR/live-before.json" > /dev/null

DB_PASSWORD="$(docker exec "$DB_CONTAINER" sh -ec 'printf "%s" "$POSTGRES_PASSWORD"')"
: "${DB_PASSWORD:?Missing production DB credential}"
POSTGRES_PASSWORD="$DB_PASSWORD" docker run --rm --network "container:$DB_CONTAINER" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  -e POSTGRES_PASSWORD --entrypoint /bin/sh "$BACKEND_IMAGE" -ec '
    export DATABASE_URL=$(node -e "process.stdout.write(\"postgresql://demanage:\" + encodeURIComponent(process.env.POSTGRES_PASSWORD) + \"@127.0.0.1:5432/demanage?schema=public\")");
    exec ./node_modules/.bin/prisma migrate deploy
  ' 2>&1 | tee "$WORKDIR/live-migrate.log"
unset DB_PASSWORD

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-after.json"
cat "$WORKDIR/live-after.json"

docker start "$BACKEND_CONTAINER" > /dev/null
trap - EXIT
for i in $(seq 1 30); do
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$BACKEND_CONTAINER")"
  [[ "$health" == healthy ]] && break
  sleep 2
done
[[ "$health" == healthy ]]

jq -e '.migrations == 53 and .incomplete == 0 and .target == 1' \
  "$WORKDIR/live-after.json" > /dev/null
jq -e --slurpfile before "$WORKDIR/live-before.json" \
  '(del(.migrations, .incomplete, .target)) ==
   ($before[0] | del(.migrations, .incomplete, .target))' \
  "$WORKDIR/live-after.json" > /dev/null
```

Só o `POSTGRES_PASSWORD` é repassado ao container da CLI, lido do próprio
container do banco; o restante do ambiente de produção (JWT, SMTP, OAuth etc.)
nunca entra nesse processo. Exigir: `live-before` com `migrations=52`,
`incomplete=0`, `target=0`; `live-after` com `migrations=53`, `incomplete=0`,
`target=1`; contagens/somas de `User`, `Expense`, `Entry`, `ExpensePayment` e
`EntryReceipt` iguais entre `live-before.json` e `live-after.json`; e o backend
antigo de volta `healthy`. Se algo divergir, **PARAR** e preservar dump, provas,
`live-migrate.log` e logs.

```bash
REHEARSAL_SHA="$(cut -d' ' -f1 "$WORKDIR/rehearsal-proof.sha256")"
jq -n \
  --arg previous "$PREVIOUS" --arg target "$TARGET" \
  --arg backend "$BACKEND_IMAGE" --arg backup "$BACKUP_SHA" \
  --arg rehearsal "$REHEARSAL_SHA" --arg migration "$MIGRATION" \
  --argjson before "$(cat "$WORKDIR/live-before.json")" \
  --argjson after "$(cat "$WORKDIR/live-after.json")" \
  --arg completed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{version:1, previous_commit:$previous, source_commit:$target,
    backend_ref:$backend, backup_sha256:$backup, rehearsal_sha256:$rehearsal,
    migration:$migration, before:$before, after:$after,
    completed_at:$completed}' > "$WORKDIR/live-migration-proof.json"
sha256sum "$WORKDIR/live-migration-proof.json" | tee "$WORKDIR/live-migration-proof.sha256"
```

O `sha256sum` do `live-migration-proof.json` é o `live_migration_sha256`.

## 4. Evidência e promoção

1. Abrir um PR próprio preenchendo `EVIDENCE` em
   `ops/cd/issue218_release_gate.py` com `target_commit=59efe55...`, os três
   SHA-256 acima, os dois digests OCI resolvidos no passo 0 e `authorized_at`
   em UTC (janela de 48 horas). Atualizar o teste que hoje afirma
   `EVIDENCE is None` para pinar os valores reais, como no Issue207.
2. Esperar CI e CodeQL verdes na `master` **no SHA alvo e no SHA do merge do PR
   da evidência**.
3. Rodar **Approve production release** em `master` com
   `commit_sha=59efe556dc9bd7d20e8341e376305fadcba24b86` e os três campos
   `reviewed_issue218_backup_sha256`, `reviewed_issue218_rehearsal_sha256`,
   `reviewed_issue218_live_migration_sha256`, e aprovar o ambiente
   `production`. O gate só libera o par exato; qualquer outro par, prova
   alterada, imagem divergente ou fora da janela é bloqueado.
4. O agente Debian fará novo backup, trocará **somente** backend/frontend e o
   entrypoint executará `prisma migrate deploy` (no-op, pois a migration já está
   aplicada). Conferir `DEPLOYED_AND_VERIFIED` no diário do serviço.

## 5. Conferência depois do deploy

```bash
docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql"
docker inspect --format '{{.Config.Image}}' "$BACKEND_CONTAINER"
```

- `migrations=53`, `incomplete=0`, `target=1`, contagens/somas compatíveis com
  o esperado (não podem ter diminuído; crescimento normal de uso é aceitável).
- Saúde HTTPS pública `200`, `production.json` apontando para `59efe55...` e
  backend rodando o digest registrado.
- Sem SMTP configurado: o backend subiu, a confirmação de cadastro e a
  redefinição de senha por e-mail ficaram indisponíveis, entrar com e-mail e
  senha de uma conta existente funciona e o código de recuperação offline
  funciona. Com SMTP configurado no servidor:
  `SMTP_HOST`+`SMTP_FROM` presentes e `SMTP_USER`/`SMTP_PASS` em par; testar um
  cadastro/recuperação descartável.

## 6. Voltar atrás

- **Antes da promoção:** as imagens nunca mudaram. A migration é aditiva e a
  imagem antiga continua no ar; não há down migration. Se for preciso descartar
  o ensaio, basta remover o clone e preservar o dump.
- **Imagens após a promoção (preferido):** o schema novo pode ficar. O agente
  só faz rollback automático se o histórico do Prisma não tiver mudado durante
  a tentativa; como a migration já foi aplicada antes, o snapshot já contém 53
  entradas e a imagem antiga foi ensaiada contra a cópia migrada (DEM-01). Se o
  agente parar em `rollback-failed`, pausar o timer, preservar diário/backups e
  repetir a restauração controlada das imagens anteriores; não editar
  `production.json` à mão.
- **Restaurar o dump (último recurso, exige autorização separada):** apaga o
  que foi escrito depois do backup. Parar o timer e o backend, guardar um dump
  do estado atual e restaurar o dump anterior num banco recriado vazio:

```bash
sudo systemctl disable --now demanage-cd.timer
docker stop "$BACKEND_CONTAINER"
docker exec "$DB_CONTAINER" pg_dump -U demanage -d demanage \
  --format=custom --no-owner --no-privileges > "$WORKDIR/before-restore.dump"
docker exec "$DB_CONTAINER" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE demanage' -c 'CREATE DATABASE demanage OWNER demanage'
docker cp "$WORKDIR/demanage.dump" "$DB_CONTAINER:/tmp/demanage.dump"
docker exec "$DB_CONTAINER" pg_restore -U demanage -d demanage \
  --no-owner --no-privileges --exit-on-error /tmp/demanage.dump
docker exec "$DB_CONTAINER" rm -f /tmp/demanage.dump
```

Depois subir de novo a imagem anterior pelo procedimento controlado, conferir
saúde, `migrations=52` e as contagens. Nunca rodar `docker compose down -v`,
apagar o volume `demanage_pgdata`, publicar `production.json` diretamente,
forçar `master` ou afrouxar a trava para destravar.