// Lambda do perfil do usuário do StreakFlow (API Gateway REST, integração proxy).
// Rota /profile, protegida por um autorizador Cognito no API Gateway:
//  - PUT: altera os dados cadastrais do usuário (nome, telefone, cidade, bio) e,
//    opcionalmente, a foto do perfil. A foto é validada e gravada no S3; os dados
//    cadastrais e a referência da foto ficam no DynamoDB.
//  - GET: devolve os dados cadastrais e a foto do perfil (em base64).
// Rota /habits, protegida pelo mesmo autorizador Cognito:
//  - PUT: grava no DynamoDB os hábitos, os check-ins e as preferências do usuário.
//  - GET: devolve esses dados (404 quando o usuário ainda não salvou nada).
// Rotas das telas, calculadas a partir desses dados (mesmo autorizador):
//  - GET /dashboard: resumo do dia (ativos, concluídos, progresso, sequências).
//  - GET /history: check-ins filtrados por período, hábito e data.
//  - GET /progress: indicadores, gráfico diário, metas semanais e insights.
//  - GET e PUT /settings: preferências do usuário.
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

// ---------------------------------------------------------------- telas (rotas /dashboard, /history, /progress, /settings)
// Os indicadores seguem as mesmas regras do app (src/lib/habits.ts, consistency.ts, insights.ts
// e getIndicators/weeklyProgress em streakflow.ts). As datas são tratadas ao meio-dia UTC
// para não depender do fuso do servidor; o app envia a data local do usuário em ?date=.
const noon = day => new Date(`${day}T12:00:00Z`)
export const dayKey = (date = new Date()) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
const addDays = (date, amount) => { const next = new Date(date); next.setUTCDate(next.getUTCDate() + amount); return next }
const isDay = value => typeof value === 'string' && DATE_KEY.test(value) && dayKey(noon(value)) === value
export const lastDays = (count, today) => Array.from({ length: count }, (_, index) => dayKey(addDays(today, index - count + 1)))
const isRest = record => record.status === 'planned_rest' && record.tracking?.allowPlannedRest === true

function streakOf(dates, today) {
  const unique = new Set(dates)
  let cursor = today
  if (!unique.has(dayKey(cursor))) cursor = addDays(cursor, -1)
  let result = 0
  while (unique.has(dayKey(cursor))) { result++; cursor = addDays(cursor, -1) }
  return result
}

function longestOf(dates) {
  let best = 0, current = 0, previous = ''
  for (const day of [...new Set(dates.filter(isDay))].sort()) {
    current = dayKey(addDays(noon(day), -1)) === previous ? current + 1 : 1
    best = Math.max(best, current)
    previous = day
  }
  return best
}

export function habitStreaks(records, habitId, today) {
  const list = records.filter(c => c.habitId === habitId && c.date <= dayKey(today))
  const completed = list.filter(c => c.status === 'completed').map(c => c.date)
  if (!list.some(isRest)) return { current: streakOf(completed, today), best: longestOf(completed) }
  const days = new Map(list.filter(c => c.status === 'completed' || isRest(c)).map(c => [c.date, c]))
  let cursor = today
  if (!days.has(dayKey(cursor))) cursor = addDays(cursor, -1)
  let current = 0
  while (days.has(dayKey(cursor))) { if (days.get(dayKey(cursor)).status === 'completed') current++; cursor = addDays(cursor, -1) }
  let best = 0, count = 0, previous = ''
  for (const day of [...days.keys()].sort()) {
    if (dayKey(addDays(noon(day), -1)) !== previous) count = 0
    if (days.get(day).status === 'completed') count++
    best = Math.max(best, count)
    previous = day
  }
  return { current, best }
}

export function indicators(habits, completions, today) {
  const day = dayKey(today)
  const byHabit = new Map()
  const completedToday = new Set(), restingToday = new Set()
  for (const record of completions) {
    byHabit.set(record.habitId, [...(byHabit.get(record.habitId) ?? []), record])
    if (record.date === day && record.status === 'completed') completedToday.add(record.habitId)
    if (record.date === day && isRest(record)) restingToday.add(record.habitId)
  }
  const completed = habits.filter(h => completedToday.has(h.id)).length
  const sequences = habits.map(h => habitStreaks(byHabit.get(h.id) ?? [], h.id, today))
  const rest = habits.filter(h => restingToday.has(h.id)).length
  const scheduled = habits.length - rest
  const evaluated = completions.filter(c => !isRest(c))
  return {
    completed, scheduled, rest,
    progress: scheduled ? Math.round(completed / scheduled * 100) : 0,
    currentStreak: Math.max(0, ...sequences.map(s => s.current)),
    bestStreak: Math.max(0, ...sequences.map(s => s.best)),
    total: completions.filter(c => c.status === 'completed').length,
    checkIns: completions.length,
    completionRate: evaluated.length ? Math.round(evaluated.filter(c => c.status === 'completed').length / evaluated.length * 100) : null,
  }
}

function weekOf(firstDay, today) {
  const start = addDays(today, -((today.getUTCDay() - firstDay + 7) % 7))
  return lastDays(7, addDays(start, 6))
}

export function insightsOf(habits, records, today) {
  const days = lastDays(14, today)
  const recent = new Set(days.slice(7)), previous = new Set(days.slice(0, 7))
  const completed = records.filter(c => c.status === 'completed' && c.date <= dayKey(today))
  const ranked = habits.map(habit => {
    const observed = days.slice(7).filter(day => day >= habit.createdAt).length
    const rest = records.filter(c => c.habitId === habit.id && recent.has(c.date) && isRest(c)).length
    const eligible = observed - rest
    const count = completed.filter(c => c.habitId === habit.id && recent.has(c.date)).length
    return { habit, count, eligible, observed, rate: eligible ? count / eligible : 0 }
  }).filter(item => item.observed === 7 && item.eligible > 0 && item.count > 0).sort((a, b) => b.rate - a.rate || a.habit.id - b.habit.id)
  const best = ranked.length && (ranked.length === 1 || ranked[0].rate > ranked[1].rate) ? ranked[0] : null
  const messages = []
  if (best) messages.push(`${best.habit.title}: ${best.count} conclusões em ${best.eligible} dias de atividade nos últimos 7 dias, seu hábito mais consistente nesse período.`)
  const stable = new Set(habits.filter(h => h.createdAt <= days[0]).map(h => h.id))
  const currentCount = completed.filter(c => stable.has(c.habitId) && recent.has(c.date)).length
  const previousCount = completed.filter(c => stable.has(c.habitId) && previous.has(c.date)).length
  if (previousCount > 0) {
    const change = Math.round((currentCount - previousCount) / previousCount * 100)
    messages.push(change === 0 ? 'Os hábitos presentes nos dois períodos tiveram a mesma quantidade de conclusões nos últimos 7 dias e nos 7 anteriores.' : `Nos hábitos presentes nos dois períodos, houve ${Math.abs(change)}% ${change > 0 ? 'mais' : 'menos'} conclusões nos últimos 7 dias (${currentCount}) que nos 7 anteriores (${previousCount}).`)
  }
  return { mostConsistent: best ? { habitId: best.habit.id, title: best.habit.title, count: best.count, eligible: best.eligible } : null, messages }
}

/** Data de referência: ?date=AAAA-MM-DD enviado pelo app; sem ela, a data de Brasília. */
function referenceDay(event, now) {
  const value = event.queryStringParameters?.date
  if (value !== undefined && value !== null && value !== '') {
    if (!isDay(value)) throw new HttpError(400, 'Data inválida. Use AAAA-MM-DD.')
    return noon(value)
  }
  return noon(dayKey(new Date(now().getTime() - 3 * 3600 * 1000)))
}

const emptyHabits = () => ({ habits: [], completions: [], settings: {}, updatedAt: null })
async function readHabits(store, userId) {
  const item = await store.getHabits(userId)
  return item ? { habits: item.habits ?? [], completions: item.completions ?? [], settings: item.settings ?? {}, updatedAt: item.updatedAt ?? null } : emptyHabits()
}

export function dashboardView(data, today) {
  const day = dayKey(today)
  const result = indicators(data.habits, data.completions, today)
  return {
    date: day,
    activeHabits: data.habits.length,
    completedToday: result.completed,
    scheduledToday: result.scheduled,
    restingToday: result.rest,
    progress: result.progress,
    currentStreak: result.currentStreak,
    bestStreak: result.bestStreak,
    totalCompleted: result.total,
    checkIns: result.checkIns,
    pendingToday: data.habits.filter(h => !data.completions.some(c => c.habitId === h.id && c.date === day && (c.status === 'completed' || isRest(c)))).map(h => ({ habitId: h.id, title: h.title })),
  }
}

export function historyView(data, today, query = {}) {
  const day = dayKey(today)
  const period = Number(query.period ?? 0)
  if (![0, 7, 14, 30].includes(period)) throw new HttpError(400, 'Período inválido. Use 0, 7, 14 ou 30.')
  const habitId = query.habitId ? Number(query.habitId) : null
  if (query.habitId && !Number.isSafeInteger(habitId)) throw new HttpError(400, 'Hábito inválido.')
  const on = query.on || ''
  if (on && !isDay(on)) throw new HttpError(400, 'Data específica inválida.')
  const first = period ? lastDays(period, today)[0] : ''
  const titles = new Map(data.habits.map(h => [h.id, h.title]))
  const items = data.completions
    .filter(c => c.date >= first && c.date <= day && (!on || c.date === on) && (habitId === null || c.habitId === habitId))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? '').localeCompare(a.time ?? '') || a.habitId - b.habitId)
    .map(c => ({ ...c, habitTitle: titles.get(c.habitId) ?? null }))
  return { date: day, period, habitId, on: on || null, total: items.length, items }
}

export function progressView(data, today, query = {}) {
  const day = dayKey(today)
  const period = Number(query.period ?? 7)
  if (![7, 14, 30].includes(period)) throw new HttpError(400, 'Período inválido. Use 7, 14 ou 30.')
  const firstDay = data.settings?.firstDayOfWeek === 0 ? 0 : 1
  const result = indicators(data.habits, data.completions, today)
  const records = data.completions
  const daily = lastDays(period, today).map(date => {
    const eligible = data.habits.filter(h => h.createdAt <= date && !records.some(c => c.habitId === h.id && c.date === date && isRest(c)))
    const completed = eligible.filter(h => records.some(c => c.habitId === h.id && c.date === date && c.status === 'completed')).length
    return { date, eligible: eligible.length, completed, rate: eligible.length ? Math.round(completed / eligible.length * 100) : 0 }
  })
  const week = new Set(weekOf(firstDay, today))
  const habits = data.habits.map(habit => {
    const count = records.filter(c => c.habitId === habit.id && c.status === 'completed' && week.has(c.date) && c.date <= day).length
    return { habitId: habit.id, title: habit.title, weeklyGoal: habit.weeklyGoal, weekCount: count, weekPercent: Math.min(100, Math.round(count / habit.weeklyGoal * 100)), currentStreak: habitStreaks(records, habit.id, today).current }
  })
  return {
    date: day, period,
    checkIns: result.checkIns, totalCompleted: result.total, completionRate: result.completionRate,
    currentStreak: result.currentStreak, bestStreak: result.bestStreak,
    insights: insightsOf(data.habits, records, today),
    daily, habits,
  }
}

const SETTINGS_KEYS = ['compact', 'habitReminders', 'weeklySummary', 'firstDayOfWeek', 'theme']
export function processSettings(body) {
  let input
  try { input = JSON.parse(body ?? '') } catch { throw new HttpError(400, 'Envie as preferências em JSON.') }
  const settings = isObject(input) && isObject(input.settings) ? input.settings : input
  if (!isObject(settings)) throw new HttpError(400, 'Envie as preferências em JSON.')
  for (const key of ['compact', 'habitReminders', 'weeklySummary']) if (typeof settings[key] !== 'boolean') throw new HttpError(400, `Preferência ${key} inválida.`)
  if (settings.firstDayOfWeek !== 0 && settings.firstDayOfWeek !== 1) throw new HttpError(400, 'Primeiro dia da semana inválido.')
  const theme = settings.theme ?? 'system'
  if (!['light', 'dark', 'system'].includes(theme)) throw new HttpError(400, 'Tema inválido.')
  return Object.fromEntries(SETTINGS_KEYS.map(key => [key, key === 'theme' ? theme : settings[key]]))
}

export const VIEW_ROUTES = ['/dashboard', '/history', '/progress', '/settings']

async function handleView(route, method, event, userId, store, now, reply, origin) {
  if (route === '/settings' && method === 'PUT') {
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body
    const settings = processSettings(body)
    const updatedAt = now().toISOString()
    await store.updateSettings(userId, settings, updatedAt, event.requestContext.authorizer.claims.email ?? '')
    log('Preferências salvas', { userId })
    return reply(200, { settings, updatedAt }, origin)
  }
  if (method !== 'GET') return reply(405, { message: 'Método não permitido.' }, origin)
  const data = await readHabits(store, userId)
  if (route === '/settings') {
    if (!data.updatedAt) return reply(404, { message: 'Nenhuma preferência salva ainda.' }, origin)
    return reply(200, { settings: data.settings, updatedAt: data.updatedAt }, origin)
  }
  const today = referenceDay(event, now)
  const query = event.queryStringParameters ?? {}
  const view = route === '/dashboard' ? dashboardView(data, today) : route === '/history' ? historyView(data, today, query) : progressView(data, today, query)
  log('Tela consultada', { userId, route })
  return reply(200, { ...view, updatedAt: data.updatedAt }, origin)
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
    // Altera só as preferências; hábitos e check-ins do mesmo item continuam iguais.
    async updateSettings(userId, settings, updatedAt, email) {
      await db.send(new dbsdk.UpdateItemCommand({
        TableName,
        Key: { userId: { S: habitsKey(userId) } },
        UpdateExpression: 'SET settings = :s, updatedAt = :u, ownerId = :o, email = if_not_exists(email, :e)',
        ExpressionAttributeValues: { ':s': toAttribute(settings), ':u': { S: updatedAt }, ':o': { S: userId }, ':e': { S: email } },
      }))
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
    const view = VIEW_ROUTES.find(path => route.endsWith(path))

    try {
      const store = await awsPromise
      if (isHabits) return await handleHabits(method, event, userId, store, now, reply, origin)
      if (view) return await handleView(view, method, event, userId, store, now, reply, origin)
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
      log(`Erro na rota ${view ?? (isHabits ? '/habits' : '/profile')}`, { userId, method, error: error?.name ?? String(error) })
      return reply(500, { message: view ? 'Não foi possível consultar seus dados agora.' : isHabits ? 'Não foi possível salvar os hábitos agora.' : 'Não foi possível processar a foto agora.' }, origin)
    }
  }
}

let cached
export const handler = event => (cached ??= createHandler())(event)
