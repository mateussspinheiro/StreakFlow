import { useCallback, useEffect, useRef, useState } from 'react'
import { getAccessToken } from './auth'
import { applyChatEvent, chatSocketUrl, failPending, parseChatEvent, validateQuestion, type ChatMessage, type ChatStatus } from './chat'

const newId = () => crypto.randomUUID()

// Conexão WebSocket autenticada com o API Gateway. O access token do Cognito
// vai na query string (?token=) porque o navegador não permite cabeçalhos
// personalizados no handshake WebSocket; a Lambda valida o token no $connect.
// Cada mensagem também leva o token: a Lambda do agente (Strands) usa o usuário
// do token para carregar a memória certa da conversa.
export function useChatSocket(baseUrl: string | undefined) {
  const [status, setStatus] = useState<ChatStatus>(baseUrl ? 'connecting' : 'unconfigured')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [error, setError] = useState('')
  const [loadingHistory, setLoadingHistory] = useState(false)
  const socketRef = useRef<WebSocket | null>(null)
  const generation = useRef(0)

  /** Envia uma mensagem com o token atual. Devolve false se não conseguiu. */
  const sendWithToken = useCallback(async (payload: Record<string, unknown>) => {
    let token: string
    try { token = await getAccessToken() }
    catch { setError('Não foi possível obter sua sessão. Entre novamente.'); return false }
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) { setError('Conexão indisponível. Clique em Reconectar.'); return false }
    socket.send(JSON.stringify({ ...payload, token }))
    return true
  }, [])

  const open = useCallback(async () => {
    if (!baseUrl) return
    const attempt = ++generation.current
    let url: string
    try { url = chatSocketUrl(baseUrl, await getAccessToken()) }
    catch (cause) {
      if (attempt !== generation.current) return
      setStatus('error')
      setError(cause instanceof Error && cause.message.includes('wss://') ? cause.message : 'Não foi possível obter sua sessão. Entre novamente.')
      return
    }
    if (attempt !== generation.current) return // página desmontada ou nova tentativa em andamento
    socketRef.current?.close()
    const socket = new WebSocket(url)
    socketRef.current = socket
    socket.onopen = () => {
      if (socketRef.current !== socket) return
      setStatus('open'); setError('')
      // Pede a conversa anterior guardada na memória do agente.
      setLoadingHistory(true)
      void sendWithToken({ type: 'history' }).then(sent => { if (!sent) setLoadingHistory(false) })
    }
    socket.onmessage = event => {
      const parsed = parseChatEvent(event.data)
      if (!parsed) return
      if (parsed.type === 'history' || (parsed.type === 'error' && parsed.id === null)) setLoadingHistory(false)
      setMessages(list => applyChatEvent(list, parsed))
    }
    socket.onerror = () => { if (socketRef.current === socket) setError('Não foi possível manter a conexão com o assistente.') }
    socket.onclose = () => {
      if (socketRef.current !== socket) return
      socketRef.current = null
      setStatus('closed')
      setLoadingHistory(false)
      setMessages(failPending)
    }
  }, [baseUrl, sendWithToken])

  useEffect(() => {
    void open()
    return () => { generation.current++; const socket = socketRef.current; socketRef.current = null; socket?.close() }
  }, [open])

  const reconnect = useCallback(() => { setStatus('connecting'); setError(''); setMessages([]); void open() }, [open])

  const send = useCallback((text: string) => {
    const socket = socketRef.current
    const { question, error: invalid } = validateQuestion(text)
    if (!question) { setError(invalid ?? 'Digite uma pergunta.'); return false }
    if (!socket || socket.readyState !== WebSocket.OPEN) { setError('Conexão indisponível. Clique em Reconectar.'); return false }
    const id = newId()
    setMessages(list => [...list, { id, role: 'user', text: question, state: 'sent' }])
    setError('')
    void sendWithToken({ type: 'ask', id, question }).then(sent => {
      if (!sent) setMessages(list => list.map(message => message.id === id && message.role === 'user' ? { ...message, state: 'failed' as const } : message))
    })
    return true
  }, [sendWithToken])

  /** Apaga a memória do agente (nova conversa). */
  const resetConversation = useCallback(() => { void sendWithToken({ type: 'reset' }) }, [sendWithToken])

  return { status, messages, error, loadingHistory, send, reconnect, resetConversation }
}
