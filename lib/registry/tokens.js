/**
 * `token` resource.
 *
 * 令牌列表里的 `key` 是明文（渠道列表相反，那里恒为空字符串），所以 view 一律
 * 过 maskKey，不让完整密钥进入模型上下文。
 *
 * 写动作只开放 update 与 batchDelete：新建令牌要一次性把明文密钥交给用户，
 * `newapi_tokens` 工具已经承担了「写 0600 文件 + 提示轮换」的整套流程，注册表
 * 不适合重复实现它。
 *
 * 这里没有 `usage` 动作：`/api/usage/token/` 属于 TokenAuth（sk- 密钥）认证面，
 * 用管理访问令牌调用必然 401，登记进注册表只会误导。按令牌/模型看用量请改用
 * `newapi_admin` resource="stats" action="dataAll"（按模型聚合）或 `newapi_logs`
 * 按 tokenName 过滤。
 */

import { maskKey, statusLabel } from '../tools/common.js'
import { requireId } from './core.js'

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function text(value) {
  return typeof value === 'string' ? value : null
}

export const tokenResource = {
  name: 'token',
  title: '令牌',
  scope: 'admin',
  summary:
    '令牌的列表/搜索/详情、修改与批量删除；密钥始终掩码。' +
    '不含 usage 动作：/api/usage/token/ 属 TokenAuth（sk- 密钥）认证面，管理访问令牌调用必然 401；' +
    '按模型看用量用 resource="stats" action="dataAll"，按令牌看日志用 `newapi_logs` 的 tokenName 过滤。',
  note:
    '实测 `/api/usage/token/` 属于 TokenAuth（sk- 密钥）认证面，管理访问令牌调用必然 401，因此本资源不提供 usage 动作；' +
    '按模型看用量用 `newapi_admin` resource="stats" action="dataAll"，按令牌看日志用 `newapi_logs` 的 tokenName 过滤。' +
    'update 的字段名按真实实例 GET /api/token/ 的响应形态映射（snake_case wire）；batchDelete 端点按 New API 惯例声明，未在真实站点验证。',
  readBack: { labelKeys: ['name', 'id'] },
  view(item) {
    const token = item !== null && typeof item === 'object' ? item : {}
    return {
      id: number(token.id),
      name: text(token.name),
      keyMasked: maskKey(token.key),
      status: number(token.status),
      statusLabel: statusLabel(token.status),
      group: text(token.group),
      remainQuota: number(token.remain_quota),
      usedQuota: number(token.used_quota),
      unlimitedQuota: typeof token.unlimited_quota === 'boolean' ? token.unlimited_quota : null,
      expiredTime: number(token.expired_time),
      createdTime: number(token.created_time),
      accessedTime: number(token.accessed_time),
      modelLimits: text(token.model_limits),
      allowIps: text(token.allow_ips),
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/token/', paged: true, tier: 'R', summary: '分页列出当前用户的令牌' },
    search: {
      method: 'GET',
      path: '/api/token/search',
      paged: true,
      tier: 'R',
      summary: '按关键词搜索令牌',
      query: { keyword: 'keyword' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/token/${requireId(args.id, 'token.get')}`,
      tier: 'R',
      summary: '查看单个令牌',
    },
    update: {
      method: 'PUT',
      path: '/api/token/',
      tier: 'S',
      summary: '修改令牌（改名/额度/过期/分组/模型白名单/IP 白名单）',
      body: {
        id: { type: 'integer', required: true, description: '令牌 ID。' },
        name: { type: 'string', description: '令牌名称。' },
        status: { type: 'integer', enum: [1, 2], description: '1=启用，2=禁用。' },
        expiredTime: { type: 'integer', wire: 'expired_time', description: '过期时间（Unix 秒），-1 为永不过期。' },
        remainQuota: { type: 'integer', wire: 'remain_quota', description: '剩余额度（quota 单位）。' },
        unlimitedQuota: { type: 'boolean', wire: 'unlimited_quota', description: '是否无限额度。' },
        modelLimits: { type: 'json', wire: 'model_limits', description: '模型白名单（逗号分隔字符串或数组）。' },
        modelLimitsEnabled: { type: 'boolean', wire: 'model_limits_enabled', description: '是否启用模型白名单。' },
        allowIps: { type: 'string', wire: 'allow_ips', description: 'IP 白名单，逗号或换行分隔。' },
        group: { type: 'string', description: '令牌分组，留空用用户默认分组。' },
      },
    },
    batchDelete: {
      method: 'POST',
      path: '/api/token/batch',
      tier: 'D',
      summary: '批量删除令牌（不可恢复，使用该令牌的应用会立即失败）',
      body: { ids: { type: 'json', description: '令牌 ID 数组，如 [7,8]。' } },
    },
  },
}
