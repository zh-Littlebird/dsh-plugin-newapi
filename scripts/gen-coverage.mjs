#!/usr/bin/env node
/**
 * Generate the capability table from the endpoint registry.
 *
 * README used to describe capabilities by hand and drifted from the code (it
 * claimed channel create/update/delete long before they existed). Generating
 * the table from the single source of truth makes that class of bug impossible.
 *
 * Usage:
 *   node scripts/gen-coverage.mjs            # print the markdown table
 *   node scripts/gen-coverage.mjs --check    # exit 1 when README is stale
 *   node scripts/gen-coverage.mjs --write    # rewrite the block inside README.md
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { RESOURCES, allActions } from '../lib/registry/index.js'

const START = '<!-- coverage:start -->'
const END = '<!-- coverage:end -->'
const README = resolve(join(import.meta.dirname, '..', 'README.md'))

/** Tools that call endpoints outside the registry, described by hand. */
const STATIC_ROWS = [
  {
    family: '站点',
    entry: '`newapi_site`：show / set / test / quota',
    gap: '公告 / 定价 / 初始化等只读端点',
  },
  {
    family: 'AI 模型列表',
    entry: '`newapi_models`：openai / anthropic / gemini',
    gap: '单模型查询',
  },
  {
    family: '对话',
    entry: '`newapi_chat`：chat / responses / claude / gemini / completions（`n>1` 返回全部 choices）',
    gap: '流式聚合只对 format=chat',
  },
  {
    family: '向量',
    entry: '`newapi_embed`',
    gap: 'Gemini 老式 `/v1/engines/{m}/embeddings`',
  },
  {
    family: '渠道',
    entry: '`newapi_channels`：list / test（全量动作走 `newapi_admin`）',
    gap: '专用工具不含写动作；用 `newapi_admin`',
  },
  {
    family: '令牌',
    entry: '`newapi_tokens`：list / create / delete（get/update/batchDelete 走 `newapi_admin`）',
    gap: '`/api/usage/token/` 属 sk- 认证面，管理令牌调不到',
  },
  {
    family: '日志',
    entry: '`newapi_logs`：默认 1 小时窗、解码 `other`、附带 quota-RPM-TPM',
    gap: 'self / search / 删除',
  },
  {
    family: '系统设置',
    entry: '`newapi_options`：只读（写走 `newapi_admin` resource=`option`）',
    gap: '—',
  },
  {
    family: '音频 · 图片 · 视频 · 实时语音',
    entry: '—',
    gap: 'multipart / 二进制 / WebSocket，`newapi_raw` 也不支持',
  },
]

function tierLabel(tier) {
  if (tier === 'R') return '只读'
  if (tier === 'S') return '可逆写'
  if (tier === 'D') return '破坏性'
  return String(tier)
}

function buildTable() {  const lines = []
  lines.push('### 注册表覆盖（`newapi_admin`，由 `scripts/gen-coverage.mjs` 生成）')
  lines.push('')
  lines.push('| 资源 | 动作数 | 只读 | 可逆写 | 破坏性 | 代表性动作 |')
  lines.push('|---|---:|---:|---:|---:|---|')
  for (const [name, resource] of Object.entries(RESOURCES)) {
    const actions = Object.values(resource.actions)
    const count = (tier) => actions.filter((action) => action.tier === tier).length
    const sample = Object.entries(resource.actions)
      .slice(0, 5)
      .map(([actionName]) => actionName)
      .join(' / ')
    lines.push(
      `| ${resource.title}（\`${name}\`） | ${actions.length} | ${count('R')} | ${count('S')} | ${count('D')} | ${sample}${actions.length > 5 ? ' …' : ''} |`,
    )
  }
  const total = allActions().length
  lines.push(`| **合计** | **${total}** |  |  |  |  |`)
  lines.push('')

  lines.push('### 专用工具（不在注册表内）')
  lines.push('')
  lines.push('| 资源族 | typed 入口 | 缺口 |')
  lines.push('|---|---|---|')
  for (const row of STATIC_ROWS) lines.push(`| ${row.family} | ${row.entry} | ${row.gap} |`)
  lines.push('')

  const byTier = { R: 0, S: 0, D: 0 }
  for (const action of allActions()) byTier[action.tier] = (byTier[action.tier] ?? 0) + 1
  lines.push(
    `> 注册表共 **${total}** 个动作（只读 ${byTier.R} / 可逆写 ${byTier.S} / 破坏性 ${byTier.D}），` +
      '破坏性动作需要 `confirm=true` 且按回读校验 `expect`；可逆写支持 `dryRun=true`。',
  )
  return lines.join('\n')
}

/** The exact markdown block that must appear between the README markers. */
export function buildCoverageBlock() {
  return `${START}\n${buildTable()}\n${END}`
}

async function main() {
  const { values } = parseArgs({
    options: { write: { type: 'boolean', default: false }, check: { type: 'boolean', default: false } },
  })
  const block = buildCoverageBlock()

  if (values.write !== true && values.check !== true) {
    console.log(block)
    return
  }

  const readme = await readFile(README, 'utf8')
  const start = readme.indexOf(START)
  const end = readme.indexOf(END)
  const current = start >= 0 && end > start ? readme.slice(start, end + END.length) : null

  if (values.check === true) {
    if (current === null) {
      console.error(`README 里缺少覆盖块（${START} … ${END}）`)
      process.exitCode = 1
      return
    }
    if (current !== block) {
      console.error('README 的覆盖块已过期：运行 node scripts/gen-coverage.mjs --write 更新')
      process.exitCode = 1
      return
    }
    console.log('README 覆盖块与注册表一致。')
    return
  }

  if (current === null) {
    console.error(`README 里缺少覆盖块（${START} … ${END}）；请先手工插入这两个标记。`)
    process.exitCode = 1
    return
  }
  await writeFile(README, readme.replace(current, block), 'utf8')
  console.log('README 覆盖块已更新。')
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
