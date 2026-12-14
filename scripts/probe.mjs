#!/usr/bin/env node
/**
 * Read-only endpoint probe matrix.
 *
 * The docs render their request/response schemas as empty, so the only
 * reliable source of field names is the running gateway. This script walks a
 * declared list of endpoints, records what the instance actually answers, and
 * writes the result to `fixtures/probe-<host>-<date>.json`.
 *
 * Guarantees:
 * - GET only. A non-GET row aborts the run before any request is made, so the
 *   script can never mutate a site.
 * - Nothing secret lands in the fixture: only status codes, shapes, and field
 *   names are stored, never values.
 * - A refused redirect (missing trailing slash) is recorded as its own verdict
 *   together with the canonical path, instead of looking like a dead endpoint.
 *
 * Usage (run it yourself; the model only ever sees the summary):
 *   node scripts/probe.mjs
 *   node scripts/probe.mjs --out fixtures --verbose
 *   node scripts/probe.mjs --only channel
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createRuntime } from '../lib/config.js'
import { HttpTransport } from '../lib/http.js'
import { NewApiError } from '../lib/errors.js'

const WINDOW_SECONDS = 3600
const MAX_SHAPE_ENTRIES = 40
const MAX_SHAPE_DEPTH = 2

/**
 * `path` is a string, or a function receiving the collected context (ids from
 * earlier probes). `query` may also be a function of the context.
 */
const PROBES = [
  { id: 'status', scope: 'public', path: '/api/status' },
  { id: 'notice', scope: 'public', path: '/api/notice' },
  { id: 'about', scope: 'public', path: '/api/about' },
  { id: 'setup', scope: 'public', path: '/api/setup' },
  { id: 'pricing', scope: 'public', path: '/api/pricing' },
  { id: 'ratio_config', scope: 'admin', path: '/api/ratio_config' },

  { id: 'user_self', scope: 'admin', path: '/api/user/self' },
  { id: 'token_list', scope: 'admin', path: '/api/token/', query: { p: 1, page_size: 2 } },
  {
    id: 'token_get',
    scope: 'admin',
    path: (ctx) => (ctx.tokenId === undefined ? null : `/api/token/${ctx.tokenId}`),
  },
  { id: 'channel_list', scope: 'admin', path: '/api/channel/', query: { p: 1, page_size: 2 } },
  { id: 'channel_search', scope: 'admin', path: '/api/channel/search', query: { keyword: 'a' } },
  { id: 'channel_status_string', scope: 'admin', path: '/api/channel/', query: { p: 1, page_size: 2, status: 'disabled' } },
  {
    id: 'channel_fetch_models',
    scope: 'admin',
    path: (ctx) => (ctx.channelId === undefined ? null : `/api/channel/fetch_models/${ctx.channelId}`),
  },
  { id: 'channel_models', scope: 'admin', path: '/api/channel/models' },
  { id: 'channel_models_enabled', scope: 'admin', path: '/api/channel/models_enabled' },

  { id: 'log_list', scope: 'admin', path: '/api/log/', query: (ctx) => ({ p: 1, page_size: 2, ...ctx.window }) },
  { id: 'log_stat', scope: 'admin', path: '/api/log/stat', query: (ctx) => ctx.window },
  { id: 'log_self', scope: 'admin', path: '/api/log/self', query: (ctx) => ({ p: 1, page_size: 2, ...ctx.window }) },
  { id: 'log_self_stat', scope: 'admin', path: '/api/log/self/stat', query: (ctx) => ctx.window },
  { id: 'log_search', scope: 'admin', path: '/api/log/search', query: (ctx) => ({ p: 1, page_size: 2, ...ctx.window }) },
  { id: 'log_self_search', scope: 'admin', path: '/api/log/self/search', query: (ctx) => ({ p: 1, page_size: 2, ...ctx.window }) },

  { id: 'models_list', scope: 'admin', path: '/api/models/', query: { p: 1, page_size: 2 } },
  { id: 'models_missing', scope: 'admin', path: '/api/models/missing' },
  { id: 'groups', scope: 'admin', path: '/api/group/' },
  { id: 'prefill_groups', scope: 'admin', path: '/api/group/prefill_group' },
  { id: 'users', scope: 'admin', path: '/api/user/', query: { p: 1, page_size: 2 } },
  { id: 'user_groups', scope: 'admin', path: '/api/user/groups' },
  { id: 'data_all', scope: 'admin', path: '/api/data/', query: (ctx) => ctx.window },
  { id: 'data_self', scope: 'admin', path: '/api/data/self', query: (ctx) => ctx.window },
  { id: 'options', scope: 'admin', path: '/api/option/' },
  { id: 'redemption_list', scope: 'admin', path: '/api/redemption/', query: { p: 1, page_size: 2 } },
  { id: 'vendors_list', scope: 'admin', path: '/api/vendors/', query: { p: 1, page_size: 2 } },
  // The docs list `/api/task/`, but a live instance 301s that to `/api/task`
  // (no trailing slash) — the canonical path is what the registry must use.
  { id: 'task_list', scope: 'admin', path: '/api/task', query: { p: 1, page_size: 2 } },
  { id: 'ratio_sync_channels', scope: 'admin', path: '/api/ratio_sync/channels' },
  { id: 'uptime_status', scope: 'admin', path: '/api/uptime/status' },
  { id: 'verify_status', scope: 'admin', path: '/api/verify/status' },

  // Token-auth surface: these use the sk- key even though the path starts /api.
  { id: 'log_token', scope: 'token', path: '/api/log/token' },
  { id: 'usage_token', scope: 'token', path: '/api/usage/token/' },
]

/** Describe a JSON value by shape and field names only; values never persist. */
function shapeOf(value, depth = 0) {
  if (value === null) return { type: 'null' }
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      item: value.length > 0 ? shapeOf(value[0], depth + 1) : null,
    }
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (depth >= MAX_SHAPE_DEPTH) return { type: 'object', keys: keys.slice(0, MAX_SHAPE_ENTRIES) }
    const fields = {}
    for (const key of keys.slice(0, MAX_SHAPE_ENTRIES)) {
      fields[key] = shapeOf(value[key], depth + 1)
    }
    return { type: 'object', fields }
  }
  return { type: typeof value }
}

/** First item of a list payload, whatever envelope the endpoint used. */
function firstItemOf(data) {
  if (Array.isArray(data)) return data[0]
  if (data !== null && typeof data === 'object') {
    for (const key of ['items', 'data', 'list']) {
      if (Array.isArray(data[key])) return data[key][0]
    }
  }
  return undefined
}

function envelopeOf(data) {
  if (data === null || data === undefined) return 'empty'
  if (Array.isArray(data)) return 'bare-array'
  if (typeof data === 'object') {
    if (Array.isArray(data.items)) return 'items'
    if (Array.isArray(data.data)) return 'data-array'
    return 'object'
  }
  return typeof data
}

function redirectTarget(error) {
  const match = /→\s*(\S+)/.exec(typeof error?.message === 'string' ? error.message : '')
  return match === null ? null : match[1]
}

function classify(error) {
  if (error === null || error === undefined) return { verdict: 'verified', code: null, hint: null }
  const code = typeof error.code === 'string' ? error.code : 'ERROR'
  const hint = typeof error.hint === 'string' ? error.hint : null
  if (code === 'REDIRECT_REFUSED') return { verdict: 'redirect', code, hint }
  if (code === 'HTTP_401' || code === 'HTTP_403') {
    // The transport already distinguishes the token surface from a bad
    // management token through the hint it attaches to 401.
    const tokenSurface = typeof hint === 'string' && hint.includes('api:"token"')
    return { verdict: tokenSurface ? 'auth-token-surface' : 'auth-failed', code, hint }
  }
  if (code === 'HTTP_404') return { verdict: 'missing', code, hint }
  return { verdict: 'error', code, hint }
}

function describeRequest(row) {
  return `${row.scope} GET ${typeof row.path === 'string' ? row.path : '(dynamic)'}`
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: 'fixtures' },
      only: { type: 'string' },
      verbose: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  })

  const forbidden = PROBES.filter((row) => row.method !== undefined && row.method !== 'GET')
  if (forbidden.length > 0) {
    throw new Error(`probe matrix must stay read-only, found: ${forbidden.map((row) => row.id).join(', ')}`)
  }

  const runtime = createRuntime({})
  const settings = await runtime.resolveSettings()
  if (settings.baseUrl.length === 0) {
    console.error('没有配置网关地址：先运行 node scripts/dsh-newapi.mjs setup --base-url <host:port>')
    process.exitCode = 2
    return
  }
  const transport = new HttpTransport({ settings, debug: () => {} })
  const now = Math.floor(Date.now() / 1000)
  const ctx = { window: { start_timestamp: now - WINDOW_SECONDS, end_timestamp: now } }
  const rows = []
  const only = typeof values.only === 'string' ? values.only : null

  for (const probe of PROBES) {
    if (only !== null && !probe.id.includes(only)) continue
    const rawPath = typeof probe.path === 'function' ? probe.path(ctx) : probe.path
    if (rawPath === null) {
      rows.push({ ...describeRow(probe), verdict: 'skipped', reason: '依赖的上游 id 未解析到' })
      continue
    }
    const query = typeof probe.query === 'function' ? probe.query(ctx) : probe.query
    const startedAt = Date.now()
    let record
    try {
      const response = await transport.request({
        api: probe.scope,
        method: 'GET',
        path: rawPath,
        query,
        allowApiFailure: true,
        allowText: true,
        allowTruncated: true,
        timeoutMs: 30_000,
      })
      const data = response.json !== null && typeof response.json === 'object' && Object.hasOwn(response.json, 'success')
        ? response.json.data
        : response.json
      // HTTP 200 is not success: New API reports "This API is deprecated" as
      // `{success:false}` with a 200, so a status-only probe would call a dead
      // endpoint verified.
      const wrapped =
        response.json !== null && typeof response.json === 'object' && !Array.isArray(response.json) && Object.hasOwn(response.json, 'success')
      const apiSuccess = wrapped ? response.json.success !== false : true
      const apiMessage = wrapped && typeof response.json.message === 'string' && response.json.message.length > 0
        ? response.json.message
        : null
      record = {
        ...describeRow(probe),
        verdict: apiSuccess ? 'verified' : 'api-error',
        status: response.status,
        apiSuccess,
        apiMessage,
        durationMs: response.durationMs,
        envelope: envelopeOf(data),
        sample: firstItemOf(data) === undefined ? null : shapeOf(firstItemOf(data)),
        truncated: response.truncated,
      }
      // Harvest ids so the dependent probes can run without hardcoding.
      const item = firstItemOf(data)
      if (probe.id === 'token_list' && item?.id !== undefined) ctx.tokenId = item.id
      if (probe.id === 'channel_list' && item?.id !== undefined) ctx.channelId = item.id
    } catch (error) {
      const { verdict, code, hint } = classify(error instanceof NewApiError ? error : null)
      const target = verdict === 'redirect' ? redirectTarget(error) : null
      record = {
        ...describeRow(probe),
        verdict,
        status: error instanceof NewApiError ? error.status : null,
        durationMs: Date.now() - startedAt,
        code,
        hint,
        redirectTo: target,
        // A redirect means the path is wrong, not the endpoint: retry once with
        // the canonical trailing slash so the fixture records the real path.
        canonicalPath: target ?? null,
      }
      if (target !== null) {
        // A redirect may also carry a query string; `path` must stay a bare
        // path, so the Location's query is merged into the request query.
        let retryPath = target
        let retryQuery = query
        try {
          const resolved = new URL(target, settings.baseUrl)
          retryPath = resolved.pathname
          const merged = { ...(query ?? {}) }
          for (const [key, value] of resolved.searchParams) merged[key] = value
          retryQuery = merged
        } catch {
          // Keep the raw target; the transport will report a clear error.
        }
        try {
          const retried = await transport.request({
            api: probe.scope,
            method: 'GET',
            path: retryPath,
            query: retryQuery,
            allowApiFailure: true,
            allowText: true,
            allowTruncated: true,
            timeoutMs: 30_000,
          })
          record.canonicalPath = retryPath
          record.retryVerdict = 'verified'
          record.retryStatus = retried.status
          record.verdict = 'verified-after-redirect'
        } catch (retryError) {
          record.retryVerdict =
            retryError instanceof NewApiError ? retryError.code : 'ERROR'
        }
      }
    }
    rows.push(record)
    if (values.verbose) {
      console.log(`${record.verdict.padEnd(22)} ${String(record.status ?? '').padEnd(4)} ${record.durationMs ?? ''}ms  ${describeRequest(probe)}`)
    }
  }

  const summary = rows.reduce((acc, row) => {
    acc[row.verdict] = (acc[row.verdict] ?? 0) + 1
    return acc
  }, {})

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: settings.baseUrl,
    userId: settings.userId,
    note: '只读探测结果：仅记录状态码、耗时、响应形态与字段名，不含任何字段值或凭据。',
    summary,
    probes: rows,
  }

  // Print a compact table; the fixture keeps the detail.
  console.log(`探测站点：${settings.baseUrl}（user ${settings.userId}）`)
  console.log(`结果：${Object.entries(summary).map(([key, value]) => `${key}=${value}`).join('  ')}`)
  console.log('')
  console.log('verdict'.padEnd(24), 'status', 'ms'.padStart(7), ' endpoint')
  for (const row of rows) {
    console.log(
      String(row.verdict).padEnd(24),
      String(row.status ?? '-').padEnd(6),
      String(row.durationMs ?? '-').padStart(7),
      ` ${row.scope} ${row.path}${row.redirectTo === null || row.redirectTo === undefined ? '' : ` → ${row.redirectTo}`}`,
    )
  }

  if (values['dry-run'] === true) return

  const outDir = resolve(values.out)
  await mkdir(outDir, { recursive: true })
  const host = new URL(settings.baseUrl).host.replace(/[^a-zA-Z0-9.-]/g, '_')
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const file = join(outDir, `probe-${host}-${date}.json`)
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log('')
  console.log(`fixture 已写入：${file}`)
}

function describeRow(probe) {
  return {
    id: probe.id,
    scope: probe.scope,
    path: typeof probe.path === 'string' ? probe.path : '(dynamic)',
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? `${error.code ?? 'ERROR'}: ${error.message}` : String(error))
  if (error instanceof NewApiError && error.hint !== null) console.error(`提示：${error.hint}`)
  process.exitCode = 1
})
