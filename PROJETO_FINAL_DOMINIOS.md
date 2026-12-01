# Projeto final – domínios www, api e chat

Critérios do projeto final e como o StreakFlow os atende.

| Critério | Endereço | O que responde |
|---|---|---|
| Aplicação acessível pelo DNS | `https://www.mateus-pinheiro.feliz.web.ufersa.dev.br` | Amplify Hosting (frontend) |
| Alteração de dados na camada de persistência via API | `https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits`, `/settings`, `/profile` (e as leituras `/dashboard`, `/history`, `/progress`) | API Gateway REST `streakflow-api` → Lambda `streakflow-profile` → DynamoDB `mateus-pinheiro-message-2026.2` (PUT `/habits` grava hábitos e check-ins; PUT `/settings` grava as preferências; GET `/dashboard`, `/history` e `/progress` calculam as telas na Lambda; PUT `/profile` altera o perfil, com a foto no S3 `mateus-pinheiro-profile-2026.2`). Ver `HABITOS_AWS_IMPLEMENTACAO.md`. |
| Chat de IA protegido por JWT do Cognito | `wss://chat.mateus-pinheiro.feliz.web.ufersa.dev.br` | API Gateway WebSocket: `$connect` valida o access token do Cognito; `$default` → Lambda `streakflow-agent` (Strands), que valida o token de novo em cada mensagem |
| Agente de IA com memória | Assistente IA | Strands `S3SessionManager`: histórico por usuário em `s3://mateus-pinheiro-profile-2026.2/agent-sessions/` |

> Antes desta etapa, o domínio `api.` apontava para o **chat** (WebSocket). Agora `chat.` é o chat e `api.` é a API REST de dados.

## Passo a passo (us-east-1, DNS no Route 53)

### 1. Domínio `chat.` para o WebSocket
1. **ACM** → Solicitar certificado público → `chat.mateus-pinheiro.feliz.web.ufersa.dev.br`, validação por DNS → **Criar registros no Route 53** → aguardar *Emitido*.
2. **API Gateway → Nomes de domínio personalizados → Criar**: `chat.mateus-pinheiro.feliz.web.ufersa.dev.br`, endpoint **Regional**, TLS 1.2, certificado do passo 1.
3. Aba **Mapeamentos de API** → API WebSocket do chat, estágio `production`, caminho vazio.
4. **Route 53** → zona `mateus-pinheiro.feliz.web.ufersa.dev.br` → Criar registro `chat`, tipo **A**, **Alias** → *Alias para API do API Gateway* → us-east-1 → `d-xxxx.execute-api.us-east-1.amazonaws.com`.

### 2. Domínio `api.` para a API REST
1. **API Gateway → Nomes de domínio personalizados → `api.…`** → Mapeamentos de API → remover o mapeamento do WebSocket.
2. Adicionar mapeamento → API **`streakflow-api`** (REST), estágio `prod`, caminho vazio.
   - Se o console recusar misturar tipos de API no mesmo domínio, excluir o domínio `api.…`, criá-lo de novo (Regional, mesmo certificado), mapear `streakflow-api` e atualizar o registro A/Alias `api` no Route 53 com o novo `d-xxxx`.
3. Teste: `https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/profile` no navegador, sem token, deve responder `{"message":"Unauthorized"}`.

### 3. Domínio `www.` para o frontend
1. **Amplify → app → Hosting → Domínios personalizados** → domínio `mateus-pinheiro.feliz.web.ufersa.dev.br` → **Gerenciar subdomínios** → adicionar `www` → branch `main` → salvar e aguardar *Disponível* (o Amplify cria certificado e registros no Route 53).
2. Em **Regravações e redirecionamentos**, não pode existir regra que redirecione `www` para a raiz (a barra de endereços precisa mostrar `www`).
3. **Cognito → User pool → App client → Login gerenciado**: incluir `https://www.mateus-pinheiro.feliz.web.ufersa.dev.br/` em *URLs de retorno de chamada* e *URLs de saída* (só é necessário para o login com Google; e-mail e senha funcionam sem isso). O código (`src/lib/amplify.ts`) já inclui o `www`.

### 4. Lambdas e variáveis
- `streakflow-profile` → variável `ALLOWED_ORIGINS`: acrescentar `https://www.mateus-pinheiro.feliz.web.ufersa.dev.br` (sem isso o navegador bloqueia o PUT por CORS).
- Amplify → Variáveis de ambiente (e `.env.local`):
  - `VITE_CHAT_WS_URL=wss://chat.mateus-pinheiro.feliz.web.ufersa.dev.br`
  - `VITE_PROFILE_API_URL=https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/profile`
- Novo build do Amplify (as variáveis `VITE_` entram no build).

## Evidências para a apresentação
1. **www**: navegador em `https://www.mateus-pinheiro.feliz.web.ufersa.dev.br/dashboard` + registros no Route 53.
2. **api**: em Meu perfil, salvar os dados → DevTools (F12) → Rede → requisição `PUT https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/profile`, status 200, cabeçalho `Authorization` → item atualizado (`updatedAt`) no DynamoDB.
3. **chat + JWT do Cognito** (entrar com **e-mail e senha**, não com Google):
   - DevTools → Rede → WS → `wss://chat.mateus-pinheiro.feliz.web.ufersa.dev.br/?token=…` com status **101**.
   - Conteúdo do token: copie o valor de `token` da *Request URL* e, no console do DevTools, rode (o token não sai do navegador):
     ```js
     const t = 'COLE_O_TOKEN_AQUI';
     JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
     ```
     Mostra `iss: https://cognito-idp.us-east-1.amazonaws.com/us-east-1_…`, `token_use: "access"` e `client_id`.
   - Sem token a conexão é recusada: `new WebSocket('wss://chat.mateus-pinheiro.feliz.web.ufersa.dev.br').onclose = e => console.log('fechado', e.code)` → fecha sem abrir; no CloudWatch (`/aws/lambda/streakflow-chat`) aparece "Conexão WebSocket recusada".
4. **memória**: "Meu nome é … e minha meta é …" → F5 → "Qual é o meu nome e minha meta?" → resposta correta + arquivos em `agent-sessions/session_…/messages/` no S3.
