/**
 * Registry tool (`newapi_admin`): discovery, validation, tiers and dryRun.
 */

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { startMock, MOCK_ACCESS, MOCK_API_KEY } from './mock-server.mjs'
import { mountPlugin, call, render } from './helpers.mjs'

const originalEnv = {
  TEST_NEWAPI_KEY: process.env.TEST_NEWAPI_KEY,
  TEST_NEWAPI_TOKEN: process.env.TEST_NEWAPI_TOKEN,
}

let mock
let dataDir
let tools

before(async () => {
  mock = await startMock()
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-admin-'))
  process.env.TEST_NEWAPI_KEY = MOCK_API_KEY
  process.env.TEST_NEWAPI_TOKEN = MOCK_ACCESS
  tools = mountPlugin({
    baseUrl: mock.baseUrl,
    userId: '1',
    dataDir,
    secretsBackend: 'env',
    apiKeyEnv: 'TEST_NEWAPI_KEY',
    accessTokenEnv: 'TEST_NEWAPI_TOKEN',
    audit: false,
  }).tools
})

after(async () => {
  await mock?.close()
  await rm(dataDir, { recursive: true, force: true })
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('describe exposes actions, tiers and the field table', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'user', action: 'describe' })
  assert.equal(value.action, 'describe')
  const text = render(tools, 'newapi_admin', {}, value)
  assert.match(text, /资源 user/)
  assert.match(text, /create/)
  assert.match(text, /username\*/)
  assert.match(text, /delete\s+D/)
  const create = value.description.actions.find((entry) => entry.name === 'create')
  assert.equal(create.tier, 'S')
  const username = create.fields.find((field) => field.name === 'username')
  assert.equal(username.required, true)
  assert.equal(username.type, 'string')
})

test('an unknown resource or action fails with the available list', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'nope', action: 'list' }),
    (error) => error.code === 'INVALID_ARGS' && /可选资源/.test(error.hint) && /user/.test(error.hint),
  )
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'user', action: 'frobnicate' }),
    (error) => error.code === 'INVALID_ARGS' && /可用动作/.test(error.hint),
  )
})

test('an unknown field is rejected and lists the allowed ones', async () => {
  await assert.rejects(
    () =>
      call(tools, 'newapi_admin', {
        resource: 'user',
        action: 'create',
        fields: { username: 'bob', password: 'x', nickname: 'typo' },
      }),
    (error) =>
      error.code === 'INVALID_ARGS' &&
      /nickname/.test(error.message) &&
      /username/.test(error.message) &&
      /describe/.test(error.hint),
  )
})

test('list pages users and normalizes the view', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'user', action: 'list', pageSize: 5 })
  assert.equal(value.count, 1)
  assert.equal(value.total, 1)
  assert.equal(value.items[0].username, 'demo')
  assert.equal(value.items[0].roleLabel, 'Root')
  const sent = mock.requests.filter((entry) => entry.path === '/api/user/').at(-1)
  assert.equal(sent.query.p, '1')
  assert.equal(sent.query.page_size, '5')
})

test('model list normalizes both endpoint shapes', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'model', action: 'list' })
  assert.equal(value.count, 2)
  const [first, second] = value.items
  assert.deepEqual(first.supportedEndpoints, ['openai'])
  assert.deepEqual(first.boundChannels, ['gpustack_test#1'])
  // The second row stores a JSON string instead of an array.
  assert.deepEqual(second.supportedEndpoints, ['openai', 'anthropic'])
})

test('stats folds hourly rows into totals, per-day and per-model', async () => {
  const value = await call(tools, 'newapi_admin', {
    resource: 'stats',
    action: 'dataAll',
    startTimestamp: 1794614400,
    endTimestamp: 1794700800,
  })
  const summary = value.data
  assert.equal(summary.rows, 3)
  assert.equal(summary.totals.tokenUsed, 550)
  assert.equal(summary.totals.count, 6)
  assert.equal(summary.totals.quota, 55)
  assert.equal(summary.modelCount, 2)
  // deepseek-chat has the largest token count, so it sorts first.
  assert.equal(summary.byModel[0].modelName, 'deepseek-chat')
  const sent = mock.requests.filter((entry) => entry.path === '/api/data/').at(-1)
  assert.equal(sent.query.start_timestamp, '1794614400')
  assert.equal(sent.query.end_timestamp, '1794700800')
})

test('stats defaults to a bounded 24h window', async () => {
  await call(tools, 'newapi_admin', { resource: 'stats', action: 'dataAll' })
  const sent = mock.requests.filter((entry) => entry.path === '/api/data/').at(-1)
  const span = Number(sent.query.end_timestamp) - Number(sent.query.start_timestamp)
  assert.equal(span, 86_400)
})

test('option.update rejects a key the instance does not have, without writing', async () => {
  const before = mock.requests.filter((entry) => entry.method === 'PUT' && entry.path === '/api/option/').length
  await assert.rejects(
    () =>
      call(tools, 'newapi_admin', {
        resource: 'option',
        action: 'update',
        confirm: true,
        fields: { key: 'NotARealKey', value: '1' },
      }),
    (error) => error.code === 'INVALID_ARGS' && /配置键不存在/.test(error.message) && /GroupRatio/.test(error.hint),
  )
  const after = mock.requests.filter((entry) => entry.method === 'PUT' && entry.path === '/api/option/').length
  assert.equal(after, before, 'no PUT may be sent when the key is rejected')
})

test('option.update writes a known key once confirmed, dryRun does not write', async () => {
  const dry = await call(tools, 'newapi_admin', {
    resource: 'option',
    action: 'update',
    dryRun: true,
    fields: { key: 'GroupRatio', value: '{"default":1}' },
  })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.sent.method, 'PUT')
  assert.deepEqual(dry.sent.body, { key: 'GroupRatio', value: '{"default":1}' })
  assert.equal(mock.requests.filter((entry) => entry.method === 'PUT' && entry.path === '/api/option/').length, 0)

  const written = await call(tools, 'newapi_admin', {
    resource: 'option',
    action: 'update',
    confirm: true,
    fields: { key: 'GroupRatio', value: '{"default":1}' },
  })
  assert.equal(written.dryRun, false)
  assert.equal(written.message, 'updated')
})

test('destructive actions need confirm, then expect, then a matching read-back', async () => {
  const base = { resource: 'user', action: 'delete', id: 9 }
  await assert.rejects(
    () => call(tools, 'newapi_admin', base),
    (error) => error.code === 'CONFIRM_REQUIRED' && /破坏性/.test(error.message),
  )
  await assert.rejects(
    () => call(tools, 'newapi_admin', { ...base, confirm: true }),
    (error) => error.code === 'CONFIRM_REQUIRED' && /expect/.test(error.message),
  )
  await assert.rejects(
    () => call(tools, 'newapi_admin', { ...base, confirm: true, expect: 'bob' }),
    (error) => error.code === 'TARGET_MISMATCH' && /alice/.test(error.message),
  )
  const deleted = await call(tools, 'newapi_admin', { ...base, confirm: true, expect: 'alice' })
  assert.equal(deleted.targetLabel, 'alice')
  assert.equal(deleted.message, 'deleted')
})

test('dryRun on a destructive action skips confirm but still reads the target', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'user', action: 'delete', id: 9, dryRun: true })
  assert.equal(value.dryRun, true)
  assert.equal(value.targetLabel, 'alice')
  assert.equal(value.sent.method, 'DELETE')
  assert.equal(value.sent.path, '/api/user/9')
})
