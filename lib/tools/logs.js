/**
 * `newapi_logs`: usage log query plus optional quota/RPM/TPM statistics.
 *
 * Two behaviours come from measuring a live gateway rather than from the docs:
 * - An unfiltered `GET /api/log/` scans the whole table (measured 59s against
 *   15.9M rows), so a default one-hour window is applied when the caller gives
 *   no time range, and a wide unfiltered range needs an explicit opt-in.
 * - Every row carries an `other` JSON blob with the diagnosis that matters
 *   (returned upstream model, cache tokens, first-response time, streaming
 *   status, routing attempts); it used to be dropped here.
 */

import { defineTool } from '../tool.js'
import { S } from '../schema.js'
import { NewApiError } from '../errors.js'
import { listFrom, totalFrom } from '../admin.js'
import { redactValue } from '../redact.js'
import { errorInfo, formatTime, truncateText } from './common.js'
import {
  ERROR_SCHEMA,
  NULLABLE_BOOLEAN,
  NULLABLE_INTEGER,
  NULLABLE_NUMBER,
  NULLABLE_STRING,
} from './schemas.js'

const DEFAULT_WINDOW_SECONDS = 3600
const WIDE_WINDOW_SECONDS = 7 * 24 * 3600
const MAX_ROUTING_ATTEMPTS = 5

function timestamp(value, label) {
  if (value === undefined) return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  if (/^\d+$/.test(text)) {
    const number = Number(text)
    if (!Number.isSafeInteger(number)) {
      throw new NewApiError('INVALID_ARGS', `${label} 时间戳过大`, { hint: '请用 Unix 秒或 ISO 8601 时间。' })
    }
    return number > 1e12 ? Math.floor(number / 1000) : number
  }
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed)) {
    throw new NewApiError('INVALID_ARGS', `${label} 不是合法时间：${value}`, {
      hint: '示例：2026-11-01T00:00:00+08:00 或 Unix 秒 1761926400。',
    })
  }
  return Math.floor(parsed / 1000)
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Decode one of New API's JSON-in-a-string columns; anything else is ignored. */
function parseJsonColumn(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function routingAttempts(info) {
  const policy = info?.request_policy
  if (!Array.isArray(policy) || policy.length === 0) return []
  return policy.slice(0, MAX_ROUTING_ATTEMPTS).map((entry) => {
    const record = entry !== null && typeof entry === 'object' ? entry : {}
    return {
      channelId: number(record.channel_id),
      action: typeof record.decision?.action === 'string' ? record.decision.action : null,
      reason: typeof record.decision?.reason === 'string' ? record.decision.reason : null,
      elapsedMs: number(record.elapsed_ms),
    }
  })
}

/** Pull the useful diagnosis out of the `other` column. */
function diagnosticsOf(log) {
  const other = parseJsonColumn(log.other)
  if (other === null) return null
  const responseModel = other.response_model !== null && typeof other.response_model === 'object' ? other.response_model : {}
  const streamStatus =
    other.stream_status !== null && typeof other.stream_status === 'object' ? other.stream_status : {}
  const adminInfo = other.admin_info !== null && typeof other.admin_info === 'object' ? other.admin_info : {}
  return {
    requestPath: typeof other.request_path === 'string' ? other.request_path : null,
    requestedModel: typeof responseModel.requested_model === 'string' ? responseModel.requested_model : null,
    upstreamModel: typeof responseModel.upstream_model === 'string' ? responseModel.upstream_model : null,
    returnedModel: typeof responseModel.returned_model === 'string' ? responseModel.returned_model : null,
    cacheTokens: number(other.cache_tokens),
    frtMs: number(other.frt),
    billingMode: typeof other.billing_mode === 'string' ? other.billing_mode : null,
    billingSource: typeof other.billing_source === 'string' ? other.billing_source : null,
    groupRatio: number(other.group_ratio),
    modelRatio: number(other.model_ratio),
    completionRatio: number(other.completion_ratio),
    cacheRatio: number(other.cache_ratio),
    streamStatus: typeof streamStatus.status === 'string' ? streamStatus.status : null,
    streamEndReason: typeof streamStatus.end_reason === 'string' ? streamStatus.end_reason : null,
    routing: routingAttempts(adminInfo),
  }
}

function emptyLogView() {
  return {
    id: null,
    createdAt: null,
    time: null,
    type: null,
    username: null,
    tokenName: null,
    modelName: null,
    quota: null,
    promptTokens: null,
    completionTokens: null,
    channel: null,
    channelName: null,
    group: null,
    requestId: null,
    useTime: null,
    isStream: null,
    content: null,
    diagnostics: null,
  }
}

function logView(log, includeContent) {
  if (log === null || typeof log !== 'object') return emptyLogView()
  const createdAt = number(log.created_at)
  return {
    id: typeof log.id === 'string' ? log.id : typeof log.id === 'number' ? String(log.id) : null,
    createdAt,
    time: formatTime(createdAt),
    type: number(log.type),
    username: typeof log.username === 'string' ? log.username : null,
    tokenName: typeof log.token_name === 'string' ? log.token_name : null,
    modelName: typeof log.model_name === 'string' ? log.model_name : null,
    quota: number(log.quota),
    promptTokens: number(log.prompt_tokens),
    completionTokens: number(log.completion_tokens),
    channel: number(log.channel),
    channelName: typeof log.channel_name === 'string' ? log.channel_name : null,
    group: typeof log.group === 'string' ? log.group : null,
    requestId: typeof log.request_id === 'string' ? log.request_id : null,
    useTime: number(log.use_time),
    isStream: typeof log.is_stream === 'boolean' ? log.is_stream : null,
    content: includeContent && typeof log.content === 'string' ? truncateText(log.content, 2_000) : null,
    diagnostics: diagnosticsOf(log),
  }
}

const ROUTING_SCHEMA = S.object(
  {
    channelId: NULLABLE_INTEGER,
    action: NULLABLE_STRING,
    reason: NULLABLE_STRING,
    elapsedMs: NULLABLE_NUMBER,
  },
  { additionalProperties: false },
)

const DIAGNOSTICS_SCHEMA = S.object(
  {
    requestPath: NULLABLE_STRING,
    requestedModel: NULLABLE_STRING,
    upstreamModel: NULLABLE_STRING,
    returnedModel: NULLABLE_STRING,
    cacheTokens: NULLABLE_INTEGER,
    frtMs: NULLABLE_NUMBER,
    billingMode: NULLABLE_STRING,
    billingSource: NULLABLE_STRING,
    groupRatio: NULLABLE_NUMBER,
    modelRatio: NULLABLE_NUMBER,
    completionRatio: NULLABLE_NUMBER,
    cacheRatio: NULLABLE_NUMBER,
    streamStatus: NULLABLE_STRING,
    streamEndReason: NULLABLE_STRING,
    routing: S.array(ROUTING_SCHEMA, { required: true }),
  },
  { additionalProperties: false },
)

const LOG_SCHEMA = S.object(
  {
    id: NULLABLE_STRING,
    createdAt: NULLABLE_INTEGER,
    time: NULLABLE_STRING,
    type: NULLABLE_INTEGER,
    username: NULLABLE_STRING,
    tokenName: NULLABLE_STRING,
    modelName: NULLABLE_STRING,
    quota: NULLABLE_NUMBER,
    promptTokens: NULLABLE_INTEGER,
    completionTokens: NULLABLE_INTEGER,
    channel: NULLABLE_INTEGER,
    channelName: NULLABLE_STRING,
    group: NULLABLE_STRING,
    requestId: NULLABLE_STRING,
    useTime: NULLABLE_INTEGER,
    isStream: NULLABLE_BOOLEAN,
    content: NULLABLE_STRING,
    diagnostics: S.oneOf([DIAGNOSTICS_SCHEMA, S.null()]),
  },
  { additionalProperties: false },
)

const STAT_SCHEMA = S.object(
  {
    quota: NULLABLE_NUMBER,
    rpm: NULLABLE_NUMBER,
    tpm: NULLABLE_NUMBER,
  },
  { additionalProperties: false },
)

const OUTPUT_SCHEMA = S.object(
  {
    count: S.integer({ required: true }),
    total: S.integer({ required: true }),
    page: S.integer({ required: true }),
    pageSize: S.integer({ required: true }),
    windowFrom: S.string({ required: true }),
    windowTo: S.string({ required: true }),
    windowSource: S.string({ required: true, enum: ['default', 'explicit'] }),
    windowSeconds: S.integer({ required: true }),
    items: S.array(LOG_SCHEMA, { required: true }),
    stat: S.oneOf([STAT_SCHEMA, S.null()]),
    statError: S.oneOf([ERROR_SCHEMA, S.null()]),
    durationMs: S.integer({ required: true }),
  },
  { additionalProperties: false },
)

function render(value) {
  const lines = [
    `日志 ${value.count} 条（总数 ${value.total}，第 ${value.page} 页，每页 ${value.pageSize}）`,
    `时间窗：${value.windowFrom} → ${value.windowTo}` +
      `${value.windowSource === 'default' ? '（默认最近 1 小时；未给时间范围时不会全表扫描）' : ''}`,
  ]
  if (value.stat !== null) {
    lines.push(`统计：quota=${value.stat.quota ?? '?'} rpm=${value.stat.rpm ?? '?'} tpm=${value.stat.tpm ?? '?'}`)
  }
  if (value.statError !== null) {
    lines.push(`统计不可用：[${value.statError.code}] ${value.statError.message}`)
  }
  if (value.count === 0) {
    lines.push('没有匹配的日志。可以放宽时间范围或筛选条件；跨度受站点 log_max_range_days 限制。')
    return [{ type: 'text', text: lines.join('\n') }]
  }
  lines.push('')
  for (const item of value.items) {
    lines.push(
      `${item.time ?? item.createdAt ?? '?'}  type=${item.type ?? '?'} user=${item.username ?? '?'} token=${item.tokenName ?? '?'} ` +
        `model=${item.modelName ?? '?'} prompt=${item.promptTokens ?? '?'} completion=${item.completionTokens ?? '?'} ` +
        `quota=${item.quota ?? '?'} channel=${item.channelName ?? item.channel ?? '?'} group=${item.group ?? '?'}`,
    )
    const diag = item.diagnostics
    if (diag !== null) {
      const parts = []
      if (diag.returnedModel !== null) {
        parts.push(
          `returned=${diag.returnedModel}${diag.requestedModel !== null && diag.requestedModel !== diag.returnedModel ? `（请求 ${diag.requestedModel}）` : ''}`,
        )
      }
      if (diag.frtMs !== null) parts.push(`frt=${diag.frtMs}ms`)
      if (item.useTime !== null) parts.push(`耗时=${item.useTime}s`)
      if (diag.cacheTokens !== null && diag.cacheTokens > 0) parts.push(`cache=${diag.cacheTokens}`)
      if (diag.streamStatus !== null) {
        parts.push(`stream=${diag.streamStatus}${diag.streamEndReason !== null ? `/${diag.streamEndReason}` : ''}`)
      }
      if (diag.billingMode !== null) parts.push(`billing=${diag.billingMode}`)
      if (parts.length > 0) lines.push(`    ${parts.join(' ')}`)
      if (diag.routing.length > 0) {
        lines.push(
          `    路由：${diag.routing
            .map((entry) => `#${entry.channelId ?? '?'} ${entry.action ?? '?'}/${entry.reason ?? '?'} ${entry.elapsedMs ?? '?'}ms`)
            .join(' → ')}`,
        )
      }
    }
    if (item.content !== null) lines.push(`    ${item.content.replace(/\n/g, '\n    ')}`)
  }
  if (value.total > value.pageSize) {
    lines.push('', `提示：还有更多结果，可增大 page 或 pageSize（最多 100）继续查询。`)
  }
  return [{ type: 'text', text: truncateText(lines.join('\n'), 30_000) }]
}

function resolveWindow(args, nowSeconds) {
  const start = timestamp(args.startTime, 'startTime')
  const end = timestamp(args.endTime, 'endTime')
  if (start === undefined && end === undefined) {
    return { from: nowSeconds - DEFAULT_WINDOW_SECONDS, to: nowSeconds, source: 'default' }
  }
  if (start === undefined) return { from: end - DEFAULT_WINDOW_SECONDS, to: end, source: 'default' }
  if (end === undefined) return { from: start, to: nowSeconds, source: 'explicit' }
  return { from: start, to: end, source: 'explicit' }
}

function hasNarrowingFilter(args) {
  return [args.type, args.modelName, args.tokenName, args.group, args.username, args.channel, args.requestId].some(
    (value) => value !== undefined,
  )
}

/** Register `newapi_logs`. */
export function registerLogsTool(ctx, deps, options) {
  ctx.tools.register(
    defineTool({
      name: 'newapi_logs',
      description:
        '查询使用日志（需要 Admin）：默认只查最近 1 小时，同时取 quota/RPM/TPM 统计；不给时间范围不会全表扫描。' +
        '每行会解码 other 字段，给出实际上游模型、首包时间、缓存命中、流式状态与路由尝试，是排障主入口。',
      parameters: S.object(
        {
          page: S.integer({ description: '页码，默认 1。' }),
          pageSize: S.integer({ description: '每页条数，默认 20，最多 100。' }),
          type: S.integer({ description: '日志类型（充值/消费/管理/系统等，取值以实例为准）。' }),
          startTime: S.string({ description: '起始时间：ISO 8601 或 Unix 秒；不传则取最近 1 小时。' }),
          endTime: S.string({ description: '结束时间：ISO 8601 或 Unix 秒；不传则取到当前时刻。' }),
          modelName: S.string({ description: '按模型名筛选。' }),
          tokenName: S.string({ description: '按令牌名筛选。' }),
          group: S.string({ description: '按分组筛选。' }),
          username: S.string({ description: '按用户名筛选（仅管理员）。' }),
          channel: S.integer({ description: '按渠道 ID 筛选（仅管理员）。' }),
          requestId: S.string({ description: '按请求 ID 精确筛选。' }),
          includeStat: S.boolean({ description: '是否同时查询 /api/log/stat，默认 true。' }),
          includeContent: S.boolean({ description: '是否返回日志 content（截断 2000 字），默认 false。' }),
          confirmWideRange: S.boolean({
            description: '时间窗超过 7 天且没有任何筛选时必须为 true；无筛选的宽范围查询很慢。',
          }),
          timeoutMs: S.integer({ description: '请求超时（毫秒），默认 120000。' }),
        },
        { additionalProperties: false },
      ),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => render(value),
      },
      async execute(args, exec) {
        const { admin } = await deps.context()
        const page = typeof args.page === 'number' && args.page > 0 ? Math.floor(args.page) : 1
        const pageSize = typeof args.pageSize === 'number' && args.pageSize > 0 ? Math.min(100, Math.floor(args.pageSize)) : 20
        const nowSeconds = Math.floor(Date.now() / 1000)
        const window = resolveWindow(args, nowSeconds)
        if (window.to <= window.from) {
          throw new NewApiError('INVALID_ARGS', '结束时间必须晚于起始时间', {
            hint: '检查 startTime / endTime；只传其中一个时另一个会自动补齐。',
          })
        }
        const windowSeconds = window.to - window.from
        if (windowSeconds > WIDE_WINDOW_SECONDS && !hasNarrowingFilter(args) && args.confirmWideRange !== true) {
          throw new NewApiError('INVALID_ARGS', `时间窗 ${Math.round(windowSeconds / 86400)} 天且没有筛选条件`, {
            hint:
              '无筛选的宽范围查询会全表扫描（实测无筛选请求接近 60 秒）。请缩小时间窗、加 modelName/tokenName/channel 等筛选，' +
              '或确认后传 confirmWideRange=true。',
          })
        }

        const filters = {
          ...(args.type === undefined ? {} : { type: args.type }),
          start_timestamp: window.from,
          end_timestamp: window.to,
          ...(args.modelName === undefined ? {} : { model_name: args.modelName }),
          ...(args.tokenName === undefined ? {} : { token_name: args.tokenName }),
          ...(args.group === undefined ? {} : { group: args.group }),
          ...(args.username === undefined ? {} : { username: args.username }),
          ...(args.channel === undefined ? {} : { channel: args.channel }),
          ...(args.requestId === undefined ? {} : { request_id: args.requestId }),
        }
        try {
          const result = await admin.logs({ p: page, page_size: pageSize, ...filters }, {
            signal: exec.signal,
            timeoutMs: args.timeoutMs,
          })
          const items = listFrom(result.data).map((log) => logView(log, args.includeContent === true))
          let stat = null
          let statError = null
          if (args.includeStat !== false) {
            try {
              const statResult = await admin.logStat(filters, {
                signal: exec.signal,
                timeoutMs: args.timeoutMs,
              })
              const data = statResult.data !== null && typeof statResult.data === 'object' ? statResult.data : {}
              stat = {
                quota: number(data.quota),
                rpm: number(data.rpm),
                tpm: number(data.tpm),
              }
            } catch (error) {
              statError = errorInfo(error)
            }
          }
          deps.record('newapi_logs', {
            api: 'admin',
            method: 'GET',
            path: '/api/log/',
            ok: true,
            durationMs: result.durationMs,
          })
          return redactValue({
            count: items.length,
            total: totalFrom(result.data, items.length),
            page,
            pageSize,
            windowFrom: formatTime(window.from) ?? String(window.from),
            windowTo: formatTime(window.to) ?? String(window.to),
            windowSource: window.source,
            windowSeconds,
            items,
            stat,
            statError,
            durationMs: result.durationMs,
          })
        } catch (error) {
          deps.record('newapi_logs', {
            api: 'admin',
            method: 'GET',
            path: '/api/log/',
            ok: false,
            errorCode: typeof error?.code === 'string' ? error.code : 'ERROR',
          })
          throw error
        }
      },
    }),
    options,
  )
}
