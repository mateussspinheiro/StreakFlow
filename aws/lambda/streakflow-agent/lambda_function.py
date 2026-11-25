"""Lambda do Assistente IA do StreakFlow com Strands Agents (API Gateway WebSocket).

Rotas:
- $connect: valida o access token do Cognito (?token=...) e recusa (401) se for inválido.
  Cada mensagem do $default também leva o token, validado pela assinatura (JWKS).
- $disconnect: só registra o fim da conexão.
- $default: recebe mensagens JSON do navegador.
    {"type": "ask", "id": "...", "question": "...", "token": "<access token>"}
    {"type": "history", "token": "..."}   -> devolve as mensagens anteriores
    {"type": "reset", "token": "..."}     -> apaga a memória da conversa
  e responde pela API de gerenciamento de conexões do API Gateway:
    {"type": "processing" | "answer" | "error" | "history" | "reset", ...}

A memória de cada usuário fica no S3 (S3SessionManager do Strands), na pasta
<SESSION_PREFIX>/session_<sub do Cognito>/ do bucket SESSION_BUCKET.

Variáveis de ambiente: GEMINI_API_KEY, GEMINI_MODEL, SESSION_BUCKET, SESSION_PREFIX,
COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import time
import urllib.request

MAX_QUESTION_LENGTH = 1000
HISTORY_LIMIT = 40
ID_PATTERN = re.compile(r"^[\w-]{1,64}$")
SESSION_EXPIRED = "Sua sessão expirou. Recarregue a página e entre novamente."


def log(message: str, **data) -> None:
    print(json.dumps({"message": message, **data}, ensure_ascii=False, default=str))


class AuthError(Exception):
    """Token ausente, inválido, expirado ou de outro User Pool/App Client."""


def _b64decode(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def _claims(token: str) -> dict:
    try:
        return json.loads(_b64decode(token.split(".")[1]))
    except Exception as erro:
        raise AuthError("formato inválido") from erro


# Prefixo DER do DigestInfo do SHA-256 (RFC 8017, seção 9.2).
_SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")


def rsa_sha256_verify(jwk: dict, signing_input: bytes, signature: bytes) -> bool:
    """Verifica uma assinatura RS256 (RSASSA-PKCS1-v1_5 + SHA-256) só com a biblioteca padrão."""
    n = int.from_bytes(_b64decode(jwk["n"]), "big")
    e = int.from_bytes(_b64decode(jwk["e"]), "big")
    size = (n.bit_length() + 7) // 8
    if len(signature) != size or size < 128:
        return False
    decoded = pow(int.from_bytes(signature, "big"), e, n).to_bytes(size, "big")
    digest = hashlib.sha256(signing_input).digest()
    padding = size - 3 - len(_SHA256_DIGEST_INFO) - len(digest)
    expected = b"\x00\x01" + b"\xff" * padding + b"\x00" + _SHA256_DIGEST_INFO + digest
    return hmac.compare_digest(decoded, expected)


def _fetch_json(url: str) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "StreakFlow-Agent/1.0"})
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read())


def create_token_verifier(*, user_pool_id: str, client_id: str, fetch_json=_fetch_json, now=time.time):
    """Valida o access token do Cognito, como a Lambda do chat faz no $connect.

    Confere a assinatura RS256 com as chaves públicas (JWKS) do User Pool, o emissor,
    o app client, token_use=access e a expiração. Funciona também com login pelo Google,
    cujo access token não tem o escopo exigido pela API GetUser.
    """
    if not user_pool_id or not client_id:
        raise RuntimeError("COGNITO_USER_POOL_ID e COGNITO_CLIENT_ID são obrigatórios.")
    region = user_pool_id.split("_")[0]
    issuer = f"https://cognito-idp.{region}.amazonaws.com/{user_pool_id}"
    keys: list[dict] | None = None
    cache: dict[str, tuple[str, float]] = {}

    def find_key(kid):
        nonlocal keys
        if keys is not None:
            match = next((key for key in keys if key.get("kid") == kid), None)
            if match:
                return match
        try:  # primeira vez ou rotação de chaves
            keys = fetch_json(f"{issuer}/.well-known/jwks.json").get("keys", [])
        except Exception as erro:
            raise AuthError("JWKS indisponível") from erro
        return next((key for key in keys if key.get("kid") == kid), None)

    def verify(token) -> str:
        if not isinstance(token, str) or token.count(".") != 2:
            raise AuthError("formato inválido")
        cached = cache.get(token)
        if cached and cached[1] > now():
            return cached[0]
        raw_header, raw_payload, raw_signature = token.split(".")
        try:
            header = json.loads(_b64decode(raw_header))
            signature = _b64decode(raw_signature)
        except Exception as erro:
            raise AuthError("formato inválido") from erro
        if header.get("alg") != "RS256":
            raise AuthError("algoritmo não suportado")
        jwk = find_key(header.get("kid"))
        if not jwk:
            raise AuthError("chave desconhecida")
        if not rsa_sha256_verify(jwk, f"{raw_header}.{raw_payload}".encode(), signature):
            raise AuthError("assinatura inválida")
        claims = _claims(token)
        if claims.get("iss") != issuer:
            raise AuthError("emissor inválido")
        if claims.get("token_use") != "access":
            raise AuthError("não é access token")
        if claims.get("client_id") != client_id:
            raise AuthError("app client inválido")
        exp = claims.get("exp")
        if not isinstance(exp, (int, float)) or exp <= now():
            raise AuthError("token expirado")
        sub = claims.get("sub")
        if not isinstance(sub, str) or not re.fullmatch(r"[\w-]{1,128}", sub):
            raise AuthError("sub inválido")
        if len(cache) > 500:
            cache.clear()
        cache[token] = (sub, float(exp))
        return sub

    return verify


def parse_message(body) -> dict:
    """Valida a mensagem do navegador. Devolve {"type", "id", "question", "token"} ou {"error"}."""
    try:
        data = json.loads(body or "")
    except (TypeError, ValueError):
        return {"id": None, "error": "Mensagem em formato inválido."}
    if not isinstance(data, dict):
        return {"id": None, "error": "Mensagem em formato inválido."}
    kind = data.get("type")
    raw_id = data.get("id")
    msg_id = raw_id if isinstance(raw_id, str) and ID_PATTERN.match(raw_id) else None
    token = data.get("token")
    if kind in ("history", "reset"):
        return {"type": kind, "id": msg_id, "token": token}
    if kind != "ask" or not msg_id:
        return {"id": msg_id, "error": "Mensagem em formato inválido."}
    question = data.get("question").strip() if isinstance(data.get("question"), str) else ""
    if not question:
        return {"id": msg_id, "error": "Digite uma pergunta."}
    if len(question) > MAX_QUESTION_LENGTH:
        return {"id": msg_id, "error": f"A pergunta deve ter até {MAX_QUESTION_LENGTH} caracteres."}
    return {"type": "ask", "id": msg_id, "question": question, "token": token}


def visible_messages(messages, limit: int = HISTORY_LIMIT) -> list[dict]:
    """Converte o histórico do Strands em mensagens de texto (sem chamadas de ferramenta)."""
    result = []
    for message in messages or []:
        role = message.get("role") if isinstance(message, dict) else None
        texts = [part["text"] for part in message.get("content", []) if isinstance(part, dict) and isinstance(part.get("text"), str)] if role else []
        text = "\n".join(texts).strip()
        if role in ("user", "assistant") and text:
            result.append({"role": role, "text": text})
    return result[-limit:]


# ----------------------------------------------------------------- AWS reais
def _s3_client(env):
    import boto3
    from botocore.config import Config

    # O nome do bucket tem ponto (…-2026.2): o endereçamento por caminho evita erro de certificado.
    return boto3.client("s3", region_name=env.get("AWS_REGION"), config=Config(s3={"addressing_style": "path"}))


def make_session_manager(sub: str, env):
    from botocore.config import Config
    from strands.session import S3SessionManager

    return S3SessionManager(
        session_id=sub,
        bucket=env["SESSION_BUCKET"],
        prefix=env.get("SESSION_PREFIX", "agent-sessions"),
        region_name=env.get("AWS_REGION"),
        boto_client_config=Config(s3={"addressing_style": "path"}),
    )


def default_ask(env):
    def ask(sub: str, question: str) -> str:
        from agent import criar_agente

        agente = criar_agente(make_session_manager(sub, env))
        answer = str(agente(question)).strip()
        if not answer:
            raise RuntimeError("o agente não retornou texto")
        return answer

    return ask


def default_history(env):
    def history(sub: str) -> list[dict]:
        from agent import criar_agente

        return visible_messages(criar_agente(make_session_manager(sub, env)).messages)

    return history


def default_reset(env):
    def reset(sub: str) -> int:
        s3 = _s3_client(env)
        prefix = f"{env.get('SESSION_PREFIX', 'agent-sessions').strip('/')}/session_{sub}/"
        removed = 0
        for page in s3.get_paginator("list_objects_v2").paginate(Bucket=env["SESSION_BUCKET"], Prefix=prefix):
            keys = [{"Key": item["Key"]} for item in page.get("Contents", [])]
            if keys:
                s3.delete_objects(Bucket=env["SESSION_BUCKET"], Delete={"Objects": keys, "Quiet": True})
                removed += len(keys)
        return removed

    return reset


_management_clients: dict = {}


def default_post(endpoint: str, connection_id: str, payload: dict) -> None:
    import boto3

    if endpoint not in _management_clients:
        _management_clients[endpoint] = boto3.client("apigatewaymanagementapi", endpoint_url=endpoint)
    _management_clients[endpoint].post_to_connection(ConnectionId=connection_id, Data=json.dumps(payload, ensure_ascii=False).encode("utf-8"))


# ------------------------------------------------------------------ handler
def create_handler(*, env=None, verify=None, ask=None, history=None, reset=None, post=None):
    env = os.environ if env is None else env
    verify = verify or create_token_verifier(user_pool_id=env.get("COGNITO_USER_POOL_ID", ""), client_id=env.get("COGNITO_CLIENT_ID", ""))
    ask = ask or default_ask(env)
    history = history or default_history(env)
    reset = reset or default_reset(env)
    post = post or default_post
    model = f"Strands Agents + {env.get('GEMINI_MODEL', 'gemini-2.5-flash')}"

    def handler(event, context=None):
        ctx = event.get("requestContext") or {}
        route, connection_id = ctx.get("routeKey"), ctx.get("connectionId")

        if route == "$connect":
            try:
                sub = verify((event.get("queryStringParameters") or {}).get("token"))
                log("Conexão WebSocket autorizada", connectionId=connection_id, sub=sub)
                return {"statusCode": 200}
            except AuthError as erro:
                log("Conexão WebSocket recusada", connectionId=connection_id, reason=str(erro))
                return {"statusCode": 401, "body": "Unauthorized"}
        if route == "$disconnect":
            log("Conexão WebSocket encerrada", connectionId=connection_id)
            return {"statusCode": 200}

        endpoint = f"https://{ctx.get('apiId')}.execute-api.{env.get('AWS_REGION', 'us-east-1')}.amazonaws.com/{ctx.get('stage')}"

        def send(payload):
            try:
                post(endpoint, connection_id, payload)
            except Exception as erro:
                log("Falha ao enviar para a conexão", connectionId=connection_id, error=type(erro).__name__)

        message = parse_message(event.get("body"))
        if "error" in message:
            send({"type": "error", "id": message["id"], "message": message["error"]})
            return {"statusCode": 200}
        msg_id = message["id"]
        try:
            sub = verify(message.get("token"))
        except AuthError as erro:
            log("Mensagem recusada", connectionId=connection_id, reason=str(erro))
            send({"type": "error", "id": msg_id, "message": SESSION_EXPIRED})
            return {"statusCode": 200}

        try:
            if message["type"] == "history":
                messages = history(sub)
                log("Histórico enviado", connectionId=connection_id, sub=sub, count=len(messages))
                send({"type": "history", "messages": messages})
            elif message["type"] == "reset":
                removed = reset(sub)
                log("Memória apagada", connectionId=connection_id, sub=sub, objects=removed)
                send({"type": "reset"})
            else:
                send({"type": "processing", "id": msg_id})
                started = time.time()
                answer = ask(sub, message["question"])
                log("Resposta do agente enviada", connectionId=connection_id, sub=sub, id=msg_id, ms=int((time.time() - started) * 1000), length=len(answer))
                send({"type": "answer", "id": msg_id, "answer": answer, "model": model})
        except Exception as erro:
            log("Erro no agente", connectionId=connection_id, id=msg_id, type=message["type"], error=f"{type(erro).__name__}: {erro}"[:300])
            text = "Não foi possível carregar a conversa anterior." if message["type"] == "history" else \
                "Não foi possível apagar a memória agora." if message["type"] == "reset" else \
                "Não foi possível obter uma resposta do assistente agora. Tente novamente."
            send({"type": "error", "id": msg_id, "message": text})
        return {"statusCode": 200}

    return handler


_cached = None


def lambda_handler(event, context):
    global _cached
    if _cached is None:
        _cached = create_handler()
    return _cached(event, context)
