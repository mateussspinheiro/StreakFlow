// Lambda do perfil do usuário do StreakFlow (API Gateway REST, integração proxy).
// Rota /profile, protegida por um autorizador Cognito no API Gateway:
//  - PUT: altera os dados cadastrais do usuário (nome, telefone, cidade, bio) e,
//    opcionalmente, a foto do perfil. A foto é validada e gravada no S3; os dados
//    cadastrais e a referência da foto ficam no DynamoDB.
//  - GET: devolve os dados cadastrais e a foto do perfil (em base64).
// Rota /habits, protegida pelo mesmo autorizador Cognito:
//  - PUT: grava no DynamoDB os hábitos, os check-ins e as preferências do usuário.
//  - GET: devolve esses dados (404 quando o usuário ainda não salvou nada).
// O usuário é identificado pelo "sub" do token já validado pelo autorizador.
// Sem dependências externas: usa o AWS SDK v3 que já vem no runtime Node.js da Lambda.

export const MAX_BYTES = 2 * 1024 * 1024 // 2 MB (o base64 cresce ~33%; limite da Lambda: 6 MB)
export const MAX_DIMENSION = 4096
const TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}

const log = (message, data = {}) => console.log(JSON.stringify({ message, ...data }))

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

// ---------------------------------------------------------------- processamento da imagem
/** Identifica o formato real pelos primeiros bytes (não confia só no contentType). */
export function detectType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** Lê largura e altura do cabeçalho da imagem (PNG, JPEG ou WebP). */
export function readDimensions(buf, type) {
  if (type === 'image/png' && buf.length >= 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  if (type === 'image/jpeg') {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const length = buf.readUInt16BE(i + 2)
      // SOF0..SOF15, exceto DHT (C4), JPG (C8) e DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
      }
      i += 2 + length
    }
    return null
  }
  if (type === 'image/webp' && buf.length >= 30) {
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
    if (chunk === 'VP8L') {
      const b = buf.readUInt32LE(21)
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
    }
  }
  return null
}

/** Valida a foto enviada ({ fileName, contentType, data }) e devolve a imagem pronta para gravar. */
export function processPhoto(input) {
  const contentType = typeof input?.contentType === 'string' ? input.contentType.toLowerCase() : ''
  if (!TYPES[contentType]) throw new HttpError(415, 'Formato não suportado. Envie JPEG, PNG ou WebP.')
  const raw = typeof input?.data === 'string' ? input.data.replace(/^data:[^;]+;base64,/, '') : ''
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new HttpError(400, 'Imagem ausente ou em base64 inválido.')
  if (raw.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) throw new HttpError(413, 'A imagem deve ter até 2 MB.')
  const buf = Buffer.from(raw, 'base64')
  if (!buf.length) throw new HttpError(400, 'Imagem vazia.')
  if (buf.length > MAX_BYTES) throw new HttpError(413, 'A imagem deve ter até 2 MB.')
  const realType = detectType(buf)
  if (realType !== contentType) throw new HttpError(415, 'O conteúdo do arquivo não corresponde a uma imagem do tipo informado.')
  const size = readDimensions(buf, realType)
  if (!size || !size.width || !size.height) throw new HttpError(422, 'Não foi possível ler as dimensões da imagem.')
  if (size.width > MAX_DIMENSION || size.height > MAX_DIMENSION) throw new HttpError(422, `A imagem deve ter no máximo ${MAX_DIMENSION} × ${MAX_DIMENSION} pixels.`)
  const fileName = typeof input?.fileName === 'string' ? input.fileName.replace(/[^\w.\- ]/g, '').slice(0, 100) : ''
  return { buf, contentType, ext: TYPES[contentType], width: size.width, height: size.height, fileName }
}

const text = (value, max, label) => {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new HttpError(400, `${label} inválido.`)
  const clean = value.trim().replace(/\s+/g, ' ')
  if (clean.length > max) throw new HttpError(400, `${label} deve ter até ${max} caracteres.`)
  return clean
}

/** Valida o corpo do PUT: dados cadastrais e, opcionalmente, a foto. */
export function processProfile(body) {
  let input
  try { input = JSON.parse(body ?? '') } catch { throw new HttpError(400, 'Envie os dados do perfil em JSON.') }
  if (!input || typeof input !== 'object') throw new HttpError(400, 'Envie os dados do perfil em JSON.')
  const name = text(input.name, 80, 'Nome')
  if (name.length < 2) throw new HttpError(400, 'Informe um nome com pelo menos 2 caracteres.')
  const phone = text(input.phone, 20, 'Telefone')
  if (phone && !/^[\d\s()+-]{8,20}$/.test(phone)) throw new HttpError(400, 'Telefone inválido.')
  const city = text(input.city, 60, 'Cidade')
  const bio = typeof input.bio === 'string' ? input.bio.trim().slice(0, 1000) : ''
  if (bio.length > 280) throw new HttpError(400, 'A bio deve ter até 280 caracteres.')
  const photo = input.photo ? processPhoto(input.photo) : null
  return { name, phone, city, bio, photo }
}

// ---------------------------------------------------------------- hábitos (rota /habits)
// Os hábitos, os check-ins e as preferências de cada usuário ficam em um item próprio
// da mesma tabela, com a chave userId = "habits#<sub>". O item do perfil (userId = <sub>)
// não é alterado por esta rota.
export const HABITS_MAX_BYTES = 350 * 1024 // limite de um item do DynamoDB: 400 KB
export const HABITS_MAX_ITEMS = 500
export const CHECKINS_MAX_ITEMS = 20000
const CHECKIN_STATUS = ['pending', 'completed', 'partial', 'postponed', 'planned_rest', 'skipped']
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/
export const habitsKey = userId => `habits#${userId}`

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Valida o corpo do PUT /habits. A validação completa de cada campo é feita pelo app; aqui
 *  garantimos a estrutura, os limites de tamanho e a ligação entre check-ins e hábitos. */
export function processHabits(body) {
  if (typeof body !== 'string' || !body) throw new HttpError(400, 'Envie os hábitos em JSON.')
  if (Buffer.byteLength(body, 'utf8') > HABITS_MAX_BYTES) throw new HttpError(413, 'Os dados de hábitos passaram do limite de 350 KB.')
  let input
  try { input = JSON.parse(body) } catch { throw new HttpError(400, 'Envie os hábitos em JSON.') }
  if (!isObject(input) || input.version !== 3) throw new HttpError(400, 'Versão dos dados de hábitos inválida.')
  const { habits, completions, settings } = input
  if (!Array.isArray(habits) || habits.length > HABITS_MAX_ITEMS) throw new HttpError(400, `Envie uma lista de até ${HABITS_MAX_ITEMS} hábitos.`)
  if (!Array.isArray(completions) || completions.length > CHECKINS_MAX_ITEMS) throw new HttpError(400, `Envie uma lista de até ${CHECKINS_MAX_ITEMS} check-ins.`)
  if (!isObject(settings)) throw new HttpError(400, 'Preferências inválidas.')
  const ids = new Set()
  for (const habit of habits) {
    if (!isObject(habit) || !Number.isSafeInteger(habit.id) || typeof habit.title !== 'string' || !habit.title.trim() || habit.title.length > 100 || !DATE_KEY.test(String(habit.createdAt))) {
      throw new HttpError(400, 'Hábito inválido.')
    }
    if (ids.has(habit.id)) throw new HttpError(400, 'Hábitos duplicados.')
    ids.add(habit.id)
  }
  const seen = new Set()
  for (const record of completions) {
    if (!isObject(record) || !ids.has(record.habitId) || !DATE_KEY.test(String(record.date)) || record.id !== `${record.habitId}:${record.date}` || !CHECKIN_STATUS.includes(record.status)) {
      throw new HttpError(400, 'Check-in inválido.')
    }
    if (seen.has(record.id)) throw new HttpError(400, 'Check-ins duplicados.')
    seen.add(record.id)
  }
  return { version: 3, habits, completions, settings }
}

// Conversão entre valores JavaScript e o formato de atributos do DynamoDB (sem dependências).
export function toAttribute(value) {
  if (value === null) return { NULL: true }
  if (typeof value === 'string') return { S: value }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new HttpError(400, 'Número inválido nos dados de hábitos.')
    return { N: String(value) }
  }
  if (typeof value === 'boolean') return { BOOL: value }
  if (Array.isArray(value)) return { L: value.filter(v => v !== undefined).map(toAttribute) }
  if (isObject(value)) {
    const M = {}
    for (const [key, item] of Object.entries(value)) if (item !== undefined) M[key] = toAttribute(item)
    return { M }
  }
  throw new HttpError(400, 'Valor inválido nos dados de hábitos.')
}

export function fromAttribute(attr) {
  if ('S' in attr) return attr.S
  if ('N' in attr) return Number(attr.N)
  if ('BOOL' in attr) return attr.BOOL
  if ('NULL' in attr) return null
  if ('L' in attr) return attr.L.map(fromAttribute)
  if ('M' in attr) return Object.fromEntries(Object.entries(attr.M).map(([key, item]) => [key, fromAttribute(item)]))
  return undefined
}

// ---------------------------------------------------------------- acesso à AWS
async function defaultAws(env) {
  const s3sdk = await import('@aws-sdk/client-s3')
  const dbsdk = await import('@aws-sdk/client-dynamodb')
  const s3 = new s3sdk.S3Client({ forcePathStyle: (env.BUCKET_NAME ?? '').includes('.') })
  const db = new dbsdk.DynamoDBClient({})
  const Bucket = env.BUCKET_NAME
  const TableName = env.TABLE_NAME
  return {
    async putObject(key, buf, contentType, metadata) {
      await s3.send(new s3sdk.PutObjectCommand({ Bucket, Key: key, Body: buf, ContentType: contentType, Metadata: metadata }))
    },
    async getObject(key) {
      const out = await s3.send(new s3sdk.GetObjectCommand({ Bucket, Key: key }))
      return Buffer.from(await out.Body.transformToByteArray())
    },
    async deleteObject(key) {
      await s3.send(new s3sdk.DeleteObjectCommand({ Bucket, Key: key }))
    },
    async getItem(userId) {
      const out = await db.send(new dbsdk.GetItemCommand({ TableName, Key: { userId: { S: userId } } }))
      const i = out.Item
      if (!i) return null
      const item = {}
      for (const [key, value] of Object.entries(i)) item[key] = value.N !== undefined ? Number(value.N) : value.S
      return item
    },
    async putItem(item) {
      const Item = {}
      for (const [key, value] of Object.entries(item)) {
        if (value === undefined || value === null) continue
        Item[key] = typeof value === 'number' ? { N: String(value) } : { S: String(value) }
      }
      await db.send(new dbsdk.PutItemCommand({ TableName, Item }))
    },
    async getHabits(userId) {
      const out = await db.send(new dbsdk.GetItemCommand({ TableName, Key: { userId: { S: habitsKey(userId) } } }))
      if (!out.Item) return null
      return Object.fromEntries(Object.entries(out.Item).map(([key, value]) => [key, fromAttribute(value)]))
    },
    async putHabits(item) {
      const Item = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).map(([key, value]) => [key, toAttribute(value)]))
      await db.send(new dbsdk.PutItemCommand({ TableName, Item }))
    },
  }
}

async function handleHabits(method, event, userId, store, now, reply, origin) {
  if (method === 'PUT') {
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body
    const data = processHabits(body)
    const updatedAt = now().toISOString()
    await store.putHabits({
      userId: habitsKey(userId),
      ownerId: userId,
      email: event.requestContext.authorizer.claims.email ?? '',
      ...data,
      habitCount: data.habits.length,
      checkInCount: data.completions.length,
      updatedAt,
    })
    log('Hábitos salvos', { userId, habits: data.habits.length, checkIns: data.completions.length })
    return reply(200, { updatedAt, habitCount: data.habits.length, checkInCount: data.completions.length }, origin)
  }
  if (method === 'GET') {
    const item = await store.getHabits(userId)
    if (!item) return reply(404, { message: 'Nenhum hábito salvo ainda.' }, origin)
    log('Hábitos lidos', { userId, habits: item.habits?.length ?? 0 })
    return reply(200, { data: { version: 3, habits: item.habits ?? [], completions: item.completions ?? [], settings: item.settings ?? {} }, updatedAt: item.updatedAt ?? null }, origin)
  }
  return reply(405, { message: 'Método não permitido.' }, origin)
}

const publicProfile = item => ({
  name: item.name ?? '', email: item.email ?? '', phone: item.phone ?? '', city: item.city ?? '', bio: item.bio ?? '',
  hasPhoto: !!item.imageKey, photoUpdatedAt: item.photoUpdatedAt ?? null, updatedAt: item.updatedAt ?? null,
})

// ---------------------------------------------------------------- handler
export function createHandler({ env = process.env, aws, now = () => new Date() } = {}) {
  const origins = (env.ALLOWED_ORIGINS ?? '').split(',').map(o => o.trim()).filter(Boolean)
  let awsPromise = aws ? Promise.resolve(aws) : null

  const cors = origin => ({
    'Access-Control-Allow-Origin': origins.includes(origin) ? origin : (origins[0] ?? '*'),
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Allow-Methods': 'GET,PUT,OPTIONS',
    Vary: 'Origin',
  })
  const reply = (status, data, origin) => ({
    statusCode: status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(origin) },
    body: JSON.stringify(data),
  })

  return async function handler(event) {
    const origin = event.headers?.origin ?? event.headers?.Origin ?? ''
    const method = event.httpMethod
    if (method === 'OPTIONS') return reply(204, {}, origin)

    const userId = event.requestContext?.authorizer?.claims?.sub
    if (!userId) return reply(401, { message: 'Não autenticado.' }, origin)
    awsPromise ??= defaultAws(env)

    const route = String(event.resource ?? event.path ?? '').replace(/\/+$/, '')
    const isHabits = route.endsWith('/habits')

    try {
      const store = await awsPromise
      if (isHabits) return await handleHabits(method, event, userId, store, now, reply, origin)
      if (method === 'PUT' || method === 'POST') {
        const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body
        const data = processProfile(body)
        const previous = await store.getItem(userId)
        const updatedAt = now().toISOString()
        const item = {
          ...(previous ?? {}),
          userId,
          email: event.requestContext.authorizer.claims.email ?? previous?.email ?? '',
          name: data.name, phone: data.phone, city: data.city, bio: data.bio,
          createdAt: previous?.createdAt ?? updatedAt,
          updatedAt,
        }
        if (data.photo) {
          const imageKey = `avatars/${userId}.${data.photo.ext}`
          await store.putObject(imageKey, data.photo.buf, data.photo.contentType, { userid: userId, width: String(data.photo.width), height: String(data.photo.height) })
          Object.assign(item, { imageKey, contentType: data.photo.contentType, size: data.photo.buf.length, width: data.photo.width, height: data.photo.height, fileName: data.photo.fileName, photoUpdatedAt: updatedAt })
        }
        await store.putItem(item)
        if (data.photo && previous?.imageKey && previous.imageKey !== item.imageKey) await store.deleteObject(previous.imageKey)
        log('Perfil atualizado', { userId, photo: !!data.photo, imageKey: item.imageKey ?? null })
        return reply(200, { profile: publicProfile(item) }, origin)
      }
      if (method === 'GET') {
        const item = await store.getItem(userId)
        if (!item) return reply(404, { message: 'Perfil ainda não cadastrado.' }, origin)
        const photo = item.imageKey
          ? { contentType: item.contentType, data: (await store.getObject(item.imageKey)).toString('base64'), width: item.width, height: item.height }
          : null
        log('Perfil lido', { userId, photo: !!photo })
        return reply(200, { profile: publicProfile(item), photo }, origin)
      }
      return reply(405, { message: 'Método não permitido.' }, origin)
    } catch (error) {
      if (error instanceof HttpError) return reply(error.status, { message: error.message }, origin)
      log(isHabits ? 'Erro na rota /habits' : 'Erro na rota /profile', { userId, method, error: error?.name ?? String(error) })
      return reply(500, { message: isHabits ? 'Não foi possível salvar os hábitos agora.' : 'Não foi possível processar a foto agora.' }, origin)
    }
  }
}

let cached
export const handler = event => (cached ??= createHandler())(event)
