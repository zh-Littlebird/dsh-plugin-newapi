/**
 * `log` resource.
 *
 * The dedicated `newapi_logs` tool stays the ergonomic path (it bundles the
 * quota/RPM/TPM stat and decodes the `other` column); this resource exists for
 * the actions that tool does not expose: personal logs, log search, and
 * historical-log deletion.
 *
 * Measured constraint: an unfiltered `GET /api/log/` scans the whole table
 * (59s against 15.9M rows), so every list-ish action defaults to a one-hour
 * window and refuses a wide unfiltered range without an explicit confirmation.
 *
 * `/api/log/token` is deliberately absent: it sits on the TokenAuth (sk- key)
 * surface and always answers 401 to a management token.
 */

import { NewApiError } from '../errors.js'
import { withWindow } from './ops.js'

const DEFAULT_WINDOW_SECONDS = 3600
const WIDE_WINDOW_SECONDS = 7 * 24 * 3600

const WINDOW_QUERY = { startTimestamp: 'start_timestamp', endTimestamp: 'end_timestamp' }

/** Add the default window, then refuse a wide range that no filter narrows. */
function windowed(args) {
  const prepared = withWindow(args, DEFAULT_WINDOW_SECONDS)
  const span = prepared.endTimestamp - prepared.startTimestamp
  const filters = [args.type, args.modelName, args.tokenName, args.username, args.channel, args.requestId, args.keyword]
  const narrowed = filters.some((value) => value !== undefined)
  if (span > WIDE_WINDOW_SECONDS && !narrowed && args.confirmWideRange !== true) {
    throw new NewApiError('INVALID_ARGS', `时间窗 ${Math.round(span / 86400)} 天且没有筛选条件`, {
      hint:
        '无筛选的宽范围查询会全表扫描（实测接近 60 秒）。请缩小时间窗、加 modelName/tokenName/channel 等字段，' +
        '或确认后传 fields 之外的 confirm 流程：改用 newapi_logs 并传 confirmWideRange=true。',
    })
  }
  return prepared
}

function logView(item) {
  if (item === null || typeof item !== 'object') return null
  return {
    id: item.id ?? null,
    createdAt: item.created_at ?? null,
    type: item.type ?? null,
    username: item.username ?? null,
    tokenName: item.token_name ?? null,
    modelName: item.model_name ?? null,
    quota: item.quota ?? null,
    promptTokens: item.prompt_tokens ?? null,
    completionTokens: item.completion_tokens ?? null,
    channel: item.channel ?? null,
    channelName: item.channel_name ?? null,
    group: item.group ?? null,
    requestId: item.request_id ?? null,
    useTime: item.use_time ?? null,
    isStream: typeof item.is_stream === 'boolean' ? item.is_stream : null,
  }
}

export const logResource = {
  name: 'log',
  title: '日志',
  scope: 'admin',
  summary: '查询全站/个人日志与日志统计，搜索日志，清理历史日志。',
  note:
    '默认只查最近 1 小时（无筛选的全表扫描实测约 60 秒），时间窗超过 7 天且无筛选会被拒绝。' +
    '要解码 other 字段（实际上游模型/首包时间/缓存命中/路由尝试）用 newapi_logs。' +
    '/api/log/token 属 sk- 认证面，管理令牌调不到，按令牌查日志请用 newapi_logs 的 tokenName 过滤。' +
    '**实测 0.9.x 上 /api/log/search 与 /api/log/self/search 返回 `This API is deprecated`（HTTP 200 + success:false），' +
    '这两个动作在当前实例不可用**；按关键词找日志改用 newapi_logs 的 modelName/tokenName/requestId 过滤，或 newapi_raw。',
  view: logView,
  actions: {
    list: {
      method: 'GET',
      path: '/api/log/',
      paged: true,
      tier: 'R',
      summary: '查询全站日志（默认最近 1 小时）',
      prepare: windowed,
      query: {
        ...WINDOW_QUERY,
        type: 'type',
        modelName: 'model_name',
        tokenName: 'token_name',
        username: 'username',
        channel: 'channel',
        requestId: 'request_id',
      },
    },
    stat: {
      method: 'GET',
      path: '/api/log/stat',
      tier: 'R',
      summary: '全站额度/RPM/TPM 统计',
      prepare: (args) => withWindow(args, DEFAULT_WINDOW_SECONDS),
      query: WINDOW_QUERY,
    },
    self: {
      method: 'GET',
      path: '/api/log/self',
      paged: true,
      tier: 'R',
      summary: '查询当前用户自己的日志（默认最近 1 小时）',
      prepare: windowed,
      query: { ...WINDOW_QUERY, type: 'type', modelName: 'model_name', tokenName: 'token_name' },
    },
    selfStat: {
      method: 'GET',
      path: '/api/log/self/stat',
      tier: 'R',
      summary: '当前用户的额度/RPM/TPM 统计',
      prepare: (args) => withWindow(args, DEFAULT_WINDOW_SECONDS),
      query: WINDOW_QUERY,
    },
    search: {
      method: 'GET',
      path: '/api/log/search',
      paged: true,
      tier: 'R',
      summary: '按关键词搜索全站日志（实测 0.9.x 返回 deprecated，可能不可用）',
      prepare: windowed,
      query: { ...WINDOW_QUERY, keyword: 'keyword' },
    },
    selfSearch: {
      method: 'GET',
      path: '/api/log/self/search',
      paged: true,
      tier: 'R',
      summary: '按关键词搜索自己的日志（实测 0.9.x 返回 deprecated，可能不可用）',
      prepare: windowed,
      query: { ...WINDOW_QUERY, keyword: 'keyword' },
    },
    // 文档里没有分页，`DELETE /api/log/` 会按当前筛选条件清库；这里强制要求
    // 时间窗参数，避免一次请求把整张日志表清空。
    delete: {
      method: 'DELETE',
      path: '/api/log/',
      tier: 'D',
      summary: '删除历史日志（必须给时间窗，避免误清全表）',
      prepare: (args) => {
        const prepared = withWindow(args, DEFAULT_WINDOW_SECONDS)
        if (args.startTimestamp === undefined && args.endTimestamp === undefined) {
          throw new NewApiError('INVALID_ARGS', 'log.delete 必须显式指定时间窗', {
            hint: '例如 fields 之外传 startTimestamp/endTimestamp；不给时间窗可能清空整张日志表。',
          })
        }
        return prepared
      },
      query: WINDOW_QUERY,
      returns: 'none',
    },
  },
}
