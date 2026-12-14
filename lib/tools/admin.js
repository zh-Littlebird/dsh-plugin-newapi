/**
 * `newapi_admin`: one tool over the endpoint registry.
 *
 * Coverage lives in `lib/registry/*` as data, so adding an endpoint does not
 * add a tool definition to every turn's prompt. Field-level discovery is
 * pull-based: `action="describe"` returns one resource's actions and field
 * table, and a rejected field lists the allowed ones.
 */

import { defineTool } from '../tool.js'
import { S } from '../schema.js'
import { RESOURCES, RESOURCE_NAMES } from '../registry/index.js'
import { callRegistry } from '../registry/core.js'
import { renderJson, truncateText } from './common.js'
import {
  ERROR_SCHEMA,
  NULLABLE_INTEGER,
  NULLABLE_STRING,
} from './schemas.js'

const OUTPUT_SCHEMA = S.object(
  {
    resource: S.string({ required: true }),
    action: S.string({ required: true }),
    dryRun: S.boolean({ required: true }),
    sent: S.any(),
    targetLabel: NULLABLE_STRING,
    count: NULLABLE_INTEGER,
    total: NULLABLE_INTEGER,
    page: NULLABLE_INTEGER,
    pageSize: NULLABLE_INTEGER,
    items: S.oneOf([S.array(S.any()), S.null()]),
    data: S.any(),
    description: S.any(),
    text: NULLABLE_STRING,
    message: NULLABLE_STRING,
    durationMs: S.integer({ required: true }),
    error: S.oneOf([ERROR_SCHEMA, S.null()]),
  },
  { additionalProperties: false },
)

function renderItem(item) {
  if (item === null || typeof item !== 'object') return String(item)
  const parts = []
  for (const [key, value] of Object.entries(item)) {
    if (value === null || value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length > 0) {
        parts.push(`${key}=[${value.slice(0, 4).join(',')}${value.length > 4 ? ',…' : ''}]`)
      }
      continue
    }
    if (typeof value === 'object') continue
    parts.push(`${key}=${value}`)
    if (parts.length >= 12) break
  }
  return parts.join(' ')
}

function renderList(value) {
  const lines = [
    `${value.resource}.${value.action}：${value.count} 条${value.total === null ? '' : `（总数 ${value.total}，第 ${value.page} 页）`}`,
  ]
  if (value.count === 0) {
    lines.push('没有匹配记录。可以放宽关键词/分页，或用 action="describe" 确认字段。')
    return lines.join('\n')
  }
  for (const item of value.items ?? []) lines.push(`  - ${renderItem(item)}`)
  if (value.total !== null && value.total > (value.count ?? 0)) {
    lines.push('', '提示：还有更多结果，增大 page 继续翻页。')
  }
  return lines.join('\n')
}

function render(value) {
  if (value.error !== null && value.error !== undefined) {
    return [{ type: 'text', text: `[${value.error.code}] ${value.error.message}` }]
  }
  if (value.action === 'describe') {
    return [{ type: 'text', text: truncateText(value.text ?? '', 8_000) }]
  }
  if (value.dryRun) {
    const lines = [`${value.resource}.${value.action}：dryRun，未发送任何写请求`]
    if (value.targetLabel !== null) lines.push(`目标对象：${value.targetLabel}`)
    lines.push(
      '',
      `${value.sent.method} ${value.sent.path}`,
      `query: ${JSON.stringify(value.sent.query ?? {})}`,
      `body: ${renderJson(value.sent.body, 3_000)}`,
    )
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (value.items !== null) {
    return [{ type: 'text', text: truncateText(renderList(value), 20_000) }]
  }
  const lines = [
    `${value.resource}.${value.action}：成功${value.message === null ? '' : `（${value.message}）`}${value.targetLabel === null ? '' : `，目标 ${value.targetLabel}`}`,
  ]
  if (value.data !== null && value.data !== undefined) lines.push('', renderJson(value.data, 10_000))
  lines.push(`耗时：${value.durationMs} ms`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Register the registry-backed admin tool. */
export function registerAdminTool(ctx, deps, options) {
  ctx.tools.register(
    defineTool({
      name: 'newapi_admin',
      description:
        '管理接口的通用入口，按 resource × action 操作（用户/分组/模型元数据/供应商/兑换码/任务/统计/系统设置/倍率同步）。' +
        '先用 action="describe" 拿某个资源的动作与字段表，再按字段表传 fields。破坏性动作要 confirm=true 和 expect 回显目标名；不确定就先 dryRun=true。',
      parameters: S.object(
        {
          resource: S.string({
            required: true,
            description: `资源：${RESOURCE_NAMES.join(' / ')}。`,
          }),
          action: S.string({
            required: true,
            description: '动作名。常用：describe、list、get、search；各资源支持的动作用 describe 查。',
          }),
          id: S.integer({ description: '目标对象 ID（get/update/delete 等需要）。' }),
          fields: S.any({
            description: '写操作的字段对象，字段名与类型见 describe；未登记字段会被拒绝并列出允许项。',
          }),
          page: S.integer({ description: '页码，默认 1。' }),
          pageSize: S.integer({ description: '每页条数，默认 20，最多 100。' }),
          keyword: S.string({ description: 'list/search 的关键词；option.list 用它做本地过滤。' }),
          group: S.string({ description: '按分组过滤（user/model 搜索）。' }),
          model: S.string({ description: '按模型过滤（channel.search）。' }),
          status: S.string({ description: '按状态过滤；字符串枚举，以实例为准（渠道为 enabled/disabled）。' }),
          type: S.integer({ description: '按渠道类型过滤（整数编码）。' }),
          tag: S.string({ description: '按标签过滤（渠道）。' }),
          tagMode: S.boolean({ description: '按标签模式过滤（渠道，tag_mode）。' }),
          startTimestamp: S.any({ description: 'stats：起始时间（Unix 秒或 ISO）；默认最近 24 小时。' }),
          endTimestamp: S.any({ description: 'stats：结束时间；默认当前时刻。' }),
          dryRun: S.boolean({ description: '只渲染将要发送的请求并回读目标，不发送写请求。' }),
          confirm: S.boolean({ description: '破坏性动作（D 档）必须为 true。' }),
          expect: S.string({ description: '破坏性动作必须回显目标名称；插件回读校验，不一致即中止。' }),
          timeoutMs: S.integer({ description: '请求超时（毫秒），默认 120000。' }),
        },
        { additionalProperties: false },
      ),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => render(value),
      },
      async execute(args, exec) {
        const resource = args.resource
        const action = args.action ?? 'list'
        try {
          const value = await callRegistry({
            resources: RESOURCES,
            resourceName: resource,
            actionName: action,
            args,
            deps,
            exec,
          })
          deps.record('newapi_admin', {
            api: 'admin',
            method: action === 'describe' ? 'GET' : undefined,
            path: `${resource}.${action}`,
            ok: true,
            durationMs: value.durationMs,
          })
          return {
            resource,
            action,
            dryRun: value.dryRun === true,
            sent: value.sent ?? null,
            targetLabel: value.targetLabel ?? null,
            count: value.count ?? null,
            total: value.total ?? null,
            page: value.page ?? null,
            pageSize: value.pageSize ?? null,
            items: value.items ?? null,
            data: value.data ?? null,
            description: value.description ?? null,
            text: value.text ?? null,
            message: value.message ?? null,
            durationMs: typeof value.durationMs === 'number' ? value.durationMs : 0,
            error: null,
          }
        } catch (error) {
          deps.record('newapi_admin', {
            api: 'admin',
            path: `${resource}.${action}`,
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
