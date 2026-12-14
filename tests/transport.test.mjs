/**
 * Transport behaviour that the audit and the live gateway both depend on:
 * refused redirects must be reported as redirects, and the TokenAuth surface
 * (`sk-` key on `/api/*`) must be reachable.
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
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-transport-'))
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
    debug: false,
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

test('a 301 is reported as REDIRECT_REFUSED and names the real target', async () => {
  const value = await call(tools, 'newapi_raw', {
    api: 'management',
    method: 'GET',
    path: '/api/usage/token',
  })
  assert.equal(value.ok, false)
  assert.equal(value.error.code, 'REDIRECT_REFUSED')
  assert.equal(value.status, 301)
  assert.match(value.error.message, /301/)
  // The hint must point at the canonical path instead of blaming the network.
  assert.match(value.error.hint, /\/api\/usage\/token\//)
  assert.match(value.error.hint, /尾斜杠/)
})

test('api:"token" reaches the TokenAuth surface with the sk- key', async () => {
  const usage = await call(tools, 'newapi_raw', {
    api: 'token',
    method: 'GET',
    path: '/api/usage/token/',
  })
  assert.equal(usage.ok, true)
  assert.equal(usage.api, 'token')
  assert.equal(usage.data.total_used, 1234)
  // The sk- key was used; the management access token must not appear.
  const last = mock.requests.at(-1)
  assert.equal(last.headers.authorization, `Bearer ${MOCK_API_KEY}`)
  assert.equal(last.headers['new-api-user'], undefined)

  const logs = await call(tools, 'newapi_raw', { api: 'token', method: 'GET', path: '/api/log/token' })
  assert.equal(logs.ok, true)
})

test('the management token gets a hint that points at api:"token"', async () => {
  const value = await call(tools, 'newapi_raw', {
    api: 'management',
    method: 'GET',
    path: '/api/log/token',
  })
  assert.equal(value.ok, false)
  assert.equal(value.error.code, 'HTTP_401')
  assert.equal(value.error.status, 401)
  assert.ok(value.error.hint.includes('api:"token"'), value.error.hint)
})
