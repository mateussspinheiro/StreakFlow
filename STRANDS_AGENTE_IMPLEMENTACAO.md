# Agente de IA com Strands Agents – memória e hora certa do Brasil

O Assistente IA do StreakFlow agora é um agente feito com o framework [Strands Agents](https://strandsagents.com) (Python). Ele faz duas coisas novas:

1. **Lembra das mensagens anteriores.** Cada usuário tem a própria conversa salva no S3 pelo `S3SessionManager` do Strands. Se você fechar a página e voltar, a conversa aparece de novo e o agente continua lembrando o que foi dito.
2. **Responde a hora certa atual do Brasil.** O agente tem a ferramenta `hora_certa_brasil`. Ela consulta o mesmo serviço do relógio oficial https://relogio.ntp.br/horacerta/glight.php (NTP.br / NIC.br).

## Como o relógio do NTP.br funciona

A página `glight.php` carrega o script `js/light.js`. Uma vez por minuto, esse script chama:

```text
https://relogio.ntp.br/horacerta/s.php?zone=-3&ltime=<hora do computador em ms>
```

A resposta é um texto no formato `HH:MM:SS#<epoch em milissegundos>`, por exemplo `14:10:13#1795626613212`. A ferramenta do agente faz a mesma chamada. Com o número depois do `#` ela calcula a hora, a data e o dia da semana no fuso pedido:

| Fuso | UTC | Região |
|---|---|---|
| `brasilia` (padrão) | −3 | DF, SP, RJ, MG, Nordeste, Sul, GO, PA, AP, TO |
| `fernando_de_noronha` | −2 | Ilhas oceânicas |
| `amazonas` | −4 | AM, RR, RO, MT, MS |
| `acre` | −5 | Acre |

Se o NTP.br não responder, a ferramenta usa o relógio do servidor e avisa isso no campo `fonte`. O agente é instruído a sempre usar a ferramenta e nunca inventar a hora.

## Arquitetura

```text
Navegador (/assistente)
  │ wss://…  ?token=<access token>              ($connect: Lambda streakflow-chat valida o token)
  │ {"type":"ask","id","question","token"}      ($default)
  ▼
API Gateway WebSocket ── rota $default ──► Lambda streakflow-agent (Python 3.13)
                                              │ valida o token (assinatura JWKS do Cognito)
                                              │ Agent do Strands
                                              │   ├─ modelo: Google Gemini (GeminiModel)
                                              │   ├─ ferramenta: hora_certa_brasil ──► relogio.ntp.br
                                              │   └─ memória: S3SessionManager
                                              │        s3://mateus-pinheiro-profile-2026.2/agent-sessions/session_<sub>/…
                                              ▼
                              PostToConnection → {"type":"answer", …}
```

Mensagens que o navegador envia (todas levam o `token`):

| Mensagem | Resposta |
|---|---|
| `{"type":"ask","id","question"}` | `processing` e depois `answer` (ou `error`) |
| `{"type":"history"}` (ao conectar) | `{"type":"history","messages":[{"role","text"}]}` |
| `{"type":"reset"}` (botão **Nova conversa**) | `{"type":"reset"}`: apaga a memória do usuário |

## Arquivos

| Arquivo | Papel |
|---|---|
| `aws/lambda/streakflow-agent/agent.py` | O agente: modelo Gemini, prompt, ferramenta `hora_certa_brasil` e janela de 40 mensagens. |
| `aws/lambda/streakflow-agent/lambda_function.py` | Lambda do WebSocket: valida o token, monta o `S3SessionManager` com o `sub` do usuário e chama o agente. Também atende pedidos de histórico e de nova conversa. |
| `aws/lambda/streakflow-agent/local_chat.py` | Chat no terminal com memória em `./sessions/` (`FileSessionManager`). |
| `aws/lambda/streakflow-agent/requirements.txt` | `strands-agents[gemini]==1.67.0` |
| `aws/lambda/streakflow-agent/build.sh` | Gera o `.zip` da Lambda no CloudShell e, com `deploy`, envia para a AWS. |
| `aws/lambda/streakflow-agent/test_agent.py` | Testes do agente e da Lambda, sem instalar o Strands. |
| `src/lib/chat.ts`, `src/lib/useChatSocket.ts`, `src/pages/Assistente.tsx` | Token em cada mensagem, histórico ao abrir e botão "Nova conversa". |

## Passo a passo no Learner Lab (us-east-1)

### 1. Criar a Lambda `streakflow-agent`
1. Abra Lambda → **Criar função** → **Criar do zero**.
2. Configure:
   - **Nome:** `streakflow-agent`
   - **Runtime:** Python 3.13
   - **Arquitetura:** x86_64
   - **Função de execução:** **LabRole** (em "Usar uma função existente").
3. Em **Configuração** → **Configuração geral**, defina tempo limite **1 min** e memória **512 MB**.
4. Em **Configuração** → **Variáveis de ambiente**, adicione:
   - `GEMINI_API_KEY` = a mesma da Lambda `streakflow-chat`
   - `GEMINI_MODEL` = o mesmo modelo da `streakflow-chat`
   - `COGNITO_USER_POOL_ID` e `COGNITO_CLIENT_ID` = os mesmos da `streakflow-chat`
   - `SESSION_BUCKET` = `mateus-pinheiro-profile-2026.2`
   - `SESSION_PREFIX` = `agent-sessions`
5. O handler fica no padrão `lambda_function.lambda_handler`.

### 2. Gerar e enviar o código pelo CloudShell
O pacote do Strands tem dezenas de MB e precisa ser montado para Linux. Por isso, faça este passo no **CloudShell** (ícone `>_` no topo do console).
1. No CloudShell, crie a pasta: `mkdir streakflow-agent && cd streakflow-agent`.
2. Clique em **Ações → Fazer upload de arquivo** e envie `agent.py`, `lambda_function.py`, `requirements.txt` e `build.sh`. Eles vão para a pasta inicial. Mova para a pasta com `mv ~/agent.py ~/lambda_function.py ~/requirements.txt ~/build.sh .`.
3. Rode `bash build.sh deploy`.
   - O script gera o zip, envia para `s3://mateus-pinheiro-profile-2026.2/deploy/` e atualiza a Lambda.
   - No final deve aparecer `Código atualizado na Lambda streakflow-agent.`

### 3. Ligar a rota `$default` ao agente
1. Vá em API Gateway → a API WebSocket do chat → **Rotas** → `$default` → **Integração**.
2. Em **Editar**, troque a função para `streakflow-agent` e salve. Se o console pedir, aceite adicionar a permissão de invocação.
3. As rotas `$connect` e `$disconnect` continuam na `streakflow-chat`, que já valida o token.
4. Clique em **Implantar API** e escolha o estágio atual (`production`).

### 4. Testar
1. Abra a página Assistente IA e envie as mensagens:
   - "Meu nome é Mateus e quero ler 10 páginas por dia."
   - "Que horas são agora no Brasil?"
2. Compare a hora da resposta com https://relogio.ntp.br/horacerta/glight.php.
3. Recarregue a página (F5): a conversa volta. Pergunte "Qual é o meu nome e qual é minha meta?" e veja que o agente lembra.
4. No S3, abra `mateus-pinheiro-profile-2026.2/agent-sessions/session_<seu sub>/agents/agent_default/messages/`. Cada mensagem é um JSON.
5. Para ver o que aconteceu na Lambda, abra o CloudWatch → grupo de logs `/aws/lambda/streakflow-agent`.

### Teste no terminal (opcional)
No CloudShell, dentro da pasta `streakflow-agent`. O Strands exige Python 3.10 ou mais novo. Se `python3 --version` mostrar 3.9, instale o 3.12 com `sudo dnf install -y python3.12 python3.12-pip` e use `python3.12` no lugar de `python3`.

```bash
python3 -m pip install --user -r requirements.txt
export GEMINI_API_KEY="sua-chave"
python3 local_chat.py --hora            # só a hora do NTP.br
python3 local_chat.py --sessao mateus   # conversa com memória em ./sessions/
```

## Segurança e limites
- A chave do Gemini fica só na variável de ambiente da Lambda. Ela nunca vai para o frontend nem para o Git.
- Cada mensagem traz o access token, validado pela assinatura (chaves públicas do User Pool), e a memória usa o `sub` do token. Assim, um usuário não consegue ler a conversa de outro.
- O bucket continua privado. As conversas ficam no S3 até o usuário clicar em **Nova conversa**.
- O modelo recebe no máximo as 40 mensagens mais recentes, mas o histórico completo continua salvo.
- O chat aceita uma pergunta por vez, para a memória ser gravada na ordem certa.
