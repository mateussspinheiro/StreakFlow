"""Testes do agente e da Lambda sem instalar o Strands nem acessar a AWS.

    python -m unittest test_agent.py -v
"""

import base64
import hashlib
import json
import sys
import types
import unittest

# ---- Stub mínimo do Strands (os testes não chamam modelo de IA) -------------
if "strands" not in sys.modules:
    strands = types.ModuleType("strands")
    strands.tool = lambda fn: fn
    strands.Agent = lambda **kwargs: types.SimpleNamespace(**kwargs)
    cm = types.ModuleType("strands.agent.conversation_manager")
    cm.SlidingWindowConversationManager = lambda window_size: ("window", window_size)
    sys.modules.update({"strands": strands, "strands.agent": types.ModuleType("strands.agent"), "strands.agent.conversation_manager": cm})

import agent  # noqa: E402
import lambda_function as lf  # noqa: E402


class FakeResponse:
    def __init__(self, body):
        self.body = body

    def read(self):
        return self.body.encode()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class HoraCertaTest(unittest.TestCase):
    def test_le_o_ntp_br_e_formata_no_fuso_pedido(self):
        urls = []

        def opener(request, timeout):
            urls.append(request.full_url)
            return FakeResponse("14:10:13#1795626613212\n\n")

        hora = agent.hora_brasil(opener=opener)
        self.assertIn("relogio.ntp.br/horacerta/s.php?zone=-3&ltime=", urls[0])
        self.assertEqual((hora["hora"], hora["data"], hora["dia_da_semana"], hora["fuso"]), ("14:10:13", "25/11/2026", "quarta-feira", "UTC-3"))
        self.assertTrue(hora["fonte"].startswith("NTP.br"))
        self.assertEqual(agent.hora_brasil("acre", opener=opener)["hora"], "12:10:13")
        self.assertEqual(agent.hora_brasil("Fernando de Noronha", opener=opener)["fuso"], "UTC-2")
        self.assertEqual(agent.hora_brasil("marte", opener=opener)["fuso"], "UTC-3")

    def test_sem_ntp_br_usa_o_relogio_do_servidor_e_avisa_a_fonte(self):
        def falha(request, timeout):
            raise TimeoutError()

        hora = agent.hora_brasil(opener=falha, relogio=lambda: 1795626613.212)
        self.assertEqual(hora["hora"], "14:10:13")
        self.assertIn("NTP.br indisponível", hora["fonte"])
        invalida = agent.hora_brasil(opener=lambda r, timeout: FakeResponse("<html>erro</html>"), relogio=lambda: 0)
        self.assertIn("ValueError", invalida["fonte"])

    def test_agente_usa_ferramenta_memoria_e_janela_de_contexto(self):
        criado = agent.criar_agente("session-manager", model="modelo")
        self.assertEqual(criado.tools, [agent.hora_certa_brasil])
        self.assertEqual(criado.session_manager, "session-manager")
        self.assertEqual(criado.conversation_manager, ("window", 40))
        self.assertIn("hora_certa_brasil", criado.system_prompt)


POOL, CLIENT = "us-east-1_TESTE", "client-1"
ISSUER = f"https://cognito-idp.us-east-1.amazonaws.com/{POOL}"
NOW = 1_800_000_000
# Par de chaves RSA de 1024 bits gerado SÓ para estes testes (não é usado em lugar nenhum).
N = 0xd9c0f1a5db8bed082cdba1fdc4dc83e98efdb813522049510c28aabf764b4b30e7c5f0d1c744a873d77164cc2c792eec17e9c64749038b1f22698165f76d97589cf191ffcc7562dae8bb5b0f5ad6a78c45538a4b5af4c7fec122056daa45b7588e87ec0dd3bf3a1f01a0f756ac9401a6e0bbd866be129601096a2068145213bf
D = 0x15a593a02c521daf295e701d1d1bdad5360ccce6c6cc44dd94bada368c58f1d19bc8d6a6d40b643f97d442f3f51bdae9477b4ae5bd4167ec216ca19b745c65a60f8a5d0e149759638066e08cfd29c7b0e1a70395c8556911f36be298e744161a2b63602a3563999686950da3cd181ea6c4589b4fd5fa160a548a151bddbf3af9
b64 = lambda raw: base64.urlsafe_b64encode(raw).decode().rstrip("=")
JWKS = {"keys": [{"kid": "kid-1", "alg": "RS256", "kty": "RSA", "n": b64(N.to_bytes(128, "big")), "e": "AQAB"}]}


def sign(data: bytes) -> bytes:
    digest = hashlib.sha256(data).digest()
    encoded = b"\x00\x01" + b"\xff" * (128 - 3 - 19 - 32) + b"\x00" + bytes.fromhex("3031300d060960864801650304020105000420") + digest
    return pow(int.from_bytes(encoded, "big"), D, N).to_bytes(128, "big")


def token(header=None, **claims):
    head = b64(json.dumps({"alg": "RS256", "kid": "kid-1", **(header or {})}).encode())
    body = b64(json.dumps({"iss": ISSUER, "token_use": "access", "client_id": CLIENT, "sub": "user-1", "exp": NOW + 600, **claims}).encode())
    return f"{head}.{body}.{b64(sign(f'{head}.{body}'.encode()))}"


class VerifierTest(unittest.TestCase):
    def verifier(self):
        self.fetches = []

        def fetch(url):
            self.fetches.append(url)
            return JWKS

        return lf.create_token_verifier(user_pool_id=POOL, client_id=CLIENT, fetch_json=fetch, now=lambda: NOW)

    def test_aceita_so_access_token_assinado_do_pool_e_client(self):
        verify = self.verifier()
        good = token()
        self.assertEqual(verify(good), "user-1")
        self.assertEqual(verify(good), "user-1")
        self.assertEqual(self.fetches, [f"{ISSUER}/.well-known/jwks.json"])  # JWKS em cache
        forged = good.split(".")
        forged[1] = b64(json.dumps({"iss": ISSUER, "token_use": "access", "client_id": CLIENT, "sub": "outra-pessoa", "exp": NOW + 600}).encode())
        casos = [
            (".".join(forged), "assinatura inválida"),
            (token(iss="https://cognito-idp.us-east-1.amazonaws.com/outro"), "emissor inválido"),
            (token(token_use="id"), "não é access token"),
            (token(client_id="x"), "app client inválido"),
            (token(exp=NOW - 1), "token expirado"),
            (token(sub="a/b"), "sub inválido"),
            (token({"alg": "none"}), "algoritmo não suportado"),
            (token({"kid": "outra"}), "chave desconhecida"),
            ("abc", "formato inválido"),
            (None, "formato inválido"),
        ]
        for bad, motivo in casos:
            with self.assertRaises(lf.AuthError) as ctx:
                verify(bad)
            self.assertEqual(str(ctx.exception), motivo)

    def test_jwks_fora_do_ar_recusa_o_token(self):
        def falha(url):
            raise TimeoutError()

        verify = lf.create_token_verifier(user_pool_id=POOL, client_id=CLIENT, fetch_json=falha, now=lambda: NOW)
        with self.assertRaises(lf.AuthError):
            verify(token())


def make_handler(**overrides):
    sent, calls = [], []
    options = dict(
        env={"AWS_REGION": "us-east-1", "GEMINI_MODEL": "gemini-teste"},
        verify=lambda t: "user-1" if t == "ok" else (_ for _ in ()).throw(lf.AuthError("x")),
        ask=lambda sub, q: calls.append((sub, q)) or f"Resposta para {q}",
        history=lambda sub: [{"role": "user", "text": "Meu nome é Mateus"}],
        reset=lambda sub: 3,
        post=lambda endpoint, cid, payload: sent.append((endpoint, cid, payload)),
    )
    options.update(overrides)
    handler = lf.create_handler(**options)
    event = lambda route, **extra: {"requestContext": {"routeKey": route, "connectionId": "c1", "apiId": "abc", "stage": "production"}, **extra}
    return handler, event, sent, calls


class HandlerTest(unittest.TestCase):
    def test_connect_exige_token(self):
        handler, event, _, _ = make_handler()
        self.assertEqual(handler(event("$connect", queryStringParameters={"token": "ok"}))["statusCode"], 200)
        self.assertEqual(handler(event("$connect", queryStringParameters={"token": "ruim"}))["statusCode"], 401)
        self.assertEqual(handler(event("$connect"))["statusCode"], 401)
        self.assertEqual(handler(event("$disconnect"))["statusCode"], 200)

    def test_pergunta_vai_para_o_agente_com_o_usuario_do_token(self):
        handler, event, sent, calls = make_handler()
        handler(event("$default", body=json.dumps({"type": "ask", "id": "q-1", "question": " Que horas são? ", "token": "ok"})))
        self.assertEqual(calls, [("user-1", "Que horas são?")])
        self.assertEqual([p for _, _, p in sent], [
            {"type": "processing", "id": "q-1"},
            {"type": "answer", "id": "q-1", "answer": "Resposta para Que horas são?", "model": "Strands Agents + gemini-teste"},
        ])
        self.assertTrue(all(e == "https://abc.execute-api.us-east-1.amazonaws.com/production" and c == "c1" for e, c, _ in sent))

    def test_historico_reset_e_erros(self):
        handler, event, sent, calls = make_handler()
        handler(event("$default", body=json.dumps({"type": "history", "token": "ok"})))
        handler(event("$default", body=json.dumps({"type": "reset", "token": "ok"})))
        handler(event("$default", body=json.dumps({"type": "ask", "id": "q-2", "question": "oi", "token": "expirado"})))
        for body in ["nada", json.dumps({"type": "ask", "id": "q-3", "question": "  "}), json.dumps({"type": "ask", "id": "<x>", "question": "oi"}), json.dumps({"type": "ask", "id": "q-4", "question": "x" * 1001})]:
            handler(event("$default", body=body))
        payloads = [p for _, _, p in sent]
        self.assertEqual(payloads[0], {"type": "history", "messages": [{"role": "user", "text": "Meu nome é Mateus"}]})
        self.assertEqual(payloads[1], {"type": "reset"})
        self.assertEqual(payloads[2], {"type": "error", "id": "q-2", "message": lf.SESSION_EXPIRED})
        self.assertEqual([p["type"] for p in payloads[3:]], ["error"] * 4)
        self.assertEqual(calls, [])

    def test_erro_do_modelo_vira_mensagem_generica(self):
        def boom(sub, q):
            raise RuntimeError("400 API key invalid")

        handler, event, sent, _ = make_handler(ask=boom)
        handler(event("$default", body=json.dumps({"type": "ask", "id": "q-5", "question": "oi", "token": "ok"})))
        self.assertEqual(sent[-1][2]["type"], "error")
        self.assertNotIn("API key", sent[-1][2]["message"])

    def test_historico_mostra_so_texto(self):
        messages = [
            {"role": "user", "content": [{"text": "Que horas são?"}]},
            {"role": "assistant", "content": [{"toolUse": {"name": "hora_certa_brasil"}}]},
            {"role": "user", "content": [{"toolResult": {"content": [{"json": {}}]}}]},
            {"role": "assistant", "content": [{"reasoningContent": {}}, {"text": "São 14:10."}]},
        ]
        self.assertEqual(lf.visible_messages(messages), [{"role": "user", "text": "Que horas são?"}, {"role": "assistant", "text": "São 14:10."}])
        self.assertEqual(len(lf.visible_messages([{"role": "user", "content": [{"text": str(i)}]} for i in range(60)])), lf.HISTORY_LIMIT)


if __name__ == "__main__":
    unittest.main()
