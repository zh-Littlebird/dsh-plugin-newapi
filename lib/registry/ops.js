/**
 * `task`, `stats` and `option` resources.
 *
 * Two things here come from probing a live gateway rather than the docs:
 * - `/api/data/` requires `start_timestamp` + `end_timestamp` and answers
 *   hourly buckets per model, so a typed wrapper has to default the window and
 *   aggregate client side.
 * - `/api/task/` (with a trailing slash) is a 301; the canonical path is
 *   `/api/task`.
 */

import { NewApiError } from '../errors.js'
import { listFrom } from '../admin.js'

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Accept Unix seconds (number or numeric string) or an ISO timestamp. */
export function toUnixSeconds(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return fallback
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return parsed > 1e12 ? Math.floor(parsed / 1000) : parsed
    }
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000)
    throw new NewApiError('INVALID_ARGS', `不是合法时间：${value}`, {
      hint: '示例：2026-11-14T00:00:00+08:00 或 Unix 秒 1794614400。',
    })
  }
  throw new NewApiError('INVALID_ARGS', '时间必须是 Unix 秒或 ISO 8601 字符串')
}

const DAY_MS = 86_400
const TOP_MODELS = 15

function dayOf(epochSeconds) {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10)
}

/**
 * Fold `/api/data/` hourly rows into totals, per-day and per-model summaries.
 * A day of traffic is hundreds of rows, which is unreadable as a raw dump.
 */
export function aggregateQuotaRows(rows) {
  const list = Array.isArray(rows) ? rows : []
  const byModel = new Map()
  const byDay = new Map()
  const totals = { tokenUsed: 0, count: 0, quota: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  const bump = (bucket, row) => {
    bucket.tokenUsed += num(row.token_used)
    bucket.count += num(row.count)
    bucket.quota += num(row.quota)
    bucket.cacheReadTokens += num(row.cache_read_tokens)
    bucket.cacheCreationTokens += num(row.cache_creation_tokens)
  }
  for (const row of list) {
    if (row === null || typeof row !== 'object') continue
    const model = typeof row.model_name === 'string' && row.model_name.length > 0 ? row.model_name : '(未知)'
    const day = typeof row.created_at === 'number' ? dayOf(row.created_at) : '未知'
    if (!byModel.has(model)) byModel.set(model, { modelName: model, tokenUsed: 0, count: 0, quota: 0, cacheReadTokens: 0, cacheCreationTokens: 0 })
    if (!byDay.has(day)) byDay.set(day, { day, tokenUsed: 0, count: 0, quota: 0, cacheReadTokens: 0, cacheCreationTokens: 0 })
    bump(byModel.get(model), row)
    bump(byDay.get(day), row)
    bump(totals, row)
  }
  const sortByTokens = (left, right) => right.tokenUsed - left.tokenUsed
  const models = [...byModel.values()].sort(sortByTokens)
  return {
    rows: list.length,
    totals,
    modelCount: models.length,
    byModel: models.slice(0, TOP_MODELS),
    omittedModels: Math.max(0, models.length - TOP_MODELS),
    byDay: [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day)),
  }
}

/** Default a time window and reject an inverted one; shared with the log resource. */
export function withWindow(args, defaultSpanSeconds) {
  const now = Math.floor(Date.now() / 1000)
  const to = toUnixSeconds(args.endTimestamp, now)
  const from = toUnixSeconds(args.startTimestamp, to - defaultSpanSeconds)
  if (to <= from) throw new NewApiError('INVALID_ARGS', 'endTimestamp 必须晚于 startTimestamp')
  return { ...args, startTimestamp: from, endTimestamp: to }
}

export const taskResource = {
  name: 'task',
  title: '异步任务',
  scope: 'admin',
  summary: '查询通用任务与 Midjourney 任务。',
  note: 'canonical 路径是 /api/task（无尾斜杠）；/api/task/ 会 301。',
  view(item) {
    return {
      id: item.id ?? null,
      userId: item.user_id ?? null,
      platform: item.platform ?? null,
      action: item.action ?? null,
      status: item.status ?? null,
      progress: item.progress ?? null,
      submitTime: item.submit_time ?? null,
      startTime: item.start_time ?? null,
      finishTime: item.finish_time ?? null,
      failReason: item.fail_reason ?? null,
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/task', paged: true, tier: 'R', summary: '列出全部任务' },
    self: { method: 'GET', path: '/api/task/self', paged: true, tier: 'R', summary: '列出当前用户的任务' },
    mj: { method: 'GET', path: '/api/task/mj', paged: true, tier: 'R', summary: '列出全部 Midjourney 任务' },
    mjSelf: { method: 'GET', path: '/api/task/mj/self', paged: true, tier: 'R', summary: '列出当前用户的 Midjourney 任务' },
  },
}

export const statsResource = {
  name: 'stats',
  title: '用量统计',
  scope: 'admin',
  summary: '按时间窗查询额度用量，并做按日/按模型的客户端聚合。',
  note: '必须带 start_timestamp/end_timestamp；不给时默认最近 24 小时。原样返回是按小时桶的扁平数组，这里会折叠成总量 + 按模型 Top15 + 按日。',
  actions: {
    dataAll: {
      method: 'GET',
      path: '/api/data/',
      tier: 'R',
      summary: '全站额度用量（按日/按模型聚合）',
      prepare: (args) => withWindow(args, DAY_MS),
      query: { startTimestamp: 'start_timestamp', endTimestamp: 'end_timestamp' },
      transform: aggregateQuotaRows,
    },
    dataSelf: {
      method: 'GET',
      path: '/api/data/self',
      tier: 'R',
      summary: '当前用户的额度用量（按日/按模型聚合）',
      prepare: (args) => withWindow(args, DAY_MS),
      query: { startTimestamp: 'start_timestamp', endTimestamp: 'end_timestamp' },
      transform: aggregateQuotaRows,
    },
  },
}

export const optionResource = {
  name: 'option',
  title: '系统设置',
  scope: 'admin',
  summary: '读取系统设置；写入需要 confirm，且 key 必须存在于本站当前配置。',
  note: '写入前会先读一遍 /api/option/，用实例真实的配置键做白名单，避免把拼错的键写进系统设置。',
  actions: {
    list: {
      method: 'GET',
      path: '/api/option/',
      tier: 'R',
      summary: '读取系统设置（可用 keyword 过滤，默认返回前 50 条）',
      transform: (data, args) => {
        const all = listFrom(data).map((entry) => ({
          key: typeof entry?.key === 'string' ? entry.key : null,
          value: entry?.value ?? null,
        }))
        const keyword = typeof args?.keyword === 'string' ? args.keyword.trim().toLowerCase() : ''
        const filtered =
          keyword.length === 0
            ? all
            : all.filter((entry) => typeof entry.key === 'string' && entry.key.toLowerCase().includes(keyword))
        return {
          total: all.length,
          matched: filtered.length,
          entries: filtered.slice(0, 50),
          omitted: Math.max(0, filtered.length - 50),
        }
      },
    },
    update: {
      method: 'PUT',
      path: '/api/option/',
      tier: 'D',
      summary: '更新一个系统设置（Root）',
      body: {
        key: { type: 'string', required: true, description: '配置键名，必须已存在于本站。' },
        value: { type: 'string', required: true, description: '新值（字符串；JSON 配置请整体传 JSON 字符串）。' },
      },
      async beforeSend(args, { admin, signal, timeoutMs }) {
        const current = await admin.request({ method: 'GET', path: '/api/option/', signal, timeoutMs })
        const known = new Set(listFrom(current.data).map((entry) => entry?.key).filter((key) => typeof key === 'string'))
        const wanted = args.fields?.key
        if (known.size > 0 && !known.has(wanted)) {
          const sample = [...known].slice(0, 12).join('、')
          throw new NewApiError('INVALID_ARGS', `配置键不存在：${String(wanted)}`, {
            hint: `已中止，没有发送写请求。可用键示例：${sample}…（共 ${known.size} 个，用 resource="option" action="list" 查看）。`,
          })
        }
      },
    },
    resetModelRatio: {
      method: 'POST',
      path: '/api/option/rest_model_ratio',
      tier: 'S',
      summary: '重置模型倍率为默认值',
    },
  },
}

export const ratioSyncResource = {
  name: 'ratioSync',
  title: '倍率同步',
  scope: 'admin',
  summary: '从上游渠道拉取倍率配置。',
  actions: {
    channels: { method: 'GET', path: '/api/ratio_sync/channels', tier: 'R', summary: '列出可同步的渠道' },
    fetch: {
      method: 'POST',
      path: '/api/ratio_sync/fetch',
      tier: 'S',
      passthroughBody: true,
      summary: '拉取上游倍率（字段未验证）',
    },
  },
}
