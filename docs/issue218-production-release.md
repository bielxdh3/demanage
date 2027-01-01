# Publicação 347bd5c → 59efe55: backup, ensaio, migração e retorno

**As seções 1 a 3 e o PR de evidência da seção 4 já foram executados em
01/01/2027. Não repita esses passos:** a base viva já tem a migration, e a
seção 3 pararia o backend para então falhar na conferência das 52 migrations.
Falta a promoção (seção 4) e a conferência (seção 5), dentro da janela de 48
horas gravada em `EVIDENCE` (`ops/cd/issue218_release_gate.py`). Cada passo que
toca o servidor precisa de autorização explícita do dono.

## O que a trava fixa

- Versão no ar: `347bd5c88645626fdb28cf376a4cfce387f3c9e7`.
- Versão candidata: `59efe556dc9bd7d20e8341e376305fadcba24b86`.
- Diferença sensível exata, byte a byte:
  - `backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql` (A, blob `94fa038961c0b4d8bb2c5b9db354b2413eb2a7b1`, SHA-256 do SQL `55fdc563d913db897c07104eadeef4453b42d2ef16555e8e358a9aa84a5cc9df`)
  - `backend/prisma/schema.prisma` (M, blob `0c2acfc9793cc1b9f4c256b367f90d59d7508949`)
  - `docker-compose.prod.yml` (M, blob `2d9bb67dbd608d7f81ffb33a8cf5bf1535438fa0`)
- `backend/entrypoint.sh` e `backend/prisma.config.ts` **não** mudaram.
- Antes da migração a base tinha 52 migrations concluídas; agora tem 53, e a nova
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

### Funções de apoio

```bash
wait_no_other_db_clients() {
  local clients=""
  for i in $(seq 1 30); do
    clients="$(docker exec "$DB_CONTAINER" psql -U demanage -d demanage \
      -X -A -t -v ON_ERROR_STOP=1 -c \
      "SELECT count(*) FROM pg_stat_activity
        WHERE datname = 'demanage' AND backend_type = 'client backend'
          AND pid <> pg_backend_pid()")"
    [[ "$clients" == 0 ]] && return 0
    sleep 1
  done
  echo "Ainda existem $clients sessoes de cliente no banco; captura abortada." >&2
  return 1
}

wait_backend_healthy() {
  local health=""
  for i in $(seq 1 30); do
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$BACKEND_CONTAINER")"
    [[ "$health" == healthy ]] && return 0
    sleep 2
  done
  echo "Backend nao ficou healthy (estado: $health)." >&2
  return 1
}
```

## 1. Backup e foto do estado antes

A única fonte de escrita é o backend em produção. Para o dump e o inventário
saírem exatamente do mesmo estado, pare o backend de forma limpa e espere as
sessões de cliente sumirem do banco: `docker pause` não basta, porque o
PostgreSQL pode concluir uma instrução já recebida. Sem escritores, o dump e o
inventário são do mesmo estado; o resumo repetido depois do dump confirma isso.
O `trap` religa o container antigo se algum comando falhar (nesse ponto ainda
não há migration nova, então o entrypoint antigo é um no-op seguro).

Primeiro crie as consultas SQL (não tocam no banco):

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

cat > "$WORKDIR/schema-state.sql" <<'SQL'
SELECT json_build_object(
  'token_table', to_regclass('"AuthEmailToken"') IS NOT NULL,
  'purpose_enum', EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AuthEmailTokenPurpose'),
  'pending_column', EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'User'
        AND column_name = 'emailVerificationPending'
        AND data_type = 'boolean' AND is_nullable = 'NO'
        AND column_default IS NOT NULL),
  'token_indexes', (SELECT count(*) FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'AuthEmailToken'
        AND indexname IN ('AuthEmailToken_pkey', 'AuthEmailToken_tokenHash_key',
                          'AuthEmailToken_userId_purpose_idx',
                          'AuthEmailToken_expiresAt_idx')),
  'user_fk_cascade', EXISTS (SELECT 1 FROM pg_constraint
      WHERE conname = 'AuthEmailToken_userId_fkey'
        AND confdeltype = 'c' AND confupdtype = 'c')
)::text;
SQL
```

Agora a captura sem escritores:

```bash
docker stop -t 30 "$BACKEND_CONTAINER" > /dev/null
trap 'docker start "$BACKEND_CONTAINER" >/dev/null 2>&1 || true' EXIT
wait_no_other_db_clients

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/before.json"
cat "$WORKDIR/before.json"
jq -e '.migrations == 52 and .incomplete == 0 and .target == 0' \
  "$WORKDIR/before.json" > /dev/null

docker exec "$DB_CONTAINER" pg_dump -U demanage -d demanage \
  --format=custom --no-owner --no-privileges > "$WORKDIR/demanage.dump"
docker exec -i "$DB_CONTAINER" pg_restore --list < "$WORKDIR/demanage.dump" > /dev/null
sha256sum "$WORKDIR/demanage.dump" | tee "$WORKDIR/backup.sha256"

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/before-after-dump.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/before-after-dump.json"

docker start "$BACKEND_CONTAINER" > /dev/null
trap - EXIT
wait_backend_healthy
```

Se o `diff` falhar, existiu outro escritor durante a captura: descarte este
dump e repita com todos os escritores parados. O `before.json` já foi validado
com `migrations=52`, `incomplete=0` e `target=0`; qualquer falha nessa validação
= **PARAR**. O `before-after-dump.json` igual ao `before.json` comprova que o
dump e o inventário são do mesmo estado. Copiar o dump para outro dispositivo é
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
jq -e '.migrations == 53 and .incomplete == 0 and .target == 1' \
  "$WORKDIR/rehearsal-after.json" > /dev/null
jq -e --slurpfile before "$WORKDIR/before.json" \
  '(del(.migrations, .incomplete, .target)) ==
   ($before[0] | del(.migrations, .incomplete, .target))' \
  "$WORKDIR/rehearsal-after.json"

docker exec -i "$PG" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/schema-state.sql" > "$WORKDIR/rehearsal-schema.json"
cat "$WORKDIR/rehearsal-schema.json"
jq -e '.token_table and .purpose_enum and .pending_column
       and .token_indexes == 4 and .user_fk_cascade' \
  "$WORKDIR/rehearsal-schema.json"
```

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

### Ensaio da falha da migration e da recuperação

Numa cópia descartável, provoque uma falha real do `prisma migrate deploy`
(conflito no primeiro DDL), confirme o registro incompleto no histórico e
execute o mesmo ramo de recuperação do passo 3: banco recriado, dump
pré-migração restaurado, inventário idêntico e imagem antiga saudável.

```bash
PG_FAIL="issue218-db-fail-$(date -u +%s)"
PG_FAIL_PASS="$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
docker run -d --name "$PG_FAIL" --network "$NET" \
  -e POSTGRES_USER=demanage -e POSTGRES_PASSWORD="$PG_FAIL_PASS" -e POSTGRES_DB=demanage \
  "$POSTGRES_IMAGE" > /dev/null
for i in $(seq 1 60); do
  docker exec "$PG_FAIL" pg_isready -U demanage -d demanage > /dev/null 2>&1 && break
  sleep 1
done
docker cp "$WORKDIR/demanage.dump" "$PG_FAIL:/tmp/demanage.dump"
docker exec "$PG_FAIL" pg_restore -U demanage -d demanage \
  --no-owner --no-privileges --exit-on-error /tmp/demanage.dump

# Conflito proposital na primeira instrucao da migration.
docker exec -i "$PG_FAIL" psql -U demanage -d demanage \
  -X -v ON_ERROR_STOP=1 -c \
  "CREATE TYPE \"AuthEmailTokenPurpose\" AS ENUM ('EMAIL_VERIFICATION', 'PASSWORD_RESET')"
if docker run --rm --network "$NET" --security-opt no-new-privileges:true \
  -e DATABASE_URL="postgresql://demanage:${PG_FAIL_PASS}@${PG_FAIL}:5432/demanage?schema=public" \
  --entrypoint ./node_modules/.bin/prisma "$BACKEND_IMAGE" migrate deploy \
  > "$WORKDIR/rehearsal-failure-prisma.log" 2>&1; then
  echo "Falha esperada nao ocorreu"; exit 1
fi
cat "$WORKDIR/rehearsal-failure-prisma.log"

failed_row="$(docker exec -i "$PG_FAIL" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM \"_prisma_migrations\"
    WHERE \"migration_name\" = '$MIGRATION'
      AND (\"finished_at\" IS NULL OR \"rolled_back_at\" IS NOT NULL)")"
[[ "$failed_row" == 1 ]]

# Ramo de recuperacao: restaura em banco separado, confere e so entao substitui.
RECOVERY_DB="demanage_recover_issue218"
docker exec "$PG_FAIL" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$RECOVERY_DB\"" \
  -c "CREATE DATABASE \"$RECOVERY_DB\" OWNER demanage"
docker exec "$PG_FAIL" pg_restore -U demanage -d "$RECOVERY_DB" \
  --no-owner --no-privileges --exit-on-error /tmp/demanage.dump
docker exec -i "$PG_FAIL" psql -U demanage -d "$RECOVERY_DB" \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/rehearsal-recovered.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/rehearsal-recovered.json"
docker exec "$PG_FAIL" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE demanage' \
  -c "ALTER DATABASE \"$RECOVERY_DB\" RENAME TO demanage"
docker exec -i "$PG_FAIL" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/rehearsal-recovered.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/rehearsal-recovered.json"

docker run -d --rm --name issue218-fail-old --network "$NET" --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  -e DATABASE_URL="postgresql://demanage:${PG_FAIL_PASS}@${PG_FAIL}:5432/demanage?schema=public" \
  -e JWT_SECRET="$JWT_SECRET" -e JWT_EXPIRES_IN=7d -e NODE_ENV=production \
  -e API_PORT=8888 -e APP_URL=https://demanage.biel.dev.br "$OLD_IMAGE" > /dev/null
for i in $(seq 1 70); do
  if docker exec issue218-fail-old node -e \
    "fetch('http://127.0.0.1:8888/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
    break
  fi
  sleep 1
done
docker exec issue218-fail-old node -e \
  "fetch('http://127.0.0.1:8888/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
docker rm -f issue218-fail-old > /dev/null
docker rm -f "$PG_FAIL" > /dev/null
```

Só continue se a falha tiver deixado `failed_row=1` e se, após a restauração, o
inventário bater com `before.json` e a imagem antiga responder `health` 200.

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

Para que `live-before.json`, o dump de segurança, a migração e `live-after.json`
sejam do mesmo estado, pare o backend de forma limpa e confirme que nenhuma
sessão de cliente restou no banco (`wait_no_other_db_clients`). Só o backend
escreve; não execute outro escritor durante a janela curta de indisponibilidade.
O dump `live-before.dump` é feito com o backend parado: é o estado exato antes
da migração, então restaurá-lo não perde escritas. Não use um `trap` que só
chama `docker start`: o entrypoint da imagem antiga executa
`prisma migrate deploy` e pode sair com `P3009` se houver registro incompleto.
A falha entra no ramo de recuperação abaixo; o ensaio da seção 2 validou a
restauração do dump pré-migração e a imagem antiga saudável. A única diferença é
a troca final: o ensaio descarta o banco da cópia, e no banco real o banco com
falha é apenas renomeado.

```bash
recover_failed_migration() {
  docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
    -X -A -t -v ON_ERROR_STOP=1 -c \
    "SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text
       FROM (SELECT \"migration_name\", \"checksum\", \"started_at\",
                    \"finished_at\", \"rolled_back_at\", \"logs\"
               FROM \"_prisma_migrations\"
              ORDER BY \"started_at\") t;" > "$WORKDIR/failed-ledger.json"
  docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
    -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/schema-state.sql" > "$WORKDIR/failed-schema.json"
  local bad
  bad="$(jq '[.[] | select(.finished_at == null or .rolled_back_at != null)] | length' \
    "$WORKDIR/failed-ledger.json")"
  if [[ "$bad" == 0 ]] && jq -e \
    '.token_table == false and .purpose_enum == false and .pending_column == false
     and .token_indexes == 0 and .user_fk_cascade == false' \
    "$WORKDIR/failed-schema.json" > /dev/null; then
    echo "Falha antes de qualquer DDL/registro; religando backend antigo."
  else
    echo "Falha deixou historico/schema sujos; restaurando live-before.dump em banco separado."
    local recovery_db="demanage_recover_issue218"
    docker exec "$DB_CONTAINER" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
      -c "DROP DATABASE IF EXISTS \"$recovery_db\"" \
      -c "CREATE DATABASE \"$recovery_db\" OWNER demanage"
    docker cp "$WORKDIR/live-before.dump" "$DB_CONTAINER:/tmp/issue218-live-before.dump"
    docker exec "$DB_CONTAINER" pg_restore -U demanage -d "$recovery_db" \
      --no-owner --no-privileges --exit-on-error /tmp/issue218-live-before.dump
    docker exec "$DB_CONTAINER" rm -f /tmp/issue218-live-before.dump
    docker exec -i "$DB_CONTAINER" psql -U demanage -d "$recovery_db" \
      -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-recovered.json"
    jq -e '.migrations == 52 and .incomplete == 0 and .target == 0' \
      "$WORKDIR/live-recovered.json" > /dev/null
    jq -e --slurpfile before "$WORKDIR/live-before.json" \
      '(del(.migrations, .incomplete, .target)) ==
       ($before[0] | del(.migrations, .incomplete, .target))' \
      "$WORKDIR/live-recovered.json" > /dev/null
    wait_no_other_db_clients
    docker exec "$DB_CONTAINER" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
      -c 'ALTER DATABASE demanage RENAME TO demanage_failed_218' \
      -c "ALTER DATABASE \"$recovery_db\" RENAME TO demanage"
    docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
      -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-recovered.json"
    jq -e '.migrations == 52 and .incomplete == 0 and .target == 0' \
      "$WORKDIR/live-recovered.json" > /dev/null
  fi
  docker start "$BACKEND_CONTAINER" > /dev/null
  wait_backend_healthy
}

docker stop -t 30 "$BACKEND_CONTAINER" > /dev/null
trap 'echo "Backend parado; execute recover_failed_migration ou a restauracao controlada da secao 6." >&2' EXIT
wait_no_other_db_clients

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-before.json"
cat "$WORKDIR/live-before.json"
jq -e '.migrations == 52 and .incomplete == 0 and .target == 0' \
  "$WORKDIR/live-before.json" > /dev/null

docker exec "$DB_CONTAINER" pg_dump -U demanage -d demanage \
  --format=custom --no-owner --no-privileges > "$WORKDIR/live-before.dump"
docker exec -i "$DB_CONTAINER" pg_restore --list < "$WORKDIR/live-before.dump" > /dev/null
sha256sum "$WORKDIR/live-before.dump" | tee "$WORKDIR/live-before-dump.sha256"

DB_PASSWORD="$(docker exec "$DB_CONTAINER" sh -ec 'printf "%s" "$POSTGRES_PASSWORD"')"
: "${DB_PASSWORD:?Missing production DB credential}"
migration_status=0
if ! POSTGRES_PASSWORD="$DB_PASSWORD" docker run --rm --network "container:$DB_CONTAINER" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  -e POSTGRES_PASSWORD --entrypoint /bin/sh "$BACKEND_IMAGE" -ec '
    export DATABASE_URL=$(node -e "process.stdout.write(\"postgresql://demanage:\" + encodeURIComponent(process.env.POSTGRES_PASSWORD) + \"@127.0.0.1:5432/demanage?schema=public\")");
    exec ./node_modules/.bin/prisma migrate deploy
  ' 2>&1 | tee "$WORKDIR/live-migrate.log"; then
  migration_status=1
fi
unset DB_PASSWORD

if [[ "$migration_status" != 0 ]]; then
  recover_failed_migration
  echo "MIGRACAO FALHOU; estado anterior restaurado e API antiga saudavel; NAO promover." >&2
  trap - EXIT
  exit 1
fi

docker exec -i "$DB_CONTAINER" psql -U demanage -d demanage \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/live-after.json"
cat "$WORKDIR/live-after.json"

docker start "$BACKEND_CONTAINER" > /dev/null
trap - EXIT
wait_backend_healthy

jq -e '.migrations == 53 and .incomplete == 0 and .target == 1' \
  "$WORKDIR/live-after.json" > /dev/null
jq -e --slurpfile before "$WORKDIR/live-before.json" \
  '(del(.migrations, .incomplete, .target)) ==
   ($before[0] | del(.migrations, .incomplete, .target))' \
  "$WORKDIR/live-after.json" > /dev/null
```

Se a migração falhar, `recover_failed_migration` grava o histórico em
`failed-ledger.json` e o schema em `failed-schema.json`. Quando existe qualquer
registro incompleto/rolled-back ou objeto parcial, o banco atual **não** é
substituído de imediato: o dump `live-before.dump` é restaurado no banco
separado `demanage_recover_issue218`, onde são conferidos `migrations=52`,
`incomplete=0`, `target=0` e o inventário igual a `live-before.json`; só depois
de tudo validado o banco com falha é renomeado para `demanage_failed_218`
(mantido para análise) e a cópia restaurada assume o nome `demanage`, e a versão final é reconferida. Se a
cópia ou o `pg_restore` falhar, o banco ativo permanece preservado (mesmo que
parcialmente migrado) e o operador pode corrigir o problema e repetir a
restauração para o banco separado. Em seguida o backend antigo é religado e
deve ficar `healthy`. Em qualquer falha da própria recuperação, mantenha o
backend parado, o timer desligado e siga a restauração controlada da seção 6.
Nunca religue o backend antigo com histórico incompleto sem essa verificação.

Só o `POSTGRES_PASSWORD` é repassado ao container da CLI, lido do próprio
container do banco; o restante do ambiente de produção (JWT, SMTP, OAuth etc.)
nunca entra nesse processo. Exigir no sucesso: `live-before` com `migrations=52`,
`incomplete=0`, `target=0`; `live-after` com `migrations=53`, `incomplete=0`,
`target=1`; contagens/somas de `User`, `Expense`, `Entry`, `ExpensePayment` e
`EntryReceipt` iguais entre `live-before.json` e `live-after.json`; e o backend
antigo de volta `healthy`. Se algo divergir, **PARAR** e preservar
`live-before.dump`, provas, `live-migrate.log` e logs.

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
RECOVERY_DB="demanage_recover_issue218"
docker cp "$WORKDIR/demanage.dump" "$DB_CONTAINER:/tmp/demanage.dump"
docker exec "$DB_CONTAINER" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$RECOVERY_DB\"" \
  -c "CREATE DATABASE \"$RECOVERY_DB\" OWNER demanage"
docker exec "$DB_CONTAINER" pg_restore -U demanage -d "$RECOVERY_DB" \
  --no-owner --no-privileges --exit-on-error /tmp/demanage.dump
docker exec "$DB_CONTAINER" rm -f /tmp/demanage.dump
docker exec -i "$DB_CONTAINER" psql -U demanage -d "$RECOVERY_DB" \
  -X -A -t -v ON_ERROR_STOP=1 < "$WORKDIR/summary.sql" > "$WORKDIR/restore-check.json"
diff -u "$WORKDIR/before.json" "$WORKDIR/restore-check.json"
docker exec "$DB_CONTAINER" psql -U demanage -d postgres -X -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE demanage' \
  -c "ALTER DATABASE \"$RECOVERY_DB\" RENAME TO demanage"
```

O banco atual só é substituído depois de a restauração completa ter sido
conferida no banco separado; se `docker cp` ou `pg_restore` falhar, o banco
anterior e o `before-restore.dump` continuam preservados.

Depois subir de novo a imagem anterior pelo procedimento controlado, conferir
saúde, `migrations=52` e as contagens. Nunca rodar `docker compose down -v`,
apagar o volume `demanage_pgdata`, publicar `production.json` diretamente,
forçar `master` ou afrouxar a trava para destravar.