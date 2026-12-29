# Entrar com Google

Para quem hospeda o deManage sem Virki, o backend pode falar direto com o
Google (OpenID Connect, Authorization Code com PKCE S256). E-mail e senha
continuam disponíveis em qualquer modo.

| Configuração | Botão na tela de entrada |
| --- | --- |
| Conexão Virki e `VIRKI_GOOGLE_HINT=true` | Google e Virki (o Google passa por dentro do Virki, ver [virki-sso.md](virki-sso.md)) |
| Conexão Virki sem `VIRKI_GOOGLE_HINT=true` | Virki |
| Sem Virki, `GOOGLE_*` completo | Google, direto |
| Nenhum | Só e-mail e senha |

Uma configuração do Virki pela metade desliga o login externo; o Google não
assume no lugar dela. Contam só `VIRKI_ISSUER`, `VIRKI_CLIENT_ID`,
`VIRKI_CLIENT_SECRET` e `VIRKI_REDIRECT_URI`: `VIRKI_GOOGLE_HINT` e
`VIRKI_AUTO_SIGNUP` sozinhas não desligam o Google direto.

## Criar o client no Google Cloud

1. No [Google Cloud Console](https://console.cloud.google.com/), crie ou escolha um projeto.
2. Em **Google Auth Platform**, preencha a marca e o público. Em modo de teste,
   só as contas listadas como testadoras conseguem entrar.
3. Em **Clients**, crie um client do tipo **Web application**.
4. Em **Authorized redirect URIs**, cadastre a URL de callback, igual byte a byte
   à `GOOGLE_REDIRECT_URI`. Com o compose de produção ela é
   `https://app.example.test/api/auth/google/callback`; com a API exposta direto,
   `https://api.example.test/auth/google/callback`.
5. Ative **Session age claims** nas configurações avançadas de segurança do
   client. Sem isso o Google não envia `auth_time` e o cadastro com Google é
   recusado (ver a limitação abaixo).

## Variáveis

Só no ambiente do backend; o segredo nunca vai para o frontend nem para o Git.

```dotenv
GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""
GOOGLE_REDIRECT_URI="https://app.example.test/api/auth/google/callback"

# Opcional: habilita Cadastrar com Google. Só o valor exato "true" liga.
# GOOGLE_AUTO_SIGNUP=true
```

A redirect URI precisa ser HTTPS.

## Contas

- Uma conta é identificada pelo par `iss` + `sub` do Google, nunca pelo e-mail.
- Quem já tem conta entra com e-mail e senha e vincula o Google no **Perfil**,
  confirmando a senha atual. Um e-mail igual não une contas.
- Com `GOOGLE_AUTO_SIGNUP=true`, **Criar conta** oferece o cadastro com Google
  para um e-mail verificado e ainda não usado, e só se o Google enviar
  `auth_time` (**Session age claims**). A conta nasce sem senha local;
  o código de recuperação do Perfil permite definir uma depois.
- Cada conta guarda um único vínculo externo. Ao trocar de Virki para Google (ou
  o contrário), vincule de novo no Perfil.

**Antes de trocar o provedor da instalação**, cada pessoa com conta sem senha
precisa definir uma: no Perfil, gerar o código de recuperação; depois usar
**Esqueci minha senha**. Depois da troca o botão antigo some, e uma conta sem
senha e sem código de recuperação fica sem como entrar.

Para saber se pode trocar, conte antes as contas sem senha:

```sql
SELECT count(*) FROM "User" WHERE "passwordHash" IS NULL;
```

## Limitação: confirmar identidade em conta sem senha

Excluir a conta ou gerar o código de recuperação, em conta sem senha, exige uma
entrada feita há menos de 10 minutos. O Google não oferece um pedido que force a
senha de novo, então o deManage só aceita o `auth_time` do ID token quando ele é
posterior ao início da confirmação. Na prática:

1. saia da conta Google no navegador;
2. no Perfil, use **Entrar de novo com o Google**.

Sem **Session age claims** ativado o Google não envia `auth_time`: o cadastro
com Google é recusado e a confirmação falha sempre. Quem desativar a opção
depois deixa as contas sem senha já criadas sem confirmar identidade até
reativá-la. Contas com senha local não são afetadas.
