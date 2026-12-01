import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { createHandler, dashboardView, historyView, progressView, processSettings, habitStreaks, toAttribute, fromAttribute, habitsKey } from '../aws/lambda/streakflow-profile/index.mjs'
import { app } from './helpers/store.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const TODAY = '2026-11-30' // segunda-feira
const settings = { compact: false, habitReminders: false, weeklySummary: false, firstDayOfWeek: 1, theme: 'system' }
const rest = { trackingType: 'binary', allowPlannedRest: true }
const habits = [
  { id: 1, title: 'Ler', category: 'Estudo', description: '', weeklyGoal: 5, createdAt: '2026-11-01' },
  { id: 2, title: 'Beber água', category: 'Saúde', description: '', weeklyGoal: 7, createdAt: '2026-11-10', trackingType: 'binary', allowPlannedRest: true },
  { id: 3, title: 'Correr', category: 'Saúde', description: '', weeklyGoal: 3, createdAt: '2026-11-29' },
]
const rec = (habitId, date, status = 'completed', extra = {}) => ({ id: `${habitId}:${date}`, habitId, date, status, ...extra })
const completions = [
  ...['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-20', '2026-11-21', '2026-11-22', '2026-11-24', '2026-11-25', '2026-11-28', '2026-11-29', '2026-11-30'].map(d => rec(1, d, 'completed', { time: '20:00' })),
  rec(1, '2026-11-23', 'partial'),
  ...['2026-11-26', '2026-11-27', '2026-11-29'].map(d => rec(2, d)),
  rec(2, '2026-11-28', 'planned_rest', { tracking: rest }),
  rec(2, '2026-11-30', 'planned_rest', { tracking: rest }),
  rec(3, '2026-11-29', 'skipped', { note: 'chuva' }),
]
const data = { habits, completions, settings }
const noon = day => new Date(`${day}T12:00:00Z`)

// ---------------------------------------------------------------- mesmas regras do app
test('Telas: indicadores do servidor são iguais aos calculados pelo app', () => {
  const { store, insights, consistency } = app()
  const local = store.getIndicators({ habits, completions }, new Date(`${TODAY}T12:00:00`))
  const dash = dashboardView(data, noon(TODAY))
  assert.deepEqual(
    { completed: dash.completedToday, scheduled: dash.scheduledToday, rest: dash.restingToday, progress: dash.progress, currentStreak: dash.currentStreak, bestStreak: dash.bestStreak, total: dash.totalCompleted, checkIns: dash.checkIns },
    { completed: local.completed, scheduled: local.scheduled, rest: local.rest, progress: local.progress, currentStreak: local.currentStreak, bestStreak: local.bestStreak, total: local.total, checkIns: local.checkIns },
  )
  assert.equal(dash.activeHabits, 3)
  assert.deepEqual(dash.pendingToday.map(p => p.habitId), [3])

  for (const period of [7, 14, 30]) {
    const view = progressView(data, noon(TODAY), { period })
    assert.equal(view.completionRate, local.completionRate)
    assert.equal(view.daily.length, period)
    const localInsights = insights.getInsights(habits, completions, new Date(`${TODAY}T12:00:00`))
    assert.deepEqual(view.insights.messages, [...localInsights.messages])
    assert.equal(view.insights.mostConsistent?.title ?? null, localInsights.mostConsistent ? localInsights.mostConsistent.habit.title : null)
    for (const habit of habits) {
      const row = view.habits.find(h => h.habitId === habit.id)
      const week = store.weeklyProgress(habit, completions, settings, new Date(`${TODAY}T12:00:00`))
      assert.deepEqual({ count: row.weekCount, percent: row.weekPercent }, { ...week })
      assert.equal(row.currentStreak, consistency.getHabitStreaks(completions, habit.id, new Date(`${TODAY}T12:00:00`)).current)
      assert.deepEqual(habitStreaks(completions, habit.id, noon(TODAY)), JSON.parse(JSON.stringify(consistency.getHabitStreaks(completions, habit.id, new Date(`${TODAY}T12:00:00`)))))
    }
  }
})

test('Telas: histórico filtra por período, hábito e data, do mais recente ao mais antigo', () => {
  const all = historyView(data, noon(TODAY))
  assert.equal(all.total, completions.length)
  assert.equal(all.items[0].date, TODAY)
  assert.equal(all.items.find(i => i.habitId === 2).habitTitle, 'Beber água')
  assert.equal(historyView(data, noon(TODAY), { period: 7 }).items.every(i => i.date >= '2026-11-24'), true)
  assert.equal(historyView(data, noon(TODAY), { habitId: '3' }).total, 1)
  assert.equal(historyView(data, noon(TODAY), { on: '2026-11-29' }).total, 3)
  assert.throws(() => historyView(data, noon(TODAY), { period: 5 }), { status: 400 })
  assert.throws(() => historyView(data, noon(TODAY), { on: '2026-02-30' }), { status: 400 })
})

test('Telas: preferências são validadas', () => {
  assert.deepEqual(processSettings(JSON.stringify({ settings })), settings)
  assert.deepEqual(processSettings(JSON.stringify({ ...settings, theme: undefined })), settings)
  assert.throws(() => processSettings(JSON.stringify({ ...settings, firstDayOfWeek: 3 })), { status: 400 })
  assert.throws(() => processSettings(JSON.stringify({ ...settings, theme: 'neon' })), { status: 400 })
  assert.throws(() => processSettings('x'), { status: 400 })
})

// ---------------------------------------------------------------- rotas na Lambda
function memoryAws() {
  const items = new Map()
  return {
    items,
    async getItem(id) { return items.get(id) ?? null },
    async putItem(item) { items.set(item.userId, { ...item }) },
    async getHabits(id) {
      const raw = items.get(habitsKey(id))
      return raw ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, fromAttribute(v)])) : null
    },
    async putHabits(item) { items.set(item.userId, Object.fromEntries(Object.entries(item).map(([k, v]) => [k, toAttribute(v)]))) },
    async updateSettings(id, value, updatedAt, email) {
      const raw = items.get(habitsKey(id)) ?? { userId: { S: habitsKey(id) }, email: { S: email } }
      items.set(habitsKey(id), { ...raw, settings: toAttribute(value), updatedAt: { S: updatedAt }, ownerId: { S: id } })
    },
  }
}
const event = (method, path, query = null, body) => ({
  httpMethod: method, resource: path, path, queryStringParameters: query, body,
  headers: { origin: 'https://www.mateus-pinheiro.feliz.web.ufersa.dev.br' },
  requestContext: { authorizer: { claims: { sub: 'user-1', email: 'mateus@example.com' } } },
})

test('Lambda: GET /dashboard, /history e /progress respondem com os dados do usuário', async () => {
  const aws = memoryAws()
  const handler = createHandler({ aws, env: {}, now: () => new Date(`${TODAY}T15:00:00Z`) })
  const empty = JSON.parse((await handler(event('GET', '/dashboard', { date: TODAY }))).body)
  assert.equal(empty.activeHabits, 0)
  await handler(event('PUT', '/habits', null, JSON.stringify({ version: 3, ...data })))

  const dash = await handler(event('GET', '/dashboard', { date: TODAY }))
  assert.equal(dash.statusCode, 200)
  assert.equal(JSON.parse(dash.body).bestStreak, dashboardView(data, noon(TODAY)).bestStreak)
  const noDate = JSON.parse((await handler(event('GET', '/dashboard'))).body)
  assert.equal(noDate.date, TODAY) // sem ?date= usa o dia de Brasília

  const history = JSON.parse((await handler(event('GET', '/history', { date: TODAY, habitId: '1', period: '7' }))).body)
  assert.equal(history.items.every(i => i.habitId === 1), true)

  const progress = JSON.parse((await handler(event('GET', '/progress', { date: TODAY, period: '30' }))).body)
  assert.equal(progress.daily.length, 30)
  assert.ok(progress.updatedAt)

  assert.equal((await handler(event('GET', '/dashboard', { date: '30/11/2026' }))).statusCode, 400)
  assert.equal((await handler(event('POST', '/progress'))).statusCode, 405)
})

test('Lambda: GET/PUT /settings altera só as preferências', async () => {
  const aws = memoryAws()
  const handler = createHandler({ aws, env: {}, now: () => new Date('2026-11-30T21:00:00Z') })
  assert.equal((await handler(event('GET', '/settings'))).statusCode, 404)
  await handler(event('PUT', '/habits', null, JSON.stringify({ version: 3, ...data })))
  const put = await handler(event('PUT', '/settings', null, JSON.stringify({ settings: { ...settings, theme: 'dark', firstDayOfWeek: 0 } })))
  assert.equal(put.statusCode, 200)
  const got = JSON.parse((await handler(event('GET', '/settings'))).body)
  assert.equal(got.settings.theme, 'dark')
  assert.equal(got.updatedAt, '2026-11-30T21:00:00.000Z')
  const habitsAfter = JSON.parse((await handler(event('GET', '/habits'))).body).data
  assert.equal(habitsAfter.habits.length, 3) // hábitos intactos
  assert.equal(habitsAfter.settings.firstDayOfWeek, 0)
  assert.equal((await handler(event('PUT', '/settings', null, '{"theme":"x"}'))).statusCode, 400)
  assert.equal((await handler({ ...event('GET', '/settings'), requestContext: {} })).statusCode, 401)
})

// ---------------------------------------------------------------- cliente e store
const source = readFileSync(new URL('../src/lib/habitsApi.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const mod = { exports: {} }
vm.runInNewContext(compiled, { exports: mod.exports, URL, JSON })
const client = mod.exports

test('Cliente: rotas de tela usam o mesmo domínio e enviam o token', async () => {
  assert.equal(client.routeEndpoint('https://api.example/habits', 'dashboard', { date: TODAY, habitId: '', x: undefined }), `https://api.example/dashboard?date=${TODAY}`)
  assert.equal(client.routeEndpoint('https://abc.execute-api.us-east-1.amazonaws.com/prod/habits', '/history', { period: 7 }), 'https://abc.execute-api.us-east-1.amazonaws.com/prod/history?period=7')
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: 1 }) } }
  const sync = client.createHabitsSync({ endpoint: 'https://api.example/habits', getToken: async () => 'tok', fetchImpl })
  assert.deepEqual(await sync.get('progress', { period: 30 }), { ok: 1 })
  await sync.saveSettings(settings)
  assert.equal(calls[0].url, 'https://api.example/progress?period=30')
  assert.equal(calls[0].init.headers.Authorization, 'tok')
  assert.equal(calls[1].url, 'https://api.example/settings')
  assert.equal(calls[1].init.method, 'PUT')
  assert.deepEqual(JSON.parse(calls[1].init.body), { settings })
  assert.equal(await client.fetchRoute('settings', {}, { endpoint: 'https://api.example/habits', getToken: async () => 't', fetchImpl: async () => ({ ok: false, status: 404 }) }), null)
})

test('Store: preferências vão para PUT /settings e as telas só consultam a API depois de carregar', async () => {
  const { store } = app()
  const calls = { save: 0, settings: [], get: [] }
  store.configureCloudSync({
    load: async () => ({ version: 3, ...data }),
    save: async () => { calls.save++ },
    saveSettings: async value => { calls.settings.push(value) },
    get: async (route, query) => { calls.get.push([route, query]); return { route } },
  })
  assert.equal(await store.fetchView('dashboard', { date: TODAY }), null) // ainda sem login
  store.setAuthenticatedUser({ name: 'Pessoa', email: 'p@x', sub: 'sub-a' })
  await wait(10)
  const version = store.getState().cloudVersion
  assert.deepEqual(await store.fetchView('dashboard', { date: TODAY }), { route: 'dashboard' })
  store.saveSettings({ ...settings, compact: true })
  await wait(10)
  assert.equal(calls.save, 0)
  assert.equal(calls.settings.length, 1)
  assert.equal(calls.settings[0].compact, true)
  assert.equal(store.getState().sync, 'synced')
  assert.ok(store.getState().cloudVersion > version)
  store.applyCloudSettings({ ...settings, theme: 'dark' })
  assert.equal(store.getState().settings.theme, 'dark')
  assert.equal(calls.settings.length, 1) // aplicar o que veio da nuvem não reenvia
})
