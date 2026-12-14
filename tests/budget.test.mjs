/**
 * Prompt-budget guard.
 *
 * Tool definitions are paid on every turn whether or not the gateway is used,
 * so the surface has to stay bounded while coverage grows. Coverage grows
 * through the endpoint registry (data), not by adding tools (prompt cost).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { mountPlugin } from './helpers.mjs'

/**
 * ~18 KiB of definition text is roughly 5k tokens, which is the ceiling this
 * plugin accepts for always-on context. Coverage beyond that must come from
 * the endpoint registry, not from new tool definitions.
 */
const TOTAL_BYTES_BUDGET = 18 * 1024
/**
 * A single tool this large is doing too much or repeating itself. `newapi_chat`
 * is the widest by design (5 wire formats, ~18 parameters), so the per-tool cap
 * is 4 KiB inside an 18 KiB total — one tool may be big, but no tool may eat
 * the whole budget.
 */
const PER_TOOL_BYTES_BUDGET = 4 * 1024
/** Nine gateway tools plus the site tool. */
const EXPECTED_TOOLS = 10

test('tool definition payload stays inside the prompt budget', async () => {
  const dataDir = await mkdtemp(join(import.meta.dirname, '.tmp-budget-'))
  try {
    const { tools } = mountPlugin({
      baseUrl: 'http://127.0.0.1:1',
      secretsBackend: 'none',
      dataDir,
      audit: false,
    })
    const rows = []
    for (const definition of tools.values()) {
      const payload = JSON.stringify({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      })
      rows.push({ name: definition.name, bytes: Buffer.byteLength(payload, 'utf8') })
    }
    rows.sort((left, right) => right.bytes - left.bytes)
    const total = rows.reduce((sum, row) => sum + row.bytes, 0)
    const detail = rows.map((row) => `${row.name}=${row.bytes}`).join(' ')

    assert.equal(rows.length, EXPECTED_TOOLS, `已注册工具数应为 ${EXPECTED_TOOLS}，实际 ${rows.length}：${detail}`)
    for (const row of rows) {
      assert.ok(
        row.bytes <= PER_TOOL_BYTES_BUDGET,
        `${row.name} 定义 ${row.bytes} 字节，超过单工具上限 ${PER_TOOL_BYTES_BUDGET}：${detail}`,
      )
    }
    assert.ok(total <= TOTAL_BYTES_BUDGET, `工具定义合计 ${total} 字节，超过预算 ${TOTAL_BYTES_BUDGET}：${detail}`)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
