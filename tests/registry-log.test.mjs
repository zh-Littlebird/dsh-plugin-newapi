/**
 * `log` resource in the endpoint registry.
 *
 * The two behaviours that matter: a default one-hour window (an unfiltered scan
 * measured ~60s on a live gateway) and a hard requirement that deleting
 * historical logs carries an explicit window.
 */

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { startMock, MOCK_ACCESS, MOCK_API_KEY } from './mock-server.mjs'
import { mountPlugin, call } from './helpers.mjs'

const originalEnv = {
  TEST_NEWAPI_KEY: process.env.TEST_NEWAPI_KEY,
  TEST_NEWAPI_TOKEN: process.env.TEST_NEWAPI_TOKEN,
}

let mock
let dataDir
let tools

before(async () => {
  mock = await startMock()
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-log-'))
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

test('log.list defaults to a one-hour window and pages the rows', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'log', action: 'list', pageSize: 2 })
  const sent = mock.requests.filter((entry) => entry.path === '/api/log/').at(-1)
  const span = Number(sent.query.end_timestamp) - Number(sent.query.start_timestamp)
  assert.equal(span, 3600)
  assert.equal(value.count, 2)
  assert.equal(value.items[0].modelName, 'gpt-4o-mini')
  assert.equal(value.items[0].channelName, 'openai-main')
})

test('log.self returns personal logs', async () => {
  const value = await call(tools, 'newapi_admin', { resource: 'log', action: 'self' })
  assert.equal(value.count, 1)
  assert.equal(value.items[0].username, 'root')
})

test('log.delete refuses to run without an explicit window', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_admin', { resource: 'log', action: 'delete', confirm: true }),
    (error) => error.code === 'INVALID_ARGS' && /时间窗/.test(error.message),
  )
  assert.equal(mock.requests.filter((entry) => entry.method === 'DELETE' && entry.path === '/api/log/').length, 0)
})

test('log.delete needs confirmation and then sends the bounded request', async () => {
  const base = {
    resource: 'log',
    action: 'delete',
    startTimestamp: '2026-11-01T00:00:00Z',
    endTimestamp: '2026-11-02T00:00:00Z',
  }
  await assert.rejects(
    () => call(tools, 'newapi_admin', base),
    (error) => error.code === 'CONFIRM_REQUIRED',
  )
  const done = await call(tools, 'newapi_admin', { ...base, confirm: true })
  assert.equal(done.message, 'logs deleted')
  const sent = mock.requests.filter((entry) => entry.method === 'DELETE' && entry.path === '/api/log/').at(-1)
  assert.equal(sent.query.start_timestamp, '1793491200')
  assert.equal(sent.query.end_timestamp, '1793577600')
})
