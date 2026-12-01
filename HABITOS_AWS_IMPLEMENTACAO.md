# Hábitos na AWS – rota /habits (API Gateway + Lambda + DynamoDB)

Antes, os hábitos, os check-ins e as preferências ficavam só no `localStorage` do navegador. Agora eles são salvos na AWS pela API `api.mateus-pinheiro.feliz.web.ufersa.dev.br`, protegida pelo Cognito, e cada usuário vê apenas os próprios dados em qualquer navegador.

## Fluxo

```text
Navegador (Meus hábitos, Histórico, Dashboard…)
  │ ao entrar:          GET https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits
  │ a cada alteração:   PUT https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits
  │                     { version: 3, habits: […], completions: […], settings: {…} }
  │ cabeçalho Authorization: <ID token do Cognito>
  ▼
API Gateway REST streakflow-api ── autorizador cognito-streakflow (sem token válido → 401)
  │ integração Lambda proxy
  ▼
Lambda streakflow-profile (a mesma do perfil)
  └─ DynamoDB mateus-pinheiro-message-2026.2
       item userId = "habits#<sub>"  → habits, completions, settings, habitCount, checkInCount, updatedAt
       item userId = "<sub>"         → perfil (não muda)
```

- O usuário é identificado pelo `sub` do token validado pelo autorizador; ninguém lê os hábitos de outra pessoa.
- O app envia o documento inteiro 0,4 s depois da última alteração (várias alterações seguidas viram um único PUT).
- O `localStorage` continua como cópia local (cache) e guarda o `sub` do dono. A cópia de outra conta nunca é exibida.
- No primeiro acesso depois desta versão, se a pessoa ainda não tem nada na AWS, os hábitos que estavam no navegador são enviados automaticamente.
- A barra lateral mostra o estado: **Hábitos salvos na AWS**, **Salvando na AWS…** ou **Erro ao salvar na AWS** (com o botão "Tentar novamente" no topo).

## Arquivos

| Arquivo | Papel |
|---|---|
| `aws/lambda/streakflow-profile/index.mjs` | Rota `/habits` (GET e PUT) na mesma Lambda do perfil. Valida estrutura e tamanho (até 350 KB) e grava no DynamoDB. |
| `src/lib/habitsApi.ts` | Chamadas `fetch` GET/PUT com o ID token. O endereço vem de `VITE_HABITS_API_URL` ou de `VITE_PROFILE_API_URL` trocando `/profile` por `/habits`. |
| `src/lib/streakflow.ts` | Carrega da AWS ao entrar, envia a cada alteração e controla o estado da sincronização. |
| `src/main.tsx` | Liga a sincronização quando há endereço configurado. |
| `src/components/Sidebar.tsx`, `src/App.tsx`, `src/index.css` | Indicador de sincronização e aviso de erro. |
| `tests/habits-cloud.test.mjs` | Testes da Lambda, do cliente HTTP e da sincronização. |
| `src/lib/apiViews.ts`, `src/lib/useApiView.ts` | Tipos das respostas e hook que busca `/dashboard`, `/history`, `/progress` e `/settings`. |
| `tests/views-api.test.mjs` | Testes das rotas de tela: mesmos números que o app, filtros, preferências e cliente. |

## Configuração na AWS (us-east-1)

### 1. Lambda `streakflow-profile`
1. Abra a função → aba **Código** → substitua o conteúdo de `index.mjs` pelo arquivo `aws/lambda/streakflow-profile/index.mjs` → **Deploy**.
2. Variáveis de ambiente: nada muda (`BUCKET_NAME`, `TABLE_NAME` e `ALLOWED_ORIGINS` com o `www`).

### 2. API Gateway REST `streakflow-api`
1. **Recursos** → selecione `/` → **Criar recurso** → nome `habits` (caminho `/habits`). Deixe o CORS desmarcado nesta tela.
2. Em `/habits` → **Criar método** → **GET** → **Função do Lambda**, **Integração de proxy do Lambda** ligada, função `streakflow-profile` → criar.
3. Repita para **PUT**.
4. Em cada método (GET e PUT) → **Solicitação de método** → **Editar** → **Autorização**: `cognito-streakflow` → salvar.
5. Selecione `/habits` → **Habilitar CORS**: Default 4XX e 5XX marcados; métodos **GET, PUT e OPTIONS**; cabeçalhos `Authorization,Content-Type`; origem `*` → salvar.
6. **Implantar API** → estágio `prod`.
7. Teste sem login: `https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits` no navegador deve responder `{"message":"Unauthorized"}`.

### 3. Frontend (Amplify)
Nenhuma variável nova é obrigatória: `VITE_PROFILE_API_URL` já aponta para `…/profile`, e o app usa `…/habits`. Depois do push na `main`, aguarde o build do Amplify terminar.

## Rotas das telas da barra lateral

Cada item da barra lateral agora tem rota própria na mesma API (mesma Lambda, mesmo autorizador Cognito):

| Item da barra lateral | Rota | O que faz |
|---|---|---|
| Dashboard | `GET /dashboard?date=AAAA-MM-DD` | Hábitos ativos, concluídos hoje, progresso do dia, sequência atual e recorde, pendentes de hoje. |
| Meus hábitos | `GET` / `PUT /habits` | Lê e grava hábitos e check-ins (já existia). |
| Histórico | `GET /history?date=…&period=7\|14\|30&habitId=…&on=AAAA-MM-DD` | Check-ins filtrados por período, hábito ou dia, do mais recente ao mais antigo, com o nome do hábito. |
| Progresso | `GET /progress?date=…&period=7\|14\|30` | Taxa de conclusão, sequências, gráfico por dia, meta semanal de cada hábito e insights. |
| Assistente IA | WebSocket `chat.…` | Já existia (token JWT do Cognito + memória). |
| Meu perfil | `GET` / `PUT /profile` | Já existia (DynamoDB + foto no S3). |
| Configurações | `GET` / `PUT /settings` | Lê e grava só as preferências (tema, primeiro dia da semana, modo compacto, lembretes). |

- Os números são calculados na Lambda com as mesmas regras do app (os testes comparam os dois). O app envia `date` com o dia local; sem ele, a Lambda usa o dia de Brasília.
- Enquanto a resposta não chega, ou se a API falhar, a tela mostra o cálculo local, então nada fica em branco.
- Depois de cada gravação (`PUT /habits` ou `PUT /settings`), as telas abertas consultam a API de novo.

### Configuração no API Gateway
Para cada recurso abaixo, repita os passos 1 a 5 da seção anterior (criar recurso na raiz, métodos com **Integração de proxy do Lambda** para `streakflow-profile`, autorização `cognito-streakflow`, **Habilitar CORS** com `Authorization,Content-Type`):

| Recurso | Métodos | CORS |
|---|---|---|
| `/dashboard` | GET | GET, OPTIONS |
| `/history` | GET | GET, OPTIONS |
| `/progress` | GET | GET, OPTIONS |
| `/settings` | GET, PUT | GET, PUT, OPTIONS |

Depois, **Implantar API** → estágio `prod`, e faça **Deploy** do novo `index.mjs` na Lambda.

### Evidências
No DevTools → Network → Fetch/XHR, abra cada item da barra lateral: Dashboard → `GET …/dashboard` 200; Histórico → `GET …/history` 200; Progresso → `GET …/progress` 200; Configurações → `GET …/settings` 200 e, ao mudar uma opção, `PUT …/settings` 200 (no DynamoDB, o campo `settings` do item `habits#<sub>` muda). No CloudWatch aparecem `Tela consultada` e `Preferências salvas`.

## Evidências para a apresentação

1. Entre com **e-mail e senha** e abra o DevTools (F12) → **Network** → filtro **Fetch/XHR**, com **Preserve log** marcado.
2. Recarregue a página (F5): aparece `GET …/habits` com status **200** e, em **Response**, os hábitos.
3. Em **Meus hábitos**, crie um hábito ou marque um como concluído: aparece `PUT https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits` com status **200**, cabeçalho `Authorization` e, em **Payload**, os dados enviados. A barra lateral mostra **Hábitos salvos na AWS**.
4. DynamoDB → tabela `mateus-pinheiro-message-2026.2` → **Explorar itens** → item `habits#<sub>` com `habits`, `completions`, `habitCount`, `checkInCount` e `updatedAt` atualizado.
5. Abra o site em outra janela anônima ou outro navegador e entre com a mesma conta: os mesmos hábitos aparecem.
6. CloudWatch → `/aws/lambda/streakflow-profile` → mensagens `Hábitos salvos` e `Hábitos lidos`.

## Limites
- Última gravação vence: se a mesma conta alterar hábitos em dois navegadores ao mesmo tempo, fica a versão enviada por último.
- Se a AWS estiver fora do ar ao entrar, o app não deixa alterar os hábitos até carregar da nuvem (evita sobrescrever dados mais novos).
- Um item do DynamoDB aceita até 400 KB; a Lambda recusa envios acima de 350 KB (milhares de check-ins).
