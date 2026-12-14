/**
 * `model`, `vendor` and `redemption` resources.
 *
 * Model metadata is where "why is this channel failing on ratio" gets answered,
 * so its view normalizes the two shapes a live instance returns for the
 * endpoint list: `supported_endpoints` (array) and `endpoints` (JSON string).
 */

import { requireId } from './core.js'

function endpointsOf(item) {
  if (Array.isArray(item.supported_endpoints)) {
    return item.supported_endpoints.map((entry) => String(entry))
  }
  if (typeof item.endpoints === 'string' && item.endpoints.trim().length > 0) {
    try {
      const parsed = JSON.parse(item.endpoints)
      return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : []
    } catch {
      return []
    }
  }
  return []
}

function channelsOf(item) {
  if (!Array.isArray(item.bound_channels)) return []
  return item.bound_channels
    .map((entry) => (entry !== null && typeof entry === 'object' ? `${entry.name ?? '?'}#${entry.type ?? '?'}` : null))
    .filter((entry) => entry !== null)
}

const MODEL_FIELDS = {
  modelName: { type: 'string', wire: 'model_name', description: '模型名（网关对外暴露的名字）。' },
  description: { type: 'string', description: '备注/描述。' },
  tags: { type: 'string', description: '标签，逗号分隔。' },
  supportedEndpoints: { type: 'json', wire: 'supported_endpoints', description: '支持的端点数组，如 ["openai"]。' },
  enableGroups: { type: 'json', wire: 'enable_groups', description: '可用分组数组，如 ["default","vip"]。' },
  quotaTypes: { type: 'json', wire: 'quota_types', description: '计费类型数组。' },
  nameRule: { type: 'integer', wire: 'name_rule', description: '名称匹配规则（整数编码，以实例为准）。' },
  syncOfficial: { type: 'integer', wire: 'sync_official', description: '是否同步官方倍率。' },
  status: { type: 'integer', enum: [1, 2], description: '1=启用，2=禁用。' },
  vendorId: { type: 'integer', wire: 'vendor_id', description: '供应商 ID。' },
}

export const modelResource = {
  name: 'model',
  title: '模型元数据',
  scope: 'admin',
  summary: '维护 /api/models 的模型元数据（可见性、可用分组、端点、供应商），用于解释倍率/价格与渠道测试失败。',
  note: '列表里 supported_endpoints(数组) 与 endpoints(JSON 字符串) 两种形态并存，view 已归一化为 supportedEndpoints。写动作未在真实站点验证。',
  readBack: { labelKeys: ['model_name', 'id'] },
  view(item) {
    return {
      id: item.id ?? null,
      modelName: item.model_name ?? null,
      description: item.description ?? null,
      tags: item.tags ?? null,
      status: item.status ?? null,
      syncOfficial: item.sync_official ?? null,
      vendorId: item.vendor_id ?? null,
      supportedEndpoints: endpointsOf(item),
      enableGroups: Array.isArray(item.enable_groups) ? item.enable_groups.map((entry) => String(entry)) : [],
      quotaTypes: Array.isArray(item.quota_types) ? item.quota_types : [],
      nameRule: item.name_rule ?? null,
      hasMetadata: item.has_metadata ?? null,
      configuredChannelCount: item.configured_channel_count ?? null,
      squareState: item.square_state ?? null,
      boundChannels: channelsOf(item),
      createdTime: item.created_time ?? null,
      updatedTime: item.updated_time ?? null,
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/models/', paged: true, tier: 'R', summary: '列出模型元数据' },
    search: {
      method: 'GET',
      path: '/api/models/search',
      paged: true,
      tier: 'R',
      summary: '按关键词/分组搜索模型元数据',
      query: { keyword: 'keyword', group: 'group' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/models/${requireId(args.id, 'model.get')}`,
      tier: 'R',
      summary: '查看单个模型元数据',
    },
    missing: {
      method: 'GET',
      path: '/api/models/missing',
      tier: 'R',
      summary: '列出渠道在用但没有元数据的模型（空结果表示没有缺失）',
      returns: 'none',
    },
    create: {
      method: 'POST',
      path: '/api/models/',
      tier: 'S',
      summary: '新建模型元数据',
      body: { ...MODEL_FIELDS, modelName: { ...MODEL_FIELDS.modelName, required: true } },
    },
    update: {
      method: 'PUT',
      path: '/api/models/',
      tier: 'S',
      summary: '更新模型元数据（倍率/可见性/分组）',
      body: { id: { type: 'integer', required: true, description: '元数据 ID。' }, ...MODEL_FIELDS },
    },
    delete: {
      method: 'DELETE',
      path: (args) => `/api/models/${requireId(args.id, 'model.delete')}`,
      tier: 'D',
      summary: '删除模型元数据（不可恢复）',
    },
    syncPreview: {
      method: 'GET',
      path: '/api/models/sync_upstream/preview',
      tier: 'R',
      summary: '预览上游模型同步差异（对照组）',
      query: { group: 'group' },
    },
    sync: {
      method: 'POST',
      path: '/api/models/sync_upstream',
      tier: 'S',
      passthroughBody: true,
      summary: '执行上游模型同步（字段未验证，fields 原样透传）',
    },
  },
}

export const vendorResource = {
  name: 'vendor',
  title: '供应商',
  scope: 'admin',
  summary: '模型供应商的增删改查。',
  note: '写动作字段未在本站验证，统一原样透传 fields。',
  readBack: { labelKeys: ['name', 'id'] },
  view(item) {
    return {
      id: item.id ?? null,
      name: item.name ?? null,
      description: item.description ?? null,
      icon: item.icon ?? null,
      status: item.status ?? null,
      createdTime: item.created_time ?? null,
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/vendors/', paged: true, tier: 'R', summary: '列出供应商' },
    search: {
      method: 'GET',
      path: '/api/vendors/search',
      paged: true,
      tier: 'R',
      summary: '按关键词搜索供应商',
      query: { keyword: 'keyword' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/vendors/${requireId(args.id, 'vendor.get')}`,
      tier: 'R',
      summary: '查看单个供应商',
    },
    create: {
      method: 'POST',
      path: '/api/vendors/',
      tier: 'S',
      passthroughBody: true,
      summary: '新建供应商（字段未验证）',
    },
    update: {
      method: 'PUT',
      path: '/api/vendors/',
      tier: 'S',
      passthroughBody: true,
      summary: '更新供应商（字段未验证）',
    },
    delete: {
      method: 'DELETE',
      path: (args) => `/api/vendors/${requireId(args.id, 'vendor.delete')}`,
      tier: 'D',
      summary: '删除供应商',
    },
  },
}

export const redemptionResource = {
  name: 'redemption',
  title: '兑换码',
  scope: 'admin',
  summary: '兑换码的增删改查与失效码清理。',
  note: '创建字段按 New API 惯例声明（name/quota/count/expired_time），写入未在真实站点验证。',
  readBack: { labelKeys: ['name', 'id'] },
  view(item) {
    return {
      id: item.id ?? null,
      name: item.name ?? null,
      key: typeof item.key === 'string' ? `${item.key.slice(0, 4)}***` : null,
      status: item.status ?? null,
      quota: item.quota ?? null,
      count: item.count ?? null,
      usedUserId: item.used_user_id ?? null,
      createdTime: item.created_time ?? null,
      redeemedTime: item.redeemed_time ?? null,
      expiredTime: item.expired_time ?? null,
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/redemption/', paged: true, tier: 'R', summary: '列出兑换码' },
    search: {
      method: 'GET',
      path: '/api/redemption/search',
      paged: true,
      tier: 'R',
      summary: '按关键词搜索兑换码',
      query: { keyword: 'keyword' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/redemption/${requireId(args.id, 'redemption.get')}`,
      tier: 'R',
      summary: '查看单个兑换码',
    },
    create: {
      method: 'POST',
      path: '/api/redemption/',
      tier: 'S',
      summary: '生成兑换码',
      body: {
        name: { type: 'string', description: '名称/备注。' },
        quota: { type: 'integer', required: true, description: '每个兑换码兑换的额度。' },
        count: { type: 'integer', description: '生成数量，默认 1。' },
        expiredTime: { type: 'integer', wire: 'expired_time', description: '过期时间（Unix 秒），-1 为永不过期。' },
      },
    },
    update: {
      method: 'PUT',
      path: '/api/redemption/',
      tier: 'S',
      passthroughBody: true,
      summary: '更新兑换码（字段未验证）',
    },
    deleteInvalid: {
      method: 'DELETE',
      path: '/api/redemption/invalid',
      tier: 'D',
      summary: '删除全部失效兑换码',
    },
    delete: {
      method: 'DELETE',
      path: (args) => `/api/redemption/${requireId(args.id, 'redemption.delete')}`,
      tier: 'D',
      summary: '删除单个兑换码',
    },
  },
}
