# Modelo de segurança — Fase 01 (cap. 20.6.3)

## Identidade e login (OIDC)

- Login Google via Authorization Code + **PKCE S256**; `state` aleatório de
  **uso único** (consumo atômico — replay é negado), TTL de 10 min; `nonce`
  vinculado ao fluxo.
- O ID token é verificado contra o JWKS do Google com **issuer**
  (`https://accounts.google.com`), **audience** (client id deste app) e
  **expiração** fixados; a assinatura é verificada pela `jose`.
- Identidade = par estável **(issuer, sub)**. E-mail **nunca** é prova de
  identidade.
- Acesso = **allowlist por `sub`** vinda de configuração
  (`OWNER_GOOGLE_SUB`), definida fora de banda pelo proprietário. Não há
  auto-cadastro: um terceiro com uma conta Google válida é recusado
  (`NOT_ALLOWLISTED`). O primeiro login **não** elege o dono — ele apenas
  cria o registro local do `sub` já autorizado na configuração.
- O login pede apenas escopos de identidade (`openid email profile`).
  Consentimento de serviços (Drive, Gmail, Calendar…) é separado (Fase 05).

## Sessões e CSRF

- Token de sessão aleatório; **só o hash SHA-256 é armazenado**.
- Cookie `__Host-aion_session`: `Secure; HttpOnly; SameSite=Lax; Path=/`,
  sem `Domain` (o prefixo `__Host-` faz o navegador impor isso).
- TTL absoluto de 7 dias, ociosidade de 24 h; **rotação no login**
  revoga somente a sessão anterior apresentada pelo navegador; as sessões
  em outros dispositivos são preservadas. A janela de
  reautenticação sensível de 5 min.
- CSRF: token HMAC vinculado ao **id da sessão**; métodos seguros
  (GET/HEAD/OPTIONS) isentos, mutações exigem token válido. Callbacks OIDC
  usam `state`/`nonce` em vez de CSRF.

## Autorização

- O `user_id` de toda operação deriva da **sessão validada**, nunca do
  corpo da requisição (`scopedUserId` rejeita divergência).
- Acesso cruzado entre usuários responde **NOT_FOUND** (404) — a
  existência do recurso alheio não vaza (anti-IDOR).
- Categorias de risco de ferramenta vivem **em código**, nunca em
  parâmetro de modelo: READ_ONLY / INTERNAL_REVERSIBLE passam com escopo;
  EXTERNAL_WRITE exige aprovação registrada; HIGH_RISK exige aprovação +
  reautenticação recente; PROHIBITED é sempre negado; ferramenta não
  homologada responde CAPABILITY_UNAVAILABLE.

## Aprovações de efeito

- Uma aprovação vincula usuário, operação, ferramenta, **hash SHA-256 dos
  parâmetros canonicalizados**, teto de custo agregado, nonce de uso único
  e expiração de 15 min. Mudar qualquer parâmetro invalida a aprovação.
- O consumo revalida status, expiração, hash e teto; `(operationId,
  attemptNo)` duplicado é negado; `maxDispatches` padrão 1 (teto rígido 4).

## Segredos e configuração

- Configuração server-only validada na inicialização (Zod); erro de
  configuração é **redigido** (só nomes de variáveis, nunca valores) e
  bloqueia a capacidade dependente (fail-closed).
- Qualquer variável secreta com prefixo `VITE_` é **erro fatal** de
  configuração — segredo nunca chega ao bundle do navegador.
- `APP_ORIGIN` exige HTTPS em staging/produção e não pode ser localhost
  em produção.
- Logs estruturados com redação por chave (authorization, cookie, tokens,
  secrets, code, code_verifier…) e truncamento; respostas de API com
  `Cache-Control: no-store`, CSP `default-src 'none'`, `nosniff`,
  `referrer-policy: no-referrer`.
- Credenciais OAuth de serviços (Fase 05) serão guardadas **só como
  ciphertext** (`oauth_credentials.ciphertext` + `key_version`) — o schema
  não tem colunas de token em texto puro.

## Fail-closed em produção (Fase 01)

Enquanto a fiação durável (Postgres) não é homologada na Fase 00, as
funções de login respondem **503 DEPENDENCY_UNAVAILABLE** em
`APP_ENV=production`: os stores em memória servem a testes e ao exercício
local dos contratos, e nada finge persistência que não existe.
