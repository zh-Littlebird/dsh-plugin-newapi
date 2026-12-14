/**
 * Documentation-drift guard.
 *
 * The README capability table is generated from the endpoint registry. If a
 * resource or action is added without regenerating the block, this fails — the
 * same class of bug as the README claiming channel CRUD before it existed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { buildCoverageBlock } from '../scripts/gen-coverage.mjs'

const README = resolve(join(import.meta.dirname, '..', 'README.md'))

test('README coverage block matches the endpoint registry', async () => {
  const readme = await readFile(README, 'utf8')
  const expected = buildCoverageBlock()
  assert.ok(
    readme.includes(expected),
    'README 的能力表与注册表不一致：运行 `node scripts/gen-coverage.mjs --write` 更新',
  )
})

test('every registry action is reachable by name through its resource', async () => {
  const { RESOURCES, allActions } = await import('../lib/registry/index.js')
  const rows = allActions()
  assert.ok(rows.length >= 70, `注册表动作数偏少：${rows.length}`)
  for (const row of rows) {
    const action = RESOURCES[row.resource]?.actions?.[row.action]
    assert.ok(action, `${row.id} 在注册表中找不到`)
    assert.ok(['R', 'S', 'D'].includes(action.tier), `${row.id} 的 tier 非法：${String(action.tier)}`)
    assert.ok(['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(action.method), `${row.id} 的 method 非法`)
  }
})

/**
 * New API has legacy state-changing GETs. They are real, so the invariant is
 * not "writes use PUT/DELETE" but "every such GET is a conscious decision,
 * listed here".
 */
const LEGACY_GET_WRITES = new Set(['channel.balanceOne', 'channel.balanceAll'])
/** A read may be a POST when the upstream endpoint demands a body. */
const READ_METHODS = new Set(['GET', 'POST'])

test('read tiers never use a mutating method, and every state-changing GET is listed', async () => {
  const { allActions } = await import('../lib/registry/index.js')
  for (const row of allActions()) {
    if (row.tier === 'R') {
      assert.ok(READ_METHODS.has(row.method), `${row.id} 标为只读却用了 ${row.method}`)
      continue
    }
    if (row.method === 'GET') {
      assert.ok(
        LEGACY_GET_WRITES.has(row.id),
        `${row.id} 是"有副作用的 GET"，需要在这里显式登记后才允许存在`,
      )
    }
  }
})
