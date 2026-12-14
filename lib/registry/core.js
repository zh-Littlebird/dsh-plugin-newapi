/**
 * Endpoint registry core.
 *
 * Most of New API's management surface is ordinary CRUD: the endpoints differ
 * in path, field names and how dangerous they are, not in shape. Describing
 * those differences as data keeps the tool surface small while coverage grows
 * — a new endpoint is a registry row, not a new tool definition paid for in
 * every turn's prompt.
 *
 * A resource declares actions; an action declares its method, path, query
 * mapping, writable field table and risk tier:
 *
 *   actions: {
 *     list: { method: 'GET', path: '/api/user/', paged: true, tier: 'R' },
 *     create: {
 *       method: 'POST',
 *       path: '/api/user/',
 *       tier: 'S',
 *       body: { username: { type: 'string', required: true }, role: { type: 'integer' } },
 *     },
 *   }
 *
 * Field types: string / integer / number / boolean / list / json. `list` is
 * sent as a comma-separated string, which is how New API stores model and
 * group sets.
 */

import { NewApiError } from '../errors.js'
import { assertSuccess, listFrom, totalFrom } from '../admin.js'
import { redactValue } from '../redact.js'

const FIELD_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'list', 'json'])
const DEFAULT_PAGING = { page: 'p', pageSize: 'page_size' }

/** camelCase → snake_case; an explicit `wire` always wins. */
export function snake(name) {
  return name.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`)
}

/** Compile an action's writable field table. */
export function fieldTable(action) {
  const table = new Map()
  for (const [name, spec] of Object.entries(action.body ?? {})) {
    if (!FIELD_TYPES.has(spec.type)) {
      throw new Error(`${action.id ?? 'action'}: 字段 ${name} 的 type 不受支持（${String(spec.type)}）`)
    }
    table.set(name, { type: spec.type, wire: spec.wire ?? snake(name), ...spec })
  }
  return table
}

function checkValue(name, spec, value) {
  const violations = []
  const type = spec.type
  const fail = (expected) => violations.push(`fields.${name} 应为 ${expected}`)
  switch (type) {
    case 'string':
      if (typeof value !== 'string') fail('字符串')
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) fail('整数')
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('数字')
      break
    case 'boolean':
      if (typeof value !== 'boolean') fail('布尔值')
      break
    case 'list':
      if (!Array.isArray(value) && typeof value !== 'string') fail('字符串数组（如 ["a","b"]）')
      break
    case 'json':
      break
    default:
      fail('受支持的类型')
  }
  if (violations.length > 0) return violations
  if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
    violations.push(`fields.${name} 的取值必须是 ${JSON.stringify(spec.enum)} 之一`)
  }
  return violations
}

/** Assert a positive integer id, used by dynamic action paths. */
export function requireId(id, actionName) {
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    throw new NewApiError('INVALID_ARGS', `${actionName ?? '该动作'} 需要整数 id`, {
      hint: '先用 list 动作查出 id，再用 get 核对名称。',
    })
  }
  return id
}

/**
 * Validate `fields` against an action's field table. Unknown keys are rejected
 * with the allowed list, which is how the model discovers a resource without
 * paying for every field table up front.
 */
export function validateFields(fields, action) {
  if (action.passthroughBody === true) {
    if (fields === undefined) return []
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
      return ['fields 必须是对象']
    }
    return []
  }
  const table = fieldTable(action)
  const label = action.id ?? 'action'
  if (fields === undefined) {
    const missing = []
    for (const [name, spec] of table) {
      if (spec.required === true) missing.push(`fields.${name} 为必填项（${label}）`)
    }
    return missing
  }
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    return [`fields 必须是对象，例如 {"name":"demo"}（${label}）`]
  }
  const violations = []
  for (const [name, spec] of table) {
    if (spec.required === true && !Object.hasOwn(fields, name)) {
      violations.push(`fields.${name} 为必填项（${label}）`)
    }
  }
  for (const [name, value] of Object.entries(fields)) {
    const spec = table.get(name)
    if (spec === undefined) {
      const allowed = [...table.keys()]
      violations.push(
        `fields.${name} 不是 ${label} 允许的参数；允许字段：${allowed.length > 0 ? allowed.join('、') : '无（该动作没有请求体）'}`,
      )
      continue
    }
    violations.push(...checkValue(name, spec, value))
  }
  return violations
}

function convert(spec, value) {
  if (spec.type === 'list') {
    if (Array.isArray(value)) return value.map((entry) => String(entry)).filter((entry) => entry.length > 0).join(',')
    return String(value)
  }
  return value
}

/** Map validated `fields` onto the wire field names. */
export function buildBody(fields, action) {
  if (action.passthroughBody === true) return { ...(fields ?? {}) }
  const table = fieldTable(action)
  const body = {}
  for (const [name, value] of Object.entries(fields ?? {})) {
    const spec = table.get(name)
    if (spec === undefined) continue
    body[spec.wire] = convert(spec, value)
  }
  return body
}

/** Resolve an action path; dynamic paths receive the raw args. */
export function resolvePath(action, args) {
  const path = typeof action.path === 'function' ? action.path(args) : action.path
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new NewApiError('INVALID_ARGS', `${action.id ?? '该动作'} 无法解析请求路径`, {
      hint: '该动作需要 id 等定位参数，请先用 list 查出。',
    })
  }
  return path
}

/** Build the query string from declared arg→wire mappings plus paging. */
export function buildQuery(action, args) {
  const query = {}
  for (const [argName, wireName] of Object.entries(action.query ?? {})) {
    const value = args[argName]
    if (value === undefined) continue
    query[wireName] = value
  }
  if (action.paged === true) {
    const paging = { ...DEFAULT_PAGING, ...(action.paging ?? {}) }
    const page = typeof args.page === 'number' && args.page > 0 ? Math.floor(args.page) : 1
    const pageSize =
      typeof args.pageSize === 'number' && args.pageSize > 0 ? Math.min(100, Math.floor(args.pageSize)) : 20
    query[paging.page] = page
    query[paging.pageSize] = pageSize
  }
  return query
}

/** Labels used when a destructive action must prove which object it targets. */
function targetLabel(resource, data) {
  const readBack = resource.readBack
  if (readBack === undefined) return null
  for (const key of readBack.labelKeys) {
    if (typeof data?.[key] === 'string' && data[key].length > 0) return data[key]
    if (typeof data?.[key] === 'number') return String(data[key])
  }
  return null
}

function requireWrites(settings, action) {
  if (action.tier === 'R') return
  if (settings.config.allowManagementWrites === true) return
  throw new NewApiError('WRITES_DISABLED', '插件配置已禁止管理接口写操作', {
    hint: '请让用户把 allowManagementWrites 改为 true，或改用只读动作。',
  })
}

async function readTarget({ resource, action, args, admin, signal, timeoutMs }) {
  const getAction = resource.actions.get
  if (getAction === undefined || resource.readBack === undefined) return null
  if (typeof args.id !== 'number') return null
  try {
    const result = await admin.request({
      method: getAction.method,
      path: resolvePath(getAction, args),
      query: buildQuery(getAction, args),
      signal,
      timeoutMs,
    })
    const data = assertSuccess(result, `${resource.title}详情`)
    return { label: targetLabel(resource, data), data }
  } catch {
    // A failed read-back must not turn into a confusing second error; the
    // caller reports the original problem.
    return null
  }
}

function describeAction(resource, name, action) {
  const table = fieldTable(action)
  const bits = [`${name.padEnd(8)} ${action.tier}  ${action.method.padEnd(6)} ${typeof action.path === 'string' ? action.path : '(需要 id)'}`]
  if (typeof action.summary === 'string') bits.push(`   ${action.summary}`)
  if (action.body === undefined && action.passthroughBody === true) {
    bits.push('   字段：原样透传（该端点字段未在本站验证，请求体按 fields 直接发送）')
  }
  if (table.size > 0) {
    const fields = [...table.entries()].map(([fieldName, spec]) => {
      const required = spec.required === true ? '*' : ''
      const enumText = Array.isArray(spec.enum) ? `（${spec.enum.join('|')}）` : ''
      return `${fieldName}${required}:${spec.type}${enumText}`
    })
    bits.push(`   字段：${fields.join('  ')}`)
  }
  if (action.tier === 'D') bits.push('   破坏性：需要 confirm=true，并按 readBack 回读校验 expect')
  return bits.join('\n')
}

/** Render the `describe` payload for one resource. */
export function describeResource(resource) {
  const header = [
    `资源 ${resource.name}（${resource.title}）  权限面：${resource.scope ?? 'admin'}`,
    resource.summary ?? '',
    resource.note === undefined ? '' : `注意：${resource.note}`,
  ].filter((line) => line.length > 0)
  const actions = Object.entries(resource.actions).map(([name, action]) => describeAction(resource, name, action))
  return {
    text: [...header, '', '动作：', ...actions].join('\n'),
    json: {
      resource: resource.name,
      title: resource.title,
      scope: resource.scope ?? 'admin',
      summary: resource.summary ?? null,
      actions: Object.entries(resource.actions).map(([name, action]) => ({
        name,
        tier: action.tier,
        method: action.method,
        path: typeof action.path === 'string' ? action.path : '(dynamic)',
        summary: action.summary ?? null,
        fields: [...fieldTable(action).entries()].map(([fieldName, spec]) => ({
          name: fieldName,
          wire: spec.wire,
          type: spec.type,
          required: spec.required === true,
          enum: Array.isArray(spec.enum) ? spec.enum : null,
          description: spec.description ?? null,
        })),
      })),
    },
  }
}

/**
 * Run one registry action.
 *
 * Order matters: validate, gate the tier, resolve the target for destructive
 * actions, honour `dryRun`, then send. `dryRun` returns the exact request that
 * would have been sent, including the target's current label.
 */
export async function callRegistry(options) {
  const { resources, resourceName, actionName, args, deps, exec } = options
  const resource = resources[resourceName]
  if (resource === undefined) {
    throw new NewApiError('INVALID_ARGS', `未知资源：${String(resourceName)}`, {
      hint: `可选资源：${Object.keys(resources).join('、')}。先用 action="describe" 查看某个资源的动作与字段。`,
    })
  }
  if (actionName === 'describe') {
    const described = describeResource(resource)
    return {
      resource: resource.name,
      action: 'describe',
      description: described.json,
      text: described.text,
      durationMs: 0,
    }
  }
  const action = resource.actions[actionName]
  if (action === undefined) {
    throw new NewApiError('INVALID_ARGS', `资源 ${resource.name} 不支持动作 ${String(actionName)}`, {
      hint: `可用动作：${Object.keys(resource.actions).join('、')}；字段与用法见 action="describe"。`,
    })
  }
  action.id = `${resource.name}.${actionName}`
  const violations = validateFields(args.fields, action)
  if (violations.length > 0) {
    throw new NewApiError('INVALID_ARGS', `参数不合法：${violations.join('；')}`, {
      hint: `先用 action="describe" 并传 resource="${resource.name}" 查看 ${actionName} 的字段表。`,
    })
  }

  const { settings, admin } = await deps.context()
  requireWrites(settings, action)
  // `prepare` may fill defaults (a default time window) or normalize formats.
  const prepared = typeof action.prepare === 'function' ? await action.prepare(args) : args
  const path = resolvePath(action, prepared)
  const query = buildQuery(action, prepared)
  // A passthrough action has no field table of its own, so its body is exactly
  // `fields`. Keying this on `action.body` alone silently dropped the whole
  // request body for every passthrough action.
  const body =
    action.body === undefined && action.passthroughBody !== true
      ? undefined
      : buildBody(prepared.fields, action)

  let target = null
  if (action.tier === 'D') {
    // `dryRun` writes nothing, so it is the safe way to inspect a destructive
    // action before confirming it: no confirm/expect required, but an `expect`
    // that contradicts the read-back is still a mistake worth stopping on.
    const dryRun = args.dryRun === true
    if (!dryRun && args.confirm !== true) {
      throw new NewApiError('CONFIRM_REQUIRED', `${action.id} 是破坏性操作，需要显式确认`, {
        hint: '先向用户说明目标与影响，再传 confirm=true 重试；建议同时传 expect 以免删错对象。也可以先 dryRun=true 看目标回读。',
      })
    }
    target = await readTarget({ resource, action, args, admin, signal: exec.signal, timeoutMs: args.timeoutMs })
    if (!dryRun && resource.readBack !== undefined && args.expect === undefined) {
      throw new NewApiError('CONFIRM_REQUIRED', `${action.id} 需要 expect 回显目标名称`, {
        hint: `请把要操作的${resource.title}名称放进 expect（当前目标：${target?.label ?? '读取不到，请先用 get 确认'}）。`,
      })
    }
    if (args.expect !== undefined && target?.label !== null && target?.label !== undefined && args.expect !== target.label) {
      throw new NewApiError('TARGET_MISMATCH', `目标不匹配：expect=${args.expect}，实际为 ${target.label}`, {
        hint: '已中止，没有发送任何写请求。请先用 get 核对 id 与名称。',
      })
    }
  }

  if (args.dryRun === true) {
    return {
      resource: resource.name,
      action: actionName,
      dryRun: true,
      sent: { method: action.method, path, query, body: redactValue(body ?? null) },
      targetLabel: target?.label ?? null,
      count: null,
      total: null,
      page: null,
      pageSize: null,
      items: null,
      data: null,
      message: null,
      durationMs: 0,
    }
  }

  // Last gate before the request leaves: useful for actions whose field names
  // are only knowable from the instance (system options).
  if (typeof action.beforeSend === 'function') {
    await action.beforeSend(prepared, { admin, settings, signal: exec.signal, timeoutMs: args.timeoutMs })
  }

  const startedAt = Date.now()
  const result = await admin.request({
    method: action.method,
    path,
    query,
    body,
    signal: exec.signal,
    timeoutMs: args.timeoutMs,
  })
  const raw = assertSuccess(result, `${resource.title}·${actionName}`)
  // A transform may be async: delivering a secret writes it to a 0600 file and
  // must never echo the plaintext back into the transcript.
  const data =
    typeof action.transform === 'function' ? await action.transform(raw, prepared, { settings, admin, exec }) : raw
  const paged = action.paged === true
  const paging = { ...DEFAULT_PAGING, ...(action.paging ?? {}) }
  const viewOf = typeof resource.view === 'function' ? resource.view : (item) => redactValue(item)
  const items = paged ? listFrom(data).map(viewOf) : null
  return {
    resource: resource.name,
    action: actionName,
    dryRun: false,
    sent: { method: action.method, path, query, body: redactValue(body ?? null) },
    targetLabel: target?.label ?? null,
    count: items === null ? null : items.length,
    total: paged ? totalFrom(data, items.length) : null,
    page: paged ? query[paging.page] : null,
    pageSize: paged ? query[paging.pageSize] : null,
    items,
    data: paged || action.returns === 'none' ? null : redactValue(data),
    message: typeof result.message === 'string' && result.message.length > 0 ? result.message : null,
    durationMs: Date.now() - startedAt,
  }
}
