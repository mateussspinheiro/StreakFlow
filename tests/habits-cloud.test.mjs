import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { createHandler, processHabits, toAttribute, fromAttribute, habitsKey } from '../aws/lambda/streakflow-profile/index.mjs'
import { app } from './helpers/store.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const habit = { id: 1, title: 'Ler', category: 'Estudos', description: '', weeklyGoal: 3, createdAt: '2026-11-20' }
const checkIn = { id: '1:2026-11-21', habitId: 1, date: '2026-11-21', status: 'completed', time: '20:02' }
const settings = { compact: false, habitReminders: false, weeklySummary: false, firstDayOfWeek: 1, theme: 'system' }
const doc = { version: 3, habits: [habit], completions: [checkIn], settings }

// ---------------------------------------------------------------- Lambda
function memoryAws() {
  const items = new Map()
  return {
    items,
    async getItem(id) { return items.get(id) ?? null },
    async putItem(item) { items.set(item.userId, { ...item }) },
    // Passa pelo formato de atributos do DynamoDB para testar a conversão.
    async getHabits(id) {
      const raw = items.get(habitsKey(id))
      return raw ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, fromAttribute(v)])) : null
    },
    async putHabits(item) { items.set(item.userId, Object.fromEntries(Object.entries(item).map(([k, v]) => [k, toAttribute(v)]))) },
  }
}
const event = (method, extra = {}) => ({
  httpMethod: method,
  resource: '/habits',
  path: '/habits',
  headers: { origin: 'https://www.mateus-pinheiro.feliz.web.ufersa.dev.br' },
  requestContext: { authorizer: { claims: { sub: 'user-1', email: 'mateus@example.com' } } },
  ...extra,
})

test('Lambda: PUT /habits grava no DynamoDB e GET /habits devolve os mesmos dados', async () => {
  const aws = memoryAws()
  aws.items.set('user-1', { userId: 'user-1', name: 'Mateus' }) // item do perfil
  const handler = createHandler({ aws, env: { ALLOWED_ORIGINS: 'https://www.mateus-pinheiro.feliz.web.ufersa.dev.br' }, now: () => new Date('2026-11-30T20:00:00Z') })
  assert.equal((await handler(event('GET'))).statusCode, 404)

  const put = await handler(event('PUT', { body: JSON.stringify(doc) }))
  assert.equal(put.statusCode, 200)
  assert.deepEqual(JSON.parse(put.body), { updatedAt: '2026-11-30T20:00:00.000Z', habitCount: 1, checkInCount: 1 })
  assert.equal(put.headers['Access-Control-Allow-Origin'], 'https://www.mateus-pinheiro.feliz.web.ufersa.dev.br')
  const stored = aws.items.get('habits#user-1')
  assert.deepEqual(stored.habits.L[0].M.title, { S: 'Ler' })
  assert.deepEqual(stored.ownerId, { S: 'user-1' })
  assert.deepEqual(aws.items.get('user-1'), { userId: 'user-1', name: 'Mateus' }) // perfil intacto

  const get = await handler(event('GET'))
  assert.equal(get.statusCode, 200)
  assert.deepEqual(JSON.parse(get.body), { data: doc, updatedAt: '2026-11-30T20:00:00.000Z' })
})

test('Lambda: cada usuário lê apenas os próprios hábitos', async () => {
  const aws = memoryAws()
  const handler = createHandler({ aws, env: {} })
  await handler(event('PUT', { body: JSON.stringify(doc) }))
  const other = event('GET', { requestContext: { authorizer: { claims: { sub: 'user-2' } } } })
  assert.equal((await handler(other)).statusCode, 404)
  assert.equal((await handler({ ...event('GET'), requestContext: {} })).statusCode, 401)
})

test('Lambda: rota detectada pelo resource ou pelo path; /profile continua igual', async () => {
  const aws = memoryAws()
  const handler = createHandler({ aws, env: {} })
  assert.equal((await handler(event('PUT', { resource: undefined, path: '/habits/', body: JSON.stringify(doc) }))).statusCode, 200)
  const profile = await handler(event('GET', { resource: '/profile', path: '/profile' }))
  assert.equal(profile.statusCode, 404)
  assert.match(JSON.parse(profile.body).message, /Perfil/)
  assert.equal((await handler(event('DELETE'))).statusCode, 405)
})

test('Lambda: valida a estrutura dos hábitos antes de gravar', () => {
  assert.throws(() => processHabits(''), { status: 400 })
  assert.throws(() => processHabits('{x'), { status: 400 })
  assert.throws(() => processHabits(JSON.stringify({ ...doc, version: 2 })), { status: 400 })
  assert.throws(() => processHabits(JSON.stringify({ ...doc, habits: [{ ...habit, title: ' ' }] })), { status: 400 })
  assert.throws(() => processHabits(JSON.stringify({ ...doc, habits: [habit, habit] })), /duplicados/)
  assert.throws(() => processHabits(JSON.stringify({ ...doc, completions: [{ ...checkIn, habitId: 9, id: '9:2026-11-21' }] })), /Check-in/)
  assert.throws(() => processHabits(JSON.stringify({ ...doc, completions: [{ ...checkIn, status: 'x' }] })), /Check-in/)
  assert.throws(() => processHabits(JSON.stringify({ ...doc, settings: null })), /Preferências/)
  assert.throws(() => processHabits(JSON.stringify({ ...doc, habits: [{ ...habit, description: 'x'.repeat(360 * 1024) }] })), { status: 413 })
  assert.deepEqual(processHabits(JSON.stringify({ ...doc, user: { verifier: 'x' } })), doc) // conta local antiga não é gravada
})

test('Lambda: conversão para o formato do DynamoDB preserva tipos', () => {
  const value = { a: 'x', n: 1.5, b: true, z: null, l: [1, 'y', { k: false }], skip: undefined }
  const attr = toAttribute(value)
  assert.equal(attr.M.skip, undefined)
  assert.deepEqual(fromAttribute(attr), { a: 'x', n: 1.5, b: true, z: null, l: [1, 'y', { k: false }] })
  assert.throws(() => toAttribute(Infinity), { status: 400 })
})

test('Lambda: erro da AWS na rota /habits vira 500 genérico', async () => {
  const handler = createHandler({ aws: { getHabits: async () => { throw new Error('AccessDenied arn:aws') } }, env: {} })
  const res = await handler(event('GET'))
  assert.equal(res.statusCode, 500)
  assert.doesNotMatch(res.body, /AccessDenied|arn/)
})

// ---------------------------------------------------------------- cliente HTTP
const source = readFileSync(new URL('../src/lib/habitsApi.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const mod = { exports: {} }
vm.runInNewContext(compiled, { exports: mod.exports, URL, JSON })
const client = mod.exports

test('Cliente: endereço /habits derivado do endereço do perfil', () => {
  assert.equal(client.habitsEndpoint('', 'https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/profile'), 'https://api.mateus-pinheiro.feliz.web.ufersa.dev.br/habits')
  assert.equal(client.habitsEndpoint(undefined, 'https://abc.execute-api.us-east-1.amazonaws.com/prod/profile/'), 'https://abc.execute-api.us-east-1.amazonaws.com/prod/habits')
  assert.equal(client.habitsEndpoint('https://x.example/habits/', 'https://y.example/profile'), 'https://x.example/habits')
  assert.equal(client.habitsEndpoint('', 'https://y.example/outra'), null)
  assert.equal(client.habitsEndpoint('', ''), null)
  assert.throws(() => client.habitsEndpoint('http://x.example/habits'), /https/)
})

test('Cliente: GET e PUT com fetch e o token no cabeçalho Authorization', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (init.method === 'PUT') return { ok: true, status: 200, json: async () => ({ updatedAt: 'agora' }) }
    return { ok: true, status: 200, json: async () => ({ data: doc }) }
  }
  const sync = client.createHabitsSync({ endpoint: 'https://api.example/habits', getToken: async () => 'id.token', fetchImpl })
  assert.deepEqual(await sync.load(), doc)
  await sync.save(doc)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, 'id.token')
  assert.equal(calls[1].init.method, 'PUT')
  assert.deepEqual(JSON.parse(calls[1].init.body), doc)

  const opts = { endpoint: 'https://api.example/habits', getToken: async () => 't' }
  assert.equal(await client.fetchHabits({ ...opts, fetchImpl: async () => ({ ok: false, status: 404 }) }), null)
  await assert.rejects(client.fetchHabits({ ...opts, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) }), /sessão expirou/)
  await assert.rejects(client.saveHabits(doc, { ...opts, fetchImpl: async () => { throw new TypeError('Failed to fetch') } }), /Não foi possível conectar/)
})

// ---------------------------------------------------------------- store + nuvem
function fakeCloud(remote = null) {
  const cloud = { remote, saves: [], fail: false, loads: 0 }
  cloud.adapter = {
    load: async () => { cloud.loads++; if (cloud.fail) throw new Error('API fora do ar'); return cloud.remote },
    save: async data => { if (cloud.fail) throw new Error('API fora do ar'); cloud.saves.push(JSON.parse(JSON.stringify(data))); cloud.remote = data },
  }
  return cloud
}
const user = sub => ({ name: 'Pessoa Teste', email: 'teste@example.com', sub })
const input = { title: 'Beber água', description: '', category: 'Saúde', weeklyGoal: 7 }

test('Store: primeiro login envia os hábitos locais para a nuvem e marca o dono', async () => {
  const legacy = { version: 3, user: null, ...doc }
  const { store, data } = app([['streakflow_data', JSON.stringify(legacy)]])
  const cloud = fakeCloud(null)
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-a'))
  assert.equal(store.getState().sync, 'loading')
  assert.throws(() => store.saveHabit(input), /carregando/)
  await wait(10)
  assert.equal(store.getState().sync, 'synced')
  assert.equal(cloud.saves.length, 1)
  assert.deepEqual(cloud.saves[0].habits, [habit])
  assert.equal(cloud.saves[0].user, undefined)
  assert.equal(JSON.parse(data.get('streakflow_data')).owner, 'sub-a')
})

test('Store: dados da nuvem substituem a cópia local e cada alteração é enviada', async () => {
  const { store, data } = app()
  const cloud = fakeCloud(doc)
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-a'))
  await wait(10)
  assert.deepEqual(store.getState().habits, [habit])
  assert.equal(cloud.saves.length, 0)

  store.saveHabit(input)
  store.saveHabit({ ...input, title: 'Correr' })
  assert.equal(store.getState().sync, 'saving')
  await wait(store.SAVE_DELAY_MS + 50)
  assert.equal(cloud.saves.length, 1) // alterações seguidas viram um único envio
  assert.equal(cloud.saves[0].habits.length, 3)
  assert.equal(store.getState().sync, 'synced')
  assert.equal(JSON.parse(data.get('streakflow_data')).habits.length, 3)
})

test('Store: cópia local de outra conta não aparece nem é enviada', async () => {
  const other = { version: 3, user: null, ...doc, owner: 'sub-a' }
  const { store, data } = app([['streakflow_data', JSON.stringify(other)]])
  const cloud = fakeCloud(null)
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-b'))
  assert.equal(store.getState().habits.length, 0)
  await wait(10)
  assert.equal(store.getState().habits.length, 0)
  assert.equal(cloud.saves.length, 0)
  assert.equal(JSON.parse(data.get('streakflow_data')).owner, 'sub-b')
})

test('Store: falha ao carregar bloqueia alterações até a nova tentativa', async () => {
  const { store } = app()
  const cloud = fakeCloud(doc)
  cloud.fail = true
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-a'))
  await wait(10)
  assert.equal(store.getState().sync, 'error')
  assert.match(store.getState().syncError, /fora do ar/)
  assert.throws(() => store.saveHabit(input), /Tentar novamente/)
  cloud.fail = false
  store.setAuthenticatedUser(user('sub-a')) // checkSession publica o mesmo usuário de novo
  await wait(10)
  assert.equal(store.getState().sync, 'synced')
  assert.equal(store.getState().habits.length, 1)
})

test('Store: falha ao salvar mantém a alteração local e tenta de novo', async () => {
  const { store } = app()
  const cloud = fakeCloud(doc)
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-a'))
  await wait(10)
  cloud.fail = true
  store.saveHabit(input)
  await wait(store.SAVE_DELAY_MS + 50)
  assert.equal(store.getState().sync, 'error')
  assert.equal(store.getState().habits.length, 2)
  cloud.fail = false
  store.setAuthenticatedUser(user('sub-a'))
  await wait(50)
  assert.equal(store.getState().sync, 'synced')
  assert.equal(cloud.remote.habits.length, 2)
})

test('Store: logout limpa o estado de sincronização', async () => {
  const { store } = app()
  const cloud = fakeCloud(doc)
  store.configureCloudSync(cloud.adapter)
  store.setAuthenticatedUser(user('sub-a'))
  await wait(10)
  store.setAuthenticatedUser(null)
  assert.equal(store.getState().sync, 'local')
  assert.equal(store.getState().authenticated, false)
})
