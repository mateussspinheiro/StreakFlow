// Perfil do usuário na rota /profile da API Gateway REST (Lambda + S3 + DynamoDB).
// PUT altera os dados cadastrais e, opcionalmente, a foto; GET devolve os dados e a foto.
// A rota é protegida por um autorizador Cognito: o ID token vai no cabeçalho Authorization.
export const PROFILE_SOURCE_MAX_BYTES = 10 * 1024 * 1024
export const PROFILE_ACCEPT = ['image/jpeg', 'image/png', 'image/webp'] as const
export const PROFILE_PHOTO_SIZE = 512

export type UserProfile = { name: string; email: string; phone: string; city: string; bio: string; hasPhoto: boolean; updatedAt: string | null }
export type ProfileInput = { name: string; phone: string; city: string; bio: string }
export type PhotoUpload = { fileName: string; contentType: string; data: string }
type Fetch = typeof fetch
type Options = { endpoint: string; token: string; fetchImpl?: Fetch }

export function profileEndpoint(base: string | undefined) {
  const value = base?.trim()
  if (!value) return null
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('O endereço da API de perfil deve usar https://.')
  return url.toString().replace(/\/$/, '')
}

export function validateImageFile(file: { type: string; size: number }) {
  if (!(PROFILE_ACCEPT as readonly string[]).includes(file.type)) return 'Escolha uma imagem JPEG, PNG ou WebP.'
  if (!file.size) return 'O arquivo está vazio.'
  if (file.size > PROFILE_SOURCE_MAX_BYTES) return 'A imagem deve ter até 10 MB.'
  return null
}

export function validateProfileInput(input: ProfileInput) {
  const name = input.name.trim()
  if (name.length < 2 || name.length > 80) return 'Informe um nome entre 2 e 80 caracteres.'
  if (input.phone.trim() && !/^[\d\s()+-]{8,20}$/.test(input.phone.trim())) return 'Telefone inválido. Use apenas números, espaços, parênteses, + e -.'
  if (input.city.trim().length > 60) return 'A cidade deve ter até 60 caracteres.'
  if (input.bio.trim().length > 280) return 'A bio deve ter até 280 caracteres.'
  return null
}

/** Reduz a foto para no máximo 512 × 512 px em JPEG antes do envio (envio e leitura mais rápidos). */
export async function resizeImage(file: File, max = PROFILE_PHOTO_SIZE): Promise<PhotoUpload & { preview: string }> {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Não foi possível processar a imagem neste navegador.')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const preview = canvas.toDataURL('image/jpeg', 0.85)
  const fileName = file.name.replace(/\.[^.]+$/, '') + '.jpg'
  return { fileName, contentType: 'image/jpeg', data: preview.replace(/^data:[^;]+;base64,/, ''), preview }
}

async function errorMessage(response: Response) {
  if (response.status === 401 || response.status === 403) return 'Sua sessão expirou. Entre novamente.'
  try {
    const data = await response.json()
    if (typeof data?.message === 'string' && data.message) return data.message
  } catch { /* corpo sem JSON */ }
  return 'Não foi possível concluir a operação com o perfil.'
}

export async function saveUserProfile(input: ProfileInput, photo: PhotoUpload | null, { endpoint, token, fetchImpl = fetch }: Options): Promise<UserProfile> {
  const response = await fetchImpl(endpoint, {
    method: 'PUT',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, ...(photo ? { photo } : {}) }),
  })
  if (!response.ok) throw new Error(await errorMessage(response))
  return (await response.json()).profile
}

export async function fetchUserProfile({ endpoint, token, fetchImpl = fetch }: Options): Promise<{ profile: UserProfile; photo: string | null } | null> {
  const response = await fetchImpl(endpoint, { method: 'GET', headers: { Authorization: token } })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(await errorMessage(response))
  const body = await response.json()
  if (!body?.profile) throw new Error('Resposta inválida da API de perfil.')
  const photo = body.photo?.data ? `data:${body.photo.contentType};base64,${body.photo.data}` : null
  return { profile: body.profile, photo }
}
