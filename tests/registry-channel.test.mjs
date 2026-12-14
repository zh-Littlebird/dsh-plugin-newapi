/**
 * Registry resources `channel` and `token`.
 *
 * Most cases go through `newapi_admin`, because that is how the model reaches
 * the registry. Two things need the registry directly:
 * - `model`/`status` filters are declarative query mappings, but the tool's
 *   parameter list only exposes `keyword`/`group`, so the full mapping can only
 *   be exercised one level down;
 * - a `note` is resource metadata, not part of any tool result.
 */

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { startMock, MOCK_ACCESS, MOCK_API_KEY } from './mock-server.mjs'
import { mountPlugin, call, render } from './helpers.mjs'
import { createRuntime } from '../lib/config.js'
import { createDeps } from '../index.js'
import { callRegistry } from '../lib/registry/core.js'
import { RESOURCES } from '../lib/registry/index.js'

const originalEnv = {
  TEST_NEWAPI_KEY: process.env.TEST_NEWAPI_KEY,
  TEST_NEWAPI_TOKEN: process.env.TEST_NEWAPI_TOKEN,
}

let mock
let dataDir
let tools
let deps

before(async () => {
  mock = await startMock()
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-registry-'))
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
  deps = createDeps({
    runtime: createRuntime({
      baseUrl: mock.baseUrl,
      userId: '1',
      dataDir,
      secretsBackend: 'env',
      apiKeyEnv: 'TEST_NEWAPI_KEY',
      accessTokenEnv: 'TEST_NEWAPI_TOKEN',
      audit: false,
    }),
  })
})

after(async () => {
  await mock?.close()
  await rm(dataDir, { recursive: true, force: true })
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/** Drive one registry action with the same args the tool would forward. */
function callRegistryDirect(resource, action, args = {}) {
  return callRegistry({
    resources: RESOURCES,
    resourceName: resource,
    actionName: action,
    args,
    deps,
    exec: { signal: new AbortController().signal },
  })
}

function requestsFor(method, path) {
  return mock.requests.filter((entry) => entry.method === method && entry.path === path)
}

test('channel.list pages and normalizes the comma-separated model list', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'channel', action: 'list', pageSize: 5 })
  assert.equal(value.count, 1)
  assert.equal(value.total, 1)
  assert.equal(value.page, 1)
  assert.equal(value.pageSize, 5)
  const channel = value.items[0]
  assert.deepEqual(channel.models, ['gpt-4o-mini', 'deepseek-chat'])
  assert.equal(channel.statusLabel, '启用')
  assert.equal(channel.autoBan, true)
  assert.equal(channel.baseUrl, 'https://upstream.example.com')
  // The channel key must never reach the transcript in plaintext.
  assert.ok(!JSON.stringify(value).includes('upstream-secret-key-123456'))
  assert.ok(!render(tools, 'newapi_admin', {}, value).includes('upstream-secret-key-123456'))
  const sent = requestsFor('GET', '/api/channel/').at(-1)
  assert.equal(sent.query.p, '1')
  assert.equal(sent.query.page_size, '5')
})

test('channel.search forwards keyword/group/model/status to /api/channel/search', async () => {
  const value = await callRegistryDirect('channel', 'search', {
    keyword: 'gpt',
    group: 'vip',
    model: 'gpt-4o-mini',
    status: 'enabled',
    page: 2,
    pageSize: 10,
  })
  assert.equal(value.count, 1)
  assert.equal(value.items[0].name, 'openai-gpt')
  const sent = requestsFor('GET', '/api/channel/search').at(-1)
  assert.equal(sent.query.keyword, 'gpt')
  assert.equal(sent.query.group, 'vip')
  assert.equal(sent.query.model, 'gpt-4o-mini')
  assert.equal(sent.query.status, 'enabled')
  assert.equal(sent.query.p, '2')
  assert.equal(sent.query.page_size, '10')
  // Through the tool only the declared parameters survive its schema, which is
  // why the full filter set has to be verified one level down.
  await call(tools, 'newapi_admin', { resource: 'channel', action: 'search', keyword: 'qwen', group: 'default' })
  const viaTool = requestsFor('GET', '/api/channel/search').at(-1)
  assert.equal(viaTool.query.keyword, 'qwen')
  assert.equal(viaTool.query.group, 'default')
})

test('channel.delete needs confirm, then a matching expect, and only then sends DELETE', async () => {
  const base = { resource: 'channel', action: 'delete', id: 1 }
  await assert.rejects(
    () => call(tools, 'newapi_admin', base),
    (error) => error.code === 'CONFIRM_REQUIRED' && /破坏性/.test(error.message),
  )
  await assert.rejects(
    () => call(tools, 'newapi_admin', { ...base, confirm: true }),
    (error) => error.code === 'CONFIRM_REQUIRED' && /expect/.test(error.message),
  )
  await assert.rejects(
    () => call(tools, 'newapi_admin', { ...base, confirm: true, expect: 'other-channel' }),
    (error) => error.code === 'TARGET_MISMATCH' && /openai-main/.test(error.message),
  )
  assert.equal(requestsFor('DELETE', '/api/channel/1').length, 0, 'no DELETE may be sent before the label matches')

  const deleted = await call(tools, 'newapi_admin', { ...base, confirm: true, expect: 'openai-main' })
  assert.equal(deleted.targetLabel, 'openai-main')
  assert.equal(deleted.message, 'deleted')
  assert.equal(requestsFor('DELETE', '/api/channel/1').length, 1)
})

test('channel.key is tier D, so reading a plaintext key needs confirm and expect', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'channel', action: 'key', id: 1 }),
    (error) => error.code === 'CONFIRM_REQUIRED' && /channel\.key/.test(error.message),
  )
  assert.equal(requestsFor('POST', '/api/channel/1/key').length, 0)

  const value = await call(tools, 'newapi_admin', {
    resource: 'channel',
    action: 'key',
    id: 1,
    confirm: true,
    expect: 'openai-main',
  })
  assert.equal(value.targetLabel, 'openai-main')
  assert.equal(value.sent.method, 'POST')
  assert.equal(value.sent.path, '/api/channel/1/key')
  // The plaintext must never land in the tool output: it is delivered through a
  // 0600 file, and only a masked form is returned.
  assert.equal(typeof value.data, 'object')
  assert.equal(value.data.delivered, true)
  assert.ok(value.data.keyFile.endsWith('.txt'), value.data.keyFile)
  assert.equal(value.data.keyMasked.includes('upstream-secret'), false)
  assert.equal(JSON.stringify(value).includes('upstream-secret-key-123456'), false)
  assert.equal(requestsFor('POST', '/api/channel/1/key').length, 1)
})

test('channel.update actually sends the passthrough fields as the request body', async () => {
  const value = await call(tools, 'newapi_admin', {
    resource: 'channel',
    action: 'update',
    fields: { id: 1, name: 'openai-main', priority: 20 },
  })
  assert.equal(value.message, 'updated')
  const sent = requestsFor('PUT', '/api/channel/').at(-1)
  assert.deepEqual(sent.body, { id: 1, name: 'openai-main', priority: 20 })
})

test('token.update maps camelCase fields onto snake_case wire names', async () => {
  const fields = {
    id: 7,
    name: 'renamed',
    status: 2,
    expiredTime: -1,
    remainQuota: 123,
    unlimitedQuota: false,
    modelLimits: 'gpt-4o-mini,deepseek-chat',
    modelLimitsEnabled: true,
    allowIps: '10.0.0.1',
    group: 'vip',
  }
  const value = await call(tools, 'newapi_admin', { resource: 'token', action: 'update', fields })
  assert.equal(value.message, 'updated')
  const sent = requestsFor('PUT', '/api/token/').at(-1)
  assert.deepEqual(sent.body, {
    id: 7,
    name: 'renamed',
    status: 2,
    expired_time: -1,
    remain_quota: 123,
    unlimited_quota: false,
    model_limits: 'gpt-4o-mini,deepseek-chat',
    model_limits_enabled: true,
    allow_ips: '10.0.0.1',
    group: 'vip',
  })
})

test('token.update rejects a field outside the table and lists the allowed ones', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'token', action: 'update', fields: { id: 7, token: 'x' } }),
    (error) => error.code === 'INVALID_ARGS' && /allowed|允许字段/.test(error.message) && /remainQuota/.test(error.message),
  )
})

test('token.list masks the token key', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'token', action: 'list' })
  assert.equal(value.count, 1)
  assert.equal(value.items[0].id, 7)
  assert.equal(value.items[0].statusLabel, '启用')
  assert.notEqual(value.items[0].keyMasked, 'secret-token-value-1234567890')
  assert.ok(!JSON.stringify(value).includes('secret-token-value-1234567890'))
})

test('token.batchDelete keeps ids as a JSON array and stays destructive', async () => {
  const fields = { ids: [7, 8] }
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'token', action: 'batchDelete', fields }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  )
  const value = await call(tools, 'newapi_admin', {
    resource: 'token',
    action: 'batchDelete',
    fields,
    confirm: true,
    // 批量删除没有单条 id 可回读，readBack 仍然要求一个 expect 说明意图。
    expect: 'bulk-cleanup',
  })
  assert.equal(value.message, 'deleted')
  const sent = requestsFor('POST', '/api/token/batch').at(-1)
  assert.deepEqual(sent.body, { ids: [7, 8] })
})

test('channel/token describe exposes the declared tiers, and token has no usage action', async () => {
  const described = await call(tools, 'newapi_admin', { resource: 'channel', action: 'describe' })
  const tiers = Object.fromEntries(described.description.actions.map((action) => [action.name, action.tier]))
  assert.equal(tiers.list, 'R')
  assert.equal(tiers.search, 'R')
  assert.equal(tiers.get, 'R')
  assert.equal(tiers.delete, 'D')
  assert.equal(tiers.batchDelete, 'D')
  assert.equal(tiers.deleteDisabled, 'D')
  assert.equal(tiers.key, 'D')
  assert.equal(tiers.balanceAll, 'S')
  assert.equal(tiers.fetchModelsAll, 'R')
  assert.equal(tiers.testAll, 'R')
  assert.equal(Object.keys(tiers).length, 25)

  const token = await call(tools, 'newapi_admin', { resource: 'token', action: 'describe' })
  assert.deepEqual(
    token.description.actions.map((action) => action.name).sort(),
    ['batchDelete', 'get', 'list', 'search', 'update'],
  )
  // The sk- TokenAuth surface is documented instead of being registered, and
  // the caveat reaches the model through the summary that describe renders.
  assert.match(RESOURCES.token.note, /usage\/token/)
  assert.match(RESOURCES.token.note, /stats|newapi_logs/)
  assert.match(render(tools, 'newapi_admin', { resource: 'token', action: 'describe' }, token), /401/)
})
