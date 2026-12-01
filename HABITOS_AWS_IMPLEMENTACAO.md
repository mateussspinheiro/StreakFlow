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
