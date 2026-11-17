import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { createHandler, processPhoto, processProfile, detectType, readDimensions, MAX_BYTES } from '../aws/lambda/streakflow-profile/index.mjs'

// Imagens reais de 3 × 2 pixels.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4XmM8wcXFAAZMEIqBgQEAEHIA4I25BfcAAAAASUVORK5CYII='
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAMDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDgqKKK8M/VD//Z'
const WEBP = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoDAAIAAUAmJaACdLoB+AADsAD+9hNf/izkYjs83/4E78Cd+BO/8AAAAAA='
const WEBP_LOSSLESS = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAdQhSJXof+BiOh/AAA='

test('Lambda identifica o formato real e lê as dimensões de PNG, JPEG e WebP', () => {
  for (const [b64, type] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp'], [WEBP_LOSSLESS, 'image/webp']]) {
    const buf = Buffer.from(b64, 'base64')
    assert.equal(detectType(buf), type)
    assert.deepEqual(readDimensions(buf, type), { width: 3, height: 2 })
  }
  assert.equal(detectType(Buffer.from('GIF89a......')), null)
})

test('Lambda valida foto e dados cadastrais antes de gravar', () => {
  assert.throws(() => processPhoto({ contentType: 'image/gif', data: PNG }), { status: 415 })
  assert.throws(() => processPhoto({ contentType: 'image/jpeg', data: PNG }), { status: 415 })
  assert.throws(() => processPhoto({ contentType: 'image/png', data: '%%%' }), { status: 400 })
  assert.throws(() => processPhoto({ contentType: 'image/png', data: Buffer.alloc(MAX_BYTES + 10).toString('base64') }), { status: 413 })
  assert.equal(processPhoto({ fileName: 'minha foto<script>.png', contentType: 'image/png', data: `data:image/png;base64,${PNG}` }).fileName, 'minha fotoscript.png')

  assert.throws(() => processProfile('nada'), { status: 400 })
  assert.throws(() => processProfile(JSON.stringify({ name: 'A' })), { status: 400 })
  assert.throws(() => processProfile(JSON.stringify({ name: 'Mateus', phone: 'abc' })), { status: 400 })
  assert.throws(() => processProfile(JSON.stringify({ name: 'Mateus', bio: 'x'.repeat(281) })), { status: 400 })
  const ok = processProfile(JSON.stringify({ name: '  Mateus   Pinheiro ', phone: '(84) 99999-9999', city: 'Pau dos Ferros', bio: 'Foco em leitura.' }))
  assert.deepEqual({ ...ok, photo: ok.photo }, { name: 'Mateus Pinheiro', phone: '(84) 99999-9999', city: 'Pau dos Ferros', bio: 'Foco em leitura.', photo: null })
})

function memoryAws() {
  const objects = new Map(), items = new Map()
  return {
    objects, items,
    async putObject(key, buf, contentType) { objects.set(key, { buf, contentType }) },
    async getObject(key) { return objects.get(key).buf },
    async deleteObject(key) { objects.delete(key) },
    async getItem(id) { return items.get(id) ?? null },
    async putItem(item) { items.set(item.userId, { ...item }) },
  }
}
const event = (method, extra = {}) => ({
  httpMethod: method,
  headers: { origin: 'https://mateus-pinheiro.feliz.web.ufersa.dev.br' },
  requestContext: { authorizer: { claims: { sub: 'user-1', email: 'mateus@example.com' } } },
  ...extra,
})

test('PUT grava dados no DynamoDB e a foto no S3; GET devolve dados e foto', async () => {
  const aws = memoryAws()
  const handler = createHandler({ aws, env: { ALLOWED_ORIGINS: 'http://localhost:5173,https://mateus-pinheiro.feliz.web.ufersa.dev.br' }, now: () => new Date('2026-11-16T12:00:00Z') })
  assert.equal((await handler(event('GET'))).statusCode, 404)

  const put = await handler(event('PUT', { body: JSON.stringify({ name: 'Mateus Pinheiro', phone: '(84) 99999-9999', city: 'Pau dos Ferros', bio: 'Leitura diária.', photo: { fileName: 'eu.png', contentType: 'image/png', data: PNG } }) }))
  assert.equal(put.statusCode, 200)
  assert.equal(put.headers['Access-Control-Allow-Origin'], 'https://mateus-pinheiro.feliz.web.ufersa.dev.br')
  assert.deepEqual(JSON.parse(put.body).profile, { name: 'Mateus Pinheiro', email: 'mateus@example.com', phone: '(84) 99999-9999', city: 'Pau dos Ferros', bio: 'Leitura diária.', hasPhoto: true, photoUpdatedAt: '2026-11-16T12:00:00.000Z', updatedAt: '2026-11-16T12:00:00.000Z' })
  assert.ok(aws.objects.has('avatars/user-1.png'))
  assert.equal(aws.items.get('user-1').imageKey, 'avatars/user-1.png')

  const get = JSON.parse((await handler(event('GET'))).body)
  assert.equal(get.photo.data, PNG)
  assert.equal(get.profile.city, 'Pau dos Ferros')

  // Alterar só os dados mantém a foto; trocar o formato apaga a foto antiga.
  await handler(event('PUT', { body: JSON.stringify({ name: 'Mateus G. Pinheiro' }) }))
  assert.equal(aws.items.get('user-1').imageKey, 'avatars/user-1.png')
  assert.equal(aws.items.get('user-1').name, 'Mateus G. Pinheiro')
  await handler(event('PUT', { body: JSON.stringify({ name: 'Mateus', photo: { contentType: 'image/jpeg', data: JPEG } }) }))
  assert.deepEqual([...aws.objects.keys()], ['avatars/user-1.jpg'])
})

test('Sem usuário autenticado pelo autorizador Cognito a Lambda responde 401 e não acessa a AWS', async () => {
  const handler = createHandler({ aws: { getItem: () => assert.fail('não deveria acessar') }, env: {} })
  assert.equal((await handler({ httpMethod: 'GET', headers: {}, requestContext: {} })).statusCode, 401)
  assert.equal((await handler({ httpMethod: 'OPTIONS', headers: {} })).statusCode, 204)
})

test('Erro da AWS vira 500 genérico, sem expor detalhes', async () => {
  const handler = createHandler({ aws: { getItem: async () => { throw new Error('AccessDenied: arn...') } }, env: {} })
  const res = await handler(event('GET'))
  assert.equal(res.statusCode, 500)
  assert.doesNotMatch(res.body, /AccessDenied|arn/)
})

// ---------------------------------------------------------------- frontend
const source = readFileSync(new URL('../src/lib/profilePhoto.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const mod = { exports: {} }
vm.runInNewContext(compiled, { exports: mod.exports, URL, JSON })
const client = mod.exports

test('Frontend valida arquivo, dados e endereço da API antes de enviar', () => {
  assert.equal(client.validateImageFile({ type: 'image/png', size: 1000 }), null)
  assert.match(client.validateImageFile({ type: 'image/gif', size: 1000 }), /JPEG, PNG ou WebP/)
  assert.match(client.validateImageFile({ type: 'image/png', size: client.PROFILE_SOURCE_MAX_BYTES + 1 }), /10 MB/)
  assert.equal(client.validateProfileInput({ name: 'Mateus', phone: '', city: '', bio: '' }), null)
  assert.match(client.validateProfileInput({ name: 'M', phone: '', city: '', bio: '' }), /nome/)
  assert.match(client.validateProfileInput({ name: 'Mateus', phone: 'abc', city: '', bio: '' }), /Telefone/)
  assert.equal(client.profileEndpoint(''), null)
  assert.equal(client.profileEndpoint('https://abc.execute-api.us-east-1.amazonaws.com/prod/profile/'), 'https://abc.execute-api.us-east-1.amazonaws.com/prod/profile')
  assert.throws(() => client.profileEndpoint('http://abc.execute-api.us-east-1.amazonaws.com/prod/profile'), /https/)
})

test('Frontend envia PUT e lê GET com fetch e o token no cabeçalho Authorization', async () => {
  const calls = []
  const profile = { name: 'Mateus', email: 'm@x', phone: '', city: '', bio: '', hasPhoto: true, updatedAt: 'x' }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (init.method === 'PUT') return { ok: true, status: 200, json: async () => ({ profile }) }
    return { ok: true, status: 200, json: async () => ({ profile, photo: { contentType: 'image/jpeg', data: JPEG } }) }
  }
  const opts = { endpoint: 'https://api.example/prod/profile', token: 'id.token.jwt', fetchImpl }
  const input = { name: 'Mateus', phone: '', city: '', bio: '' }
  const photo = { fileName: 'eu.jpg', contentType: 'image/jpeg', data: JPEG }
  assert.equal((await client.saveUserProfile(input, photo, opts)).name, 'Mateus')
  const data = await client.fetchUserProfile(opts)
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(calls[0].init.headers.Authorization, 'id.token.jwt')
  assert.deepEqual(JSON.parse(calls[0].init.body), { ...input, photo })
  assert.equal(calls[1].init.method, 'GET')
  assert.equal(data.photo, `data:image/jpeg;base64,${JPEG}`)

  assert.equal(await client.fetchUserProfile({ ...opts, fetchImpl: async () => ({ ok: false, status: 404 }) }), null)
  await assert.rejects(client.fetchUserProfile({ ...opts, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) }), /sessão expirou/)
})
