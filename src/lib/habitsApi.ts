// Hábitos na rota /habits da API Gateway REST (Lambda streakflow-profile + DynamoDB).
// GET devolve os hábitos, os check-ins e as preferências do usuário; PUT grava a versão atual.
// A rota usa o mesmo autorizador Cognito de /profile: o ID token vai no cabeçalho Authorization.
import type { CloudData, Settings } from './types'

type Fetch = typeof fetch
type Options = { endpoint: string; getToken: () => Promise<string>; fetchImpl?: Fetch }

/** Endereço da rota /habits. Sem VITE_HABITS_API_URL, usa o mesmo domínio de VITE_PROFILE_API_URL. */
export function habitsEndpoint(habitsUrl?: string, profileUrl?: string) {
  let value = habitsUrl?.trim()
  if (!value) {
    const profile = profileUrl?.trim().replace(/\/+$/, '')
    if (!profile || !/\/profile$/.test(profile)) return null
    value = profile.replace(/\/profile$/, '/habits')
  }
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('O endereço da API de hábitos deve usar https://.')
  return url.toString().replace(/\/$/, '')
}

async function errorMessage(response: Response) {
  if (response.status === 401 || response.status === 403) return 'Sua sessão expirou. Entre novamente.'
  try {
    const data = await response.json()
    if (typeof data?.message === 'string' && data.message) return data.message
  } catch { /* corpo sem JSON */ }
  return 'Não foi possível acessar seus hábitos na nuvem.'
}

async function request(url: string, init: RequestInit, fetchImpl: Fetch) {
  try {
    return await fetchImpl(url, init)
  } catch {
    throw new Error('Não foi possível conectar à API da AWS. Verifique a internet e tente novamente.')
  }
}

/** Lê os hábitos salvos na AWS. Devolve null quando o usuário ainda não salvou nada (404). */
export async function fetchHabits({ endpoint, getToken, fetchImpl = fetch }: Options): Promise<unknown | null> {
  const response = await request(endpoint, { method: 'GET', headers: { Authorization: await getToken() } }, fetchImpl)
  if (response.status === 404) return null
  if (!response.ok) throw new Error(await errorMessage(response))
  const body = await response.json()
  if (!body || typeof body.data !== 'object' || body.data === null) throw new Error('Resposta inválida da API de hábitos.')
  return body.data
}

/** Grava na AWS os hábitos, os check-ins e as preferências (documento inteiro). */
export async function saveHabits(data: CloudData, { endpoint, getToken, fetchImpl = fetch }: Options): Promise<{ updatedAt: string }> {
  const response = await request(endpoint, {
    method: 'PUT',
    headers: { Authorization: await getToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }, fetchImpl)
  if (!response.ok) throw new Error(await errorMessage(response))
  return response.json()
}

/** Endereço de outra rota da mesma API: troca /habits por /dashboard, /history etc. */
export function routeEndpoint(endpoint: string, route: string, query: Record<string, string | number | undefined> = {}) {
  const url = new URL(endpoint.replace(/\/habits$/, `/${route.replace(/^\/+/, '')}`))
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
  return url.toString()
}

/** GET em uma rota de tela. Devolve null quando a API responde 404. */
export async function fetchRoute(route: string, query: Record<string, string | number | undefined>, { endpoint, getToken, fetchImpl = fetch }: Options): Promise<unknown | null> {
  const response = await request(routeEndpoint(endpoint, route, query), { method: 'GET', headers: { Authorization: await getToken() } }, fetchImpl)
  if (response.status === 404) return null
  if (!response.ok) throw new Error(await errorMessage(response))
  return response.json()
}

/** Grava só as preferências (PUT /settings). */
export async function saveSettings(settings: Settings, { endpoint, getToken, fetchImpl = fetch }: Options) {
  const response = await request(routeEndpoint(endpoint, 'settings'), {
    method: 'PUT',
    headers: { Authorization: await getToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings }),
  }, fetchImpl)
  if (!response.ok) throw new Error(await errorMessage(response))
  return response.json()
}

/** Adaptador usado pelo store (configureCloudSync). */
export function createHabitsSync(options: Options) {
  return {
    load: () => fetchHabits(options),
    save: async (data: CloudData) => { await saveHabits(data, options) },
    saveSettings: async (settings: Settings) => { await saveSettings(settings, options) },
    get: (route: string, query: Record<string, string | number | undefined> = {}) => fetchRoute(route, query, options),
  }
}
