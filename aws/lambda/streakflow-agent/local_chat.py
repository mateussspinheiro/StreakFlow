"""Conversa com o agente Strands no terminal (teste local ou no AWS CloudShell).

Uso:
    export GEMINI_API_KEY="sua-chave"          # Windows PowerShell: $env:GEMINI_API_KEY="sua-chave"
    python local_chat.py                      # sessão "teste"
    python local_chat.py --sessao mateus      # outra sessão

A memória fica em ./sessions/ (FileSessionManager do Strands). Feche o programa,
abra de novo com a mesma sessão e pergunte "qual é o meu nome?" para ver que ele lembra.
Digite "sair" para encerrar.
"""

import argparse

from strands.session import FileSessionManager

from agent import criar_agente, hora_brasil


def main() -> None:
    parser = argparse.ArgumentParser(description="Chat com o agente Strands do StreakFlow")
    parser.add_argument("--sessao", default="teste", help="identificador da conversa (memória)")
    parser.add_argument("--hora", action="store_true", help="só mostra a hora do NTP.br, sem chamar a IA")
    args = parser.parse_args()

    if args.hora:
        print(hora_brasil())
        return

    agente = criar_agente(FileSessionManager(session_id=args.sessao, storage_dir="./sessions"))
    anteriores = sum(1 for m in agente.messages if m.get("role") == "user")
    print(f"Sessão '{args.sessao}' carregada ({len(agente.messages)} mensagens salvas, {anteriores} do usuário).")
    while True:
        try:
            pergunta = input("\nVocê: ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if pergunta.lower() in {"sair", "exit", "quit"}:
            break
        if pergunta:
            print(f"\nAgente: {str(agente(pergunta)).strip()}")


if __name__ == "__main__":
    main()
