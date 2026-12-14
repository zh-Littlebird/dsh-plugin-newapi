/**
 * `newapi_chat` multi-format support: chat / responses / claude / gemini /
 * completions. Each format has its own wire shape and normalizer, so the test
 * asserts both what went out and what came back.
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
  dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-formats-'))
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

const lastRequest = (path) => mock.requests.filter((entry) => entry.path === path).at(-1)

test('format=claude posts to /v1/messages with the Anthropic auth style', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'claude-mock',
    format: 'claude',
    system: '你是助手',
    messages: [
      { role: 'system', content: '会被过滤' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
      { role: 'user', content: '继续' },
    ],
  })
  const sent = lastRequest('/v1/messages')
  assert.ok(sent, 'must hit /v1/messages')
  assert.equal(sent.headers['x-api-key'], MOCK_API_KEY)
  assert.equal(sent.headers['anthropic-version'], '2023-06-01')
  assert.equal(sent.headers.authorization, undefined)
  assert.equal(sent.body.system, '你是助手')
  // The system message must not be forwarded as a conversation turn.
  assert.equal(sent.body.messages.length, 3)
  assert.equal(sent.body.max_tokens, 1024)

  assert.equal(value.format, 'claude')
  assert.equal(value.content, '来自 Claude 原生的回复')
  assert.equal(value.reasoning, '先想一想')
  assert.equal(value.finishReason, 'end_turn')
  assert.equal(value.usage.promptTokens, 7)
  assert.equal(value.toolCalls.length, 1)
  assert.equal(value.toolCalls[0].name, 'read_file')
  assert.deepEqual(JSON.parse(value.toolCalls[0].arguments), { path: 'a.txt' })
  assert.match(render(tools, 'newapi_chat', {}, value), /format=claude/)
})

test('format=responses sends a string input for a single user turn', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'gpt-mock',
    format: 'responses',
    maxTokens: 64,
    messages: [{ role: 'user', content: '你好' }],
  })
  const sent = lastRequest('/v1/responses')
  assert.equal(sent.body.input, '你好')
  assert.equal(sent.body.max_output_tokens, 64)
  assert.equal(value.content, '来自 Responses 的回复')
  assert.equal(value.usage.totalTokens, 14)
  assert.equal(value.finishReason, 'completed')
})

test('format=completions accepts a bare prompt', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'gpt-mock',
    format: 'completions',
    prompt: '补全一下',
  })
  const sent = lastRequest('/v1/completions')
  assert.equal(sent.body.prompt, '补全一下')
  assert.equal(value.content, '来自传统补全的回复')
  assert.equal(value.choices.length, 1)
  assert.equal(value.choices[0].finishReason, 'stop')
})

test('format=gemini posts to the :generateContent path and folds generationConfig', async () => {
  const value = await call(tools, 'newapi_chat', {
    model: 'gemini-mock',
    format: 'gemini',
    system: '简短回答',
    maxTokens: 32,
    temperature: 0.2,
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
      { role: 'user', content: '继续' },
    ],
  })
  const sent = mock.requests.filter((entry) => entry.path.endsWith(':generateContent')).at(-1)
  assert.ok(sent, 'must hit the generateContent path')
  assert.equal(sent.path, '/v1beta/models/gemini-mock:generateContent')
  assert.equal(sent.headers['x-goog-api-key'], MOCK_API_KEY)
  assert.equal(sent.body.systemInstruction.parts[0].text, '简短回答')
  assert.deepEqual(sent.body.generationConfig, { maxOutputTokens: 32, temperature: 0.2 })
  assert.deepEqual(
    sent.body.contents.map((entry) => entry.role),
    ['user', 'model', 'user'],
  )
  assert.equal(value.content, '来自 Gemini 原生的回复')
  assert.equal(value.usage.promptTokens, 4)
})

test('an unknown format and a missing message body fail with guidance', async () => {
  await assert.rejects(
    () => call(tools, 'newapi_chat', { model: 'm', format: 'no-such', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'INVALID_ARGS' && /format/.test(error.message),
  )
  await assert.rejects(
    () => call(tools, 'newapi_chat', { model: 'm', format: 'claude' }),
    (error) => error.code === 'INVALID_ARGS' && /messages/.test(error.message),
  )
})
