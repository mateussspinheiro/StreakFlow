"""Agente de IA do StreakFlow feito com o Strands Agents.

- Lembra das mensagens anteriores: o histórico de cada conversa é salvo por um
  session manager do Strands (S3 na AWS, arquivos locais no terminal).
- Responde a hora certa do Brasil com a ferramenta ``hora_certa_brasil``, que
  consulta o mesmo serviço usado pelo relógio https://relogio.ntp.br/horacerta/glight.php
  (NTP.br / NIC.br).
"""

from __future__ import annotations

import os
import time
import urllib.request
from datetime import datetime, timedelta, timezone

from strands import Agent, tool
from strands.agent.conversation_manager import SlidingWindowConversationManager

# O relógio glight.php chama este endereço a cada sincronização e recebe
# "HH:MM:SS#<epoch em milissegundos>". Ex.: "14:10:13#1795626613212".
NTP_BR_URL = "https://relogio.ntp.br/horacerta/s.php?zone={zone}&ltime={ltime}"
NTP_BR_PAGE = "https://relogio.ntp.br/horacerta/glight.php"

# Fusos oficiais do Brasil (sem horário de verão desde 2019).
FUSOS = {
    "brasilia": (-3, "Horário de Brasília (DF, SP, RJ, MG, Nordeste, Sul, GO, PA, AP, TO)"),
    "fernando_de_noronha": (-2, "Fernando de Noronha e ilhas oceânicas"),
    "amazonas": (-4, "AM, RR, RO, MT e MS"),
    "acre": (-5, "Acre e sudoeste do Amazonas"),
}
DIAS = ["segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado", "domingo"]

SYSTEM_PROMPT = (
    "Você é o assistente do StreakFlow, um aplicativo de acompanhamento de hábitos. "
    "Responda em português do Brasil, de forma clara, gentil e objetiva. "
    "Você ajuda com dúvidas sobre criação de hábitos, constância, metas e organização da rotina, "
    "e lembra do que o usuário já disse nesta conversa (por exemplo, o nome dele ou os hábitos que citou). "
    "Sempre que o usuário perguntar a hora, a data ou o dia da semana atuais, use a ferramenta "
    "hora_certa_brasil e responda com o valor que ela retornar, citando a fonte. Nunca invente a hora. "
    "Se a pessoa não disser o fuso, use o horário de Brasília. "
    "Você não tem acesso aos hábitos ou registros salvos no aplicativo. Não dê diagnósticos médicos."
)


def _ler_ntp_br(zone: int, timeout: float, opener=urllib.request.urlopen) -> int:
    """Consulta o NTP.br e devolve o horário oficial em epoch (milissegundos)."""
    url = NTP_BR_URL.format(zone=zone, ltime=int(time.time() * 1000))
    request = urllib.request.Request(url, headers={"User-Agent": "StreakFlow-Agent/1.0"})
    with opener(request, timeout=timeout) as response:
        corpo = response.read().decode("utf-8", "replace").strip()
    visivel, _, epoch = corpo.partition("#")
    if len(visivel) != 8 or not epoch.strip().isdigit():
        raise ValueError(f"resposta inesperada do NTP.br: {corpo[:40]!r}")
    return int(epoch.strip())


def hora_brasil(fuso: str = "brasilia", *, timeout: float = 4.0, opener=urllib.request.urlopen, relogio=time.time) -> dict:
    """Lógica da ferramenta (separada para poder ser testada sem o Strands)."""
    chave = (fuso or "brasilia").strip().lower().replace(" ", "_")
    if chave not in FUSOS:
        chave = "brasilia"
    offset, regiao = FUSOS[chave]
    try:
        epoch_ms = _ler_ntp_br(offset, timeout, opener)
        fonte = f"NTP.br — Hora Legal Brasileira ({NTP_BR_PAGE})"
    except Exception as erro:  # rede fora do ar, timeout, resposta inválida
        epoch_ms = int(relogio() * 1000)
        fonte = f"relógio do servidor (NTP.br indisponível: {type(erro).__name__})"
    agora = datetime.fromtimestamp(epoch_ms / 1000, tz=timezone(timedelta(hours=offset)))
    return {
        "hora": agora.strftime("%H:%M:%S"),
        "data": agora.strftime("%d/%m/%Y"),
        "dia_da_semana": DIAS[agora.weekday()],
        "fuso": f"UTC{offset:+d}",
        "regiao": regiao,
        "iso8601": agora.isoformat(timespec="seconds"),
        "fonte": fonte,
    }


@tool
def hora_certa_brasil(fuso: str = "brasilia") -> dict:
    """Retorna a hora, a data e o dia da semana oficiais e atuais do Brasil, consultando o NTP.br.

    Args:
        fuso: "brasilia" (UTC-3, padrão), "fernando_de_noronha" (UTC-2),
            "amazonas" (UTC-4, também RR, RO, MT e MS) ou "acre" (UTC-5).
    """
    return hora_brasil(fuso)


def criar_modelo():
    """Modelo do Google Gemini pelo provedor oficial do Strands (strands-agents[gemini])."""
    from strands.models.gemini import GeminiModel

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY não configurada.")
    return GeminiModel(
        client_args={"api_key": api_key},
        model_id=os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip(),
        params={"temperature": 0.7, "max_output_tokens": 2048},
    )


def criar_agente(session_manager, model=None) -> Agent:
    """Cria o agente. O session_manager restaura e salva o histórico da conversa."""
    return Agent(
        model=model or criar_modelo(),
        system_prompt=SYSTEM_PROMPT,
        tools=[hora_certa_brasil],
        session_manager=session_manager,
        # O modelo recebe no máximo as 40 mensagens mais recentes; o histórico inteiro continua salvo.
        conversation_manager=SlidingWindowConversationManager(window_size=40),
        callback_handler=None,  # sem impressão no console (Lambda)
    )
