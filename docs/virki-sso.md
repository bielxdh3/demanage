# Entrar com Virki

O deManage pode usar o Virki como provedor OIDC. O login por e-mail e senha
continua disponível. Neste modo a federação com Google acontece dentro do Virki.
Sem Virki, o deManage pode falar direto com o Google: veja
[Entrar com Google](google-sign-in.md). Com qualquer variável `VIRKI_*` de
conexão definida, o login direto fica desligado.

## Configuração

A integração fica desligada quando as quatro variáveis abaixo estão ausentes.
Uma configuração parcial é recusada. Defina os valores apenas no ambiente do
backend; nunca envie o segredo ao frontend nem o grave no Git.

`https://virki.example.com` e `https://api.example.test` são fictícios: o
operador coloca a URL do próprio issuer Virki e da própria API.

```dotenv
VIRKI_ISSUER="https://virki.example.com"
VIRKI_CLIENT_ID=""
VIRKI_CLIENT_SECRET=""
VIRKI_REDIRECT_URI="https://api.example.test/auth/virki/callback"

# Opcional: exibe a opção Google somente com o cliente OIDC acima completo.
# Habilite depois de configurar o Google no Virki.
# VIRKI_GOOGLE_HINT=true

# Opcional: habilita Cadastrar com Google na tela Criar conta.
# Requer também VIRKI_GOOGLE_HINT=true e o ID token assinado com virki_idp=google.
# Desligado por padrão; somente o valor exato "true" habilita o cadastro.
# VIRKI_AUTO_SIGNUP=true
```

No Hub do Virki, registre uma conexão confidencial para o deManage, com a
origem HTTPS canônica da API e a URI exata de callback. Habilite a conexão e
conceda acesso ao usuário no Virki. O deManage usa Authorization Code com PKCE
S256, `client_secret_basic` e os escopos `openid profile email`.

Para permitir cadastro de pessoas sem conta ou concessão no Virki, a conexão
OIDC do deManage no Hub precisa ter o opt-in `allowGoogleSignup` habilitado por
um ADMIN. A opção vem desligada por padrão. Uma pessoa que já tem conta e
concessão para essa conexão não depende desse opt-in para entrar. Para uma
conta Google já vinculada, mas ainda sem concessão, ou para uma identidade
Google nova, o opt-in permite conceder acesso somente à conexão do deManage.
O suporte está no código do Virki ligado ao [PR #226](https://github.com/bielxdh3/Virki/pull/226);
em 24/12/2026 ainda não há uma versão publicada que inclua `allowGoogleSignup`.
Até existir uma versão com esse suporte, o cadastro de pessoas novas não pode
ser habilitado em uma instalação publicada do Virki.

Com as quatro variáveis OIDC completas e `VIRKI_GOOGLE_HINT=true`, as telas de
login e **Criar conta** mostram **Entrar com Google** e **Entrar com Virki**.
No login, Google envia `idp_hint=google` e Virki não envia hint; os dois iniciam
login de uma conta existente. Na tela **Criar conta**, o Google aparece quando
`VIRKI_AUTO_SIGNUP=true` e inicia o fluxo de cadastro dedicado. O botão Virki
inicia login sem hint e não cria contas.

Quando `VIRKI_AUTO_SIGNUP=true` também está definido, a tela **Criar conta**
mostra **Entrar com Google**. Esse botão inicia um estado OIDC próprio de
cadastro e envia `idp_hint=google` com `prompt=login`, pedindo ao
Virki uma autenticação nova e indicando o Google, inclusive quando já existe
uma sessão central iniciada por senha. A pessoa precisa concluir a autenticação
com Google; o hint e o prompt não comprovam qual provedor autenticou a sessão.
Para criar a conta, o ID token validado pelo deManage precisa conter a claim assinada
`virki_idp: "google"`, um `auth_time` válido (sem ele a conta sem senha não
conseguiria confirmar identidade), um e-mail verificado e um endereço ainda não
cadastrado.
O callback grava o par validado `iss` + `sub` e entra na conta criada sem senha
local. Se o Google estiver desligado no Virki, o hint não for reconhecido ou a
claim estiver ausente ou tiver outro valor, o cadastro não cria uma conta.
E-mails já cadastrados continuam exigindo senha local e vínculo confirmado em
Perfil. No modo Virki o deManage não se conecta diretamente ao Google.

Se o Google estiver desligado no Virki, o hint não for reconhecido ou houver
erro, o Virki apresenta o login normal e preserva o retorno da interação OIDC.
Com `VIRKI_GOOGLE_HINT` ausente ou diferente de `true`, o botão Google não
aparece.

Atrás do nginx do frontend (`docker-compose.prod.yml`), a API é publicada em
`/api`; nesse caso a URI de callback é
`https://app.example.test/api/auth/virki/callback`.

O callback precisa ser HTTPS e corresponder byte a byte à URI cadastrada. O
issuer e todos os endpoints descobertos são fixados ao issuer configurado. O
backend rejeita endpoints em outra origem, métodos de autenticação diferentes,
tokens que não usem ES256 e emissores que não anunciem PKCE S256.

## Identidade e vínculo

O identificador de conta é o par `iss` + `sub` validado pelo Virki. Um par já
vinculado entra na conta correspondente e recebe o mesmo cookie JWT httpOnly do
login por senha. Um `sub` igual vindo de outro issuer não autentica a conta.
Contas novas criadas pelo cadastro automático começam sem senha local.
Somente o estado explícito de cadastro, combinado à claim assinada
`virki_idp: "google"` do ID token validado, permite criar uma conta. O hint de
autorização nunca substitui essa claim.

Um `sub` desconhecido não autentica nem altera uma conta, mesmo quando o Virki
retorna um e-mail verificado que já coincide com um cadastro. Nesse caso a
tela sugere a conta existente; a pessoa deve entrar com a senha local e
confirmar o vínculo em Perfil, informando novamente a senha atual. O vínculo é
gravado somente se o `sub` ainda estiver livre e a sessão local não tiver sido
revogada. E-mail do Virki nunca vincula automaticamente uma conta existente.

Uma conta sem senha local pode gerar um código de recuperação pela sessão
autenticada do Virki. Na tela **Esqueci minha senha**, esse código permite
definir a primeira senha local; esse primeiro uso mantém o vínculo verificado
com o Virki. A conta então pode usar login por senha e cadastrar dispositivos
confiáveis. Para contas que já tinham senha, recuperar a senha remove o vínculo
com o Virki, junto com as sessões e autorizações anteriores; vincule novamente
em Perfil.

A exclusão de uma conta sem senha local pede uma sessão autenticada do Virki e
a confirmação digitando `EXCLUIR`. Dispositivos confiáveis continuam exigindo
uma senha local e não podem ser cadastrados antes de defini-la.

## Estado, PKCE e tokens

Cada início gera `state`, `nonce` e um verificador PKCE S256. O estado é
vinculado a um cookie preauth httpOnly, Secure e SameSite=Lax, guardado por até
10 minutos e consumido por uma única instrução SQL atômica. O nonce e o
verificador são cifrados com AES-256-GCM; a chave é derivada com HKDF-SHA256 do
`JWT_SECRET`, com contexto próprio. Apenas hashes de `state` e do cookie do
navegador ficam fora do envelope cifrado.

O `openid-client` valida a resposta do token, issuer, audience, expiração e
nonce. O deManage habilita `enableNonRepudiationChecks`, para que a assinatura
ES256 do ID token também seja conferida com as chaves do `jwks_uri`, além da
autenticação do servidor por TLS. O PKCE é verificado pelo Virki. O deManage também confere issuer, audience, expiração,
nonce e subject antes de consultar o vínculo local. Tokens de acesso são
descartados e não são expostos ao navegador ou registrados em log. O deManage
mantém somente sua própria sessão JWT; não recebe nem encaminha cookies centrais
do Virki.

## Decisões

- Usar `openid-client` 6.9.1 diretamente mantém a validação OIDC em uma
  biblioteca especializada, a mesma base usada pelo SDK do Virki. Integrar o
  pacote do workspace com um checkout Git ou copiar o SDK adicionaria uma
  dependência entre repositórios e manutenção de build sem simplificar este
  cliente Express.
- Guardar `iss` e `sub` juntos evita que uma troca de issuer faça a mesma
  string de subject apontar para uma conta antiga. O e-mail verificado nunca
  participa da autenticação ou do vínculo.
- Persistir fluxos cifrados no PostgreSQL e consumi-los com `DELETE ... RETURNING`
  mantém uso único entre processos e reinícios. Uma `Map` em memória seria
  menor, mas perderia estado ao reiniciar e permitiria comportamentos diferentes
  entre réplicas.
- Derivar a chave de fluxo do `JWT_SECRET` com HKDF evita exigir uma quinta
  variável secreta. Uma chave de armazenamento independente daria isolamento
  adicional, mas exigiria rotação e configuração operacional fora do pedido.

## Operação

Esta mudança não configura a conexão no Hub, não habilita o recurso em produção
e não faz deploy. Depois de configurar as variáveis e cadastrar a URI no Virki,
confira a integração no ambiente de destino antes de liberar o botão aos
usuários.
