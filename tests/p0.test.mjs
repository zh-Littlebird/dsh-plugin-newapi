/**
 * P0 regressions: the behaviours that came out of measuring a live gateway.
 *
 * - `newapi_logs` must never issue an unbounded scan (measured 59s, 15.9M rows).
 * - `newapi_channels.status` is a string on the wire; the numeric row status is
 *   a different encoding.
 * - `newapi_chat` must forward the documented fields and return every choice.
 * - The `other` column carries the diagnosis and must be decoded.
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
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-p0-'))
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

test('newapi_logs applies a one-hour window when no range is given', async () => {
  const value = await call(tools, 'newapi_logs', { pageSize: 2 })
  assert.equal(value.windowSource, 'default')
  assert.equal(value.windowSeconds, 3600)
  const sent = mock.requests.filter((entry) => entry.path === '/api/log/').at(-1)
  assert.ok(Number(sent.query.start_timestamp) > 0, 'start_timestamp must be sent')
  assert.ok(Number(sent.query.end_timestamp) > Number(sent.query.start_timestamp))
  assert.match(render(tools, 'newapi_logs', {}, value), /默认最近 1 小时/)
})

test('newapi_logs rejects a wide unfiltered range unless confirmed', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_logs', { startTime: '2026-01-01T00:00:00Z', endTime: '2026-02-01T00:00:00Z' }),
    (error) => error.code === 'INVALID_ARGS' && /全表扫描/.test(error.hint),
  )
  // A narrowing filter makes the same range acceptable.
  const value = await call(tools, 'newapi_logs', {
    startTime: '2026-01-01T00:00:00Z',
    endTime: '2026-01-02T00:00:00Z',
    modelName: 'gpt-4o-mini',
  })
  assert.equal(value.windowSource, 'explicit')
})

test('newapi_logs decodes the other column into diagnostics', async () => {
  const value = await call(tools, 'newapi_logs', { pageSize: 2 })
  const item = value.items[0]
  assert.equal(item.channelName, 'openai-main')
  assert.equal(item.useTime, 3)
  assert.equal(item.isStream, true)
  assert.equal(item.diagnostics.returnedModel, 'gpt-4o-mini-2024')
  assert.equal(item.diagnostics.frtMs, 321)
  assert.equal(item.diagnostics.cacheTokens, 128)
  assert.equal(item.diagnostics.streamStatus, 'ok')
  assert.equal(item.diagnostics.billingMode, 'ratio')
  assert.equal(item.diagnostics.routing.length, 2)
  assert.equal(item.diagnostics.routing[1].action, 'success')
  const text = render(tools, 'newapi_logs', {}, value)
  assert.match(text, /returned=gpt-4o-mini-2024/)
  assert.match(text, /frt=321ms/)
  // The second mock row has no `other`; it must degrade to null, not throw.
  assert.equal(value.items[1].diagnostics, null)
})

test('newapi_channels sends status as a string and forwards tag/group/model', async () => {
  const listed = await call(tools, 'newapi_channels', { status: 'disabled', tag: 'prod', tagMode: true })
  // `status=disabled` selects auto-disabled rows, whose numeric status is 3.
  assert.equal(listed.count, 1)
  assert.equal(listed.channels[0].status, 3)
  assert.equal(listed.channels[0].statusLabel, '自动禁用')
  const listRequest = mock.requests.filter((entry) => entry.path === '/api/channel/').at(-1)
  assert.equal(listRequest.query.status, 'disabled')
  assert.equal(listRequest.query.tag, 'prod')
  assert.equal(listRequest.query.tag_mode, 'true')

  const searched = await call(tools, 'newapi_channels', { keyword: 'test', group: 'premium', model: 'qwen' })
  assert.equal(searched.count, 1)
  const searchRequest = mock.requests.filter((entry) => entry.path === '/api/channel/search').at(-1)
  assert.equal(searchRequest.query.keyword, 'test')
  assert.equal(searchRequest.query.group, 'premium')
  assert.equal(searchRequest.query.model, 'qwen')
})

test('newapi_chat forwards the documented fields and returns every choice', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'hi' }],
    maxCompletionTokens: 256,
    logitBias: { '50256': -100 },
    streamOptions: { include_usage: true },
    modalities: ['text'],
    audio: { voice: 'alloy', format: 'wav' },
    n: 2,
  })
  const sent = mock.requests.filter((entry) => entry.path === '/v1/chat/completions').at(-1)
  assert.equal(sent.body.max_completion_tokens, 256)
  assert.deepEqual(sent.body.logit_bias, { '50256': -100 })
  assert.deepEqual(sent.body.stream_options, { include_usage: true })
  assert.deepEqual(sent.body.modalities, ['text'])
  assert.deepEqual(sent.body.audio, { voice: 'alloy', format: 'wav' })
  assert.equal(sent.body.n, 2)

  assert.equal(value.choices.length, 2)
  assert.equal(value.content, '你好，这是 mock 回复。')
  assert.equal(value.choices[1].content, '候选 1')
  assert.match(render(tools, 'newapi_chat', {}, value), /候选 2 个/)
})

test('a single-choice response still exposes one entry in choices', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(value.choices.length, 1)
  assert.equal(value.choices[0].index, 0)
  assert.equal(value.choices[0].finishReason, 'stop')
})
