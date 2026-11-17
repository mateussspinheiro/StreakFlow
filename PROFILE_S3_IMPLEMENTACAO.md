# Perfil do usuário – S3 + DynamoDB + Lambda + API Gateway REST

Na página **Meu perfil**, o usuário logado altera os dados cadastrais (nome, telefone, cidade e bio) e a foto do perfil. O frontend usa `fetch` com `PUT` na rota `/profile` de uma API Gateway REST protegida pelo Cognito. Uma Lambda grava a foto no S3 e os dados cadastrais no DynamoDB. O `GET` na mesma rota devolve os dados e a foto.

## Nomes exigidos pela atividade

| Recurso | Nome |
|---|---|
| Bucket S3 | `mateus-pinheiro-profile-2026.2` |
| Tabela DynamoDB | `mateus-pinheiro-message-2026.2` (chave de partição `userId`, String) |
| Rota | `/profile` com `PUT` (alterar) e `GET` (ler) |
| Lambda | `streakflow-profile` |

## Fluxo

```text
Navegador (página Meu perfil)
  │  fetch PUT /profile  { name, phone, city, bio, photo?: { fileName, contentType, data(base64) } }
  │  fetch GET /profile
  │  cabeçalho Authorization: <ID token do Cognito>
  ▼
API Gateway REST ── autorizador Cognito (valida o JWT; sem token válido → 401)
  │  integração Lambda proxy
  ▼
Lambda streakflow-profile
  ├─ PUT: valida os dados e a foto (tipo real JPEG/PNG/WebP, ≤ 2 MB, ≤ 4096 px)
  │       → S3: avatars/<sub>.<ext>
  │       → DynamoDB: userId, email, name, phone, city, bio, imageKey, createdAt, updatedAt…
  └─ GET: DynamoDB → S3 → { profile, photo }
```

Antes do envio, o navegador reduz a foto para no máximo 512 × 512 px em JPEG. O usuário é identificado pelo `sub` do token, então cada pessoa só lê e altera o próprio perfil.

## Arquivos

| Arquivo | Papel |
|---|---|
| `aws/lambda/streakflow-profile/index.mjs` | Lambda do PUT e do GET. Sem dependências externas. |
| `src/lib/profilePhoto.ts` | Validação, redução da foto e chamadas `fetch` (PUT e GET). |
| `src/components/UserProfile.tsx` | Página Meu perfil: cartão com os dados cadastrados e formulário "Dados cadastrais". |
| `src/components/ProfilePhoto.tsx` | Avatar: foto, inicial do nome ou carregamento. |
| `src/lib/auth.ts` | Função `getIdToken()`. |
| `tests/profile.test.mjs` | Testes da Lambda e do cliente. |

## Configuração na AWS (us-east-1)

### 1. Bucket S3
1. S3 → Criar bucket → **Namespace global**.
2. **Nome:** `mateus-pinheiro-profile-2026.2`.
3. Deixe **Bloquear todo o acesso público** ligado e crie o bucket.

### 2. Tabela DynamoDB
1. DynamoDB → Criar tabela.
2. **Nome:** `mateus-pinheiro-message-2026.2`. **Chave de partição:** `userId` (String). Configurações padrão.

### 3. Lambda `streakflow-profile`
1. Substitua o código pelo conteúdo de `aws/lambda/streakflow-profile/index.mjs` e clique em **Deploy**.
2. **Variáveis de ambiente:**
   - `BUCKET_NAME` = `mateus-pinheiro-profile-2026.2`
   - `TABLE_NAME` = `mateus-pinheiro-message-2026.2`
   - `ALLOWED_ORIGINS` = `https://mateus-pinheiro.feliz.web.ufersa.dev.br,https://streakflow.mateus-pinheiro.feliz.web.ufersa.dev.br,http://localhost:5173`
3. Tempo limite de 15 s, memória de 256 MB, função de execução **LabRole**.

### 4. API Gateway REST `streakflow-api`
1. Em `/profile`, **Criar método** → **PUT**, integração **Função do Lambda** com **proxy** ligado, função `streakflow-profile`.
2. Na **Solicitação de método** do PUT, escolha **Autorização** `cognito-streakflow`, sem escopos.
3. O GET continua igual: Lambda proxy com `cognito-streakflow`.
4. O POST não é mais usado pelo frontend e pode ser excluído.
5. **Habilitar CORS** em `/profile`: Default 4XX e 5XX; métodos **GET, PUT e OPTIONS**; cabeçalhos `Authorization,Content-Type`; origem `*`.
6. **Implantar API** no estágio `prod`.

### 5. Frontend
`.env.local` e Amplify: `VITE_PROFILE_API_URL=https://gcun2ylch6.execute-api.us-east-1.amazonaws.com/prod/profile`.

## Evidências pedidas

1. **S3:** o bucket `mateus-pinheiro-profile-2026.2`, mostrando `avatars/<sub>.jpg`, diferente da foto do Google.
2. **DynamoDB:** a tabela `mateus-pinheiro-message-2026.2` → **Explorar itens**, mostrando o item com `name`, `email`, `phone`, `city`, `bio` e `imageKey`.
3. **Navegação:** a página Meu perfil com os dados e a foto, e a barra de endereço em `mateus-pinheiro.feliz.web.ufersa.dev.br/dashboard/perfil`.

## Limites
- A foto vai em JSON (base64), sem configurar tipos binários na API REST.
- A Lambda aceita no máximo 2 MB por foto. O navegador já envia a foto reduzida, com cerca de 50 a 150 KB.
- Quando a foto troca de formato, o arquivo antigo é apagado do S3.
