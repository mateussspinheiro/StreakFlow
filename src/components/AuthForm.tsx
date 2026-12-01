import { Link } from 'react-router'

export default function AuthForm({ route }: { route: string }) {
  return <section>
    <h1 className="mb-5 text-3xl font-bold">{route === 'termos' ? 'Termos de uso' : 'Privacidade'}</h1>
    <p className="muted">O StreakFlow utiliza Amazon Cognito para cadastro, confirmação de e-mail, login e recuperação de senha. O serviço recebe os dados de conta necessários para essas operações.</p>
    <p className="muted mt-4">A biblioteca Amplify gerencia a sessão no navegador. O aplicativo não salva sua senha. Hábitos, check-ins, preferências e perfil ficam salvos na AWS (Amazon DynamoDB, e a foto no Amazon S3), ligados à sua conta, e aparecem em qualquer navegador em que você entrar. O navegador guarda apenas uma cópia local da sua própria conta.</p>
    <p className="muted mt-4">No Assistente IA, o texto das mensagens é enviado ao Google Gemini para gerar a resposta, e a conversa fica salva na AWS para que o assistente se lembre dela; use "Nova conversa" para apagá-la. Não compartilhe dados pessoais sensíveis no chat.</p>
    <p className="muted mt-4">Sair encerra a sessão e preserva os registros. Você pode exportar seus dados em Configurações.</p>
    <Link className="text-link" to="/">Voltar ao início →</Link>
  </section>
}
