/**
 * `channel` resource: the whole `/api/channel/` surface, writes included.
 *
 * Field names and quirks come from a live 0.9.x instance, not the docs (their
 * request schemas render empty):
 * - 列表里的 `key` 恒为空字符串，上游密钥不会回传，所以 view 只保留掩码；
 * - `status` 查询参数是字符串枚举（enabled / disabled …），与行里的数字 status
 *   不是一套编码：status=disabled 会命中 numeric status=3（自动禁用）的渠道；
 * - `auto_ban` 实测是 0/1 整数而不是布尔值，view 统一成 true/false；
 * - `fetch_models/{id}` 返回字符串数组（模型名），不是渠道对象。
 *
 * 写动作统一 `passthroughBody`：这些端点的请求体字段只有实例自己知道，与其猜
 * 一套字段表把用户挡在门外，不如按 fields 原样透传，并在 describe 里说明未验证。
 */

import { maskKey, splitList } from '../tools/common.js'
import { writeIssuedToken } from '../issued.js'
import { requireId } from './core.js'

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function text(value) {
  return typeof value === 'string' ? value : null
}

/** 渠道状态编码与令牌不同：3 在渠道里表示自动禁用，不是“已过期”。 */
function channelStatusLabel(status) {
  if (status === 1) return '启用'
  if (status === 2) return '禁用'
  if (status === 3) return '自动禁用'
  return typeof status === 'number' ? `状态 ${status}` : '未知'
}

/** `auto_ban` 的形态随版本变化：这里同时接受布尔与 0/1 整数。 */
function boolValue(value) {
  if (typeof value === 'boolean') return value
  if (value === 1) return true
  if (value === 0) return false
  return null
}

/** base_url 可能内嵌账号密码；对外只保留协议与主机，避免把凭据带进上下文。 */
function safeBaseUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const url = new URL(value)
    if (url.username.length > 0 || url.password.length > 0) return `${url.protocol}//${url.host}`
    return value
  } catch {
    return value
  }
}

export const channelResource = {
  name: 'channel',
  title: '渠道',
  scope: 'admin',
  summary:
    '渠道的完整运维面：列表/搜索/详情，创建/更新/复制/打标签/批量打标签，删除与清理，余额刷新、模型拉取与连通性测试。' +
    '写动作的字段按 fields 原样透传，未在真实站点验证。',
  note:
    '实测要点：列表里 key 恒为空字符串（不返回上游密钥）；status 查询参数是字符串枚举，disabled 会命中 status=3 的自动禁用渠道；' +
    'fetch_models 返回字符串数组。test/testAll 会真实请求上游并可能计费；失败时网关回 success=false，注册表会以 API_ERROR 报出原始 message。',
  readBack: { labelKeys: ['name', 'id'] },
  view(item) {
    const channel = item !== null && typeof item === 'object' ? item : {}
    return {
      id: number(channel.id),
      name: text(channel.name),
      type: number(channel.type),
      status: number(channel.status),
      statusLabel: channelStatusLabel(channel.status),
      group: text(channel.group),
      models: splitList(channel.models),
      priority: number(channel.priority),
      weight: number(channel.weight),
      baseUrl: safeBaseUrl(channel.base_url),
      balance: number(channel.balance),
      usedQuota: number(channel.used_quota),
      tag: text(channel.tag),
      autoBan: boolValue(channel.auto_ban),
      responseTime: number(channel.response_time),
      // 备注在实例上叫 remark；owner_remark 只是兼容旧版本的别名。
      ownerRemark: text(channel.remark) ?? text(channel.owner_remark),
      keyMasked: maskKey(channel.key),
    }
  },
  actions: {
    list: {
      method: 'GET',
      path: '/api/channel/',
      paged: true,
      tier: 'R',
      summary: '分页列出渠道（可按状态/类型/标签过滤）',
      query: { status: 'status', type: 'type', tag: 'tag', tagMode: 'tag_mode' },
    },
    search: {
      method: 'GET',
      path: '/api/channel/search',
      paged: true,
      tier: 'R',
      summary: '按关键词/分组/模型/状态搜索渠道',
      query: { keyword: 'keyword', group: 'group', model: 'model', status: 'status' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/channel/${requireId(args.id, 'channel.get')}`,
      tier: 'R',
      summary: '查看单个渠道',
    },
    create: {
      method: 'POST',
      path: '/api/channel/',
      tier: 'S',
      passthroughBody: true,
      summary: '新建渠道（字段未验证，fields 原样透传）',
    },
    update: {
      method: 'PUT',
      path: '/api/channel/',
      tier: 'S',
      passthroughBody: true,
      summary: '更新渠道（字段未验证，fields 原样透传；id 必须包含在 fields 里）',
    },
    delete: {
      method: 'DELETE',
      path: (args) => `/api/channel/${requireId(args.id, 'channel.delete')}`,
      tier: 'D',
      summary: '删除单个渠道（不可恢复）',
    },
    batchDelete: {
      method: 'POST',
      path: '/api/channel/batch',
      tier: 'D',
      summary: '批量删除渠道（不可恢复）',
      body: { ids: { type: 'json', description: '渠道 ID 数组，如 [1,2]。' } },
    },
    deleteDisabled: {
      method: 'DELETE',
      path: '/api/channel/disabled',
      tier: 'D',
      summary: '删除全部已禁用渠道（不可恢复）',
    },
    copy: {
      method: 'POST',
      path: (args) => `/api/channel/copy/${requireId(args.id, 'channel.copy')}`,
      tier: 'S',
      summary: '复制一个渠道',
    },
    tag: {
      method: 'PUT',
      path: '/api/channel/tag',
      tier: 'S',
      passthroughBody: true,
      summary: '按标签重命名/合并标签（字段未验证）',
    },
    tagEnable: {
      method: 'POST',
      path: '/api/channel/tag/enabled',
      tier: 'S',
      passthroughBody: true,
      summary: '启用某个标签下的全部渠道（字段未验证）',
    },
    tagDisable: {
      method: 'POST',
      path: '/api/channel/tag/disabled',
      tier: 'S',
      passthroughBody: true,
      summary: '禁用某个标签下的全部渠道（字段未验证）',
    },
    tagModels: {
      method: 'GET',
      path: '/api/channel/tag/models',
      tier: 'R',
      summary: '列出某个标签下用到的模型',
      query: { tag: 'tag' },
    },
    batchTag: {
      method: 'POST',
      path: '/api/channel/batch/tag',
      tier: 'S',
      passthroughBody: true,
      summary: '批量设置渠道标签（字段未验证）',
    },
    // 余额刷新是 GET，但会改写渠道上缓存的 balance，所以按可逆写而不是只读看待。
    balanceOne: {
      method: 'GET',
      path: (args) => `/api/channel/update_balance/${requireId(args.id, 'channel.balanceOne')}`,
      tier: 'S',
      summary: '刷新单个渠道的余额',
    },
    balanceAll: {
      method: 'GET',
      path: '/api/channel/update_balance',
      tier: 'S',
      summary: '刷新全部渠道的余额（会逐条请求上游，较慢）',
    },
    fetchModelsOne: {
      method: 'GET',
      path: (args) => `/api/channel/fetch_models/${requireId(args.id, 'channel.fetchModelsOne')}`,
      tier: 'R',
      summary: '拉取单个渠道上游的模型名列表（字符串数组）',
    },
    fetchModelsAll: {
      method: 'POST',
      path: '/api/channel/fetch_models',
      tier: 'R',
      passthroughBody: true,
      summary: '按给定渠道配置拉取上游模型名（字段未验证，只读取上游）',
    },
    modelList: {
      method: 'GET',
      path: '/api/channel/models',
      tier: 'R',
      summary: '列出全部渠道配置过的模型（对象数组）',
    },
    modelsEnabled: {
      method: 'GET',
      path: '/api/channel/models_enabled',
      tier: 'R',
      summary: '列出当前启用中的渠道覆盖的模型名（字符串数组）',
    },
    multiKey: {
      method: 'POST',
      path: '/api/channel/multi_key/manage',
      tier: 'S',
      passthroughBody: true,
      summary: '管理多渠道密钥（新增/启用/禁用等，字段未验证）',
    },
    fix: {
      method: 'POST',
      path: '/api/channel/fix',
      tier: 'S',
      passthroughBody: true,
      summary: '修复渠道配置（字段未验证，提交前请先 dryRun=true）',
    },
    test: {
      method: 'GET',
      path: (args) => `/api/channel/test/${requireId(args.id, 'channel.test')}`,
      tier: 'R',
      summary: '测试单个渠道连通性（真实请求上游，可能计费）',
    },
    testAll: {
      method: 'GET',
      path: '/api/channel/test',
      tier: 'R',
      summary: '测试全部渠道连通性（真实请求上游，可能计费，较慢）',
    },
    // 该端点返回上游明文密钥。破坏性档位要求先 confirm 再回读校验 expect，
    // 并且 readBack.labelKeys 里的 name 会先被读过一遍，避免拿到别的渠道的 key。
    // transform 把明文写进 0600 文件再交付：插件既有姿态是「密钥不进会话记录」，
    // 直接回显明文会让这条姿态在 newapi_admin 上破功。
    key: {
      method: 'POST',
      path: (args) => `/api/channel/${requireId(args.id, 'channel.key')}/key`,
      tier: 'D',
      summary: '读取渠道的上游明文密钥（明文写入 0600 文件交付，不回显会话）',
      async transform(data, args, ctx) {
        const candidate = typeof data === 'string' ? data : data?.key
        const plaintext = typeof candidate === 'string' ? candidate.trim() : ''
        if (plaintext.length === 0) {
          return {
            delivered: false,
            keyMasked: null,
            keyFile: null,
            hint: '网关没有返回密钥明文（该版本可能不允许读取，或渠道使用多密钥模式）。',
          }
        }
        let keyFile = null
        let hint
        try {
          keyFile = await writeIssuedToken({
            dir: ctx.settings.issuedDir,
            id: args.id,
            label: 'channel-key',
            name: `channel-${args.id}`,
            baseUrl: ctx.settings.baseUrl,
            key: plaintext,
          })
          hint = '完整密钥已写入该 0600 文件；交给需要的人后请删除文件，不要把内容贴回对话。'
        } catch (error) {
          hint = `写入密钥文件失败（${error instanceof Error ? error.message : String(error)}）；为避免密钥进入会话记录，本次不返回明文。`
        }
        return { delivered: keyFile !== null, keyMasked: maskKey(plaintext), keyFile, hint }
      },
    },
  },
}
