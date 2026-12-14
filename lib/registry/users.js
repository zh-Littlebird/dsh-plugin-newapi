/**
 * `user` and `group` resources.
 *
 * Field names come from the shape a live `GET /api/user/` returns, not from
 * the documentation, whose request schemas render empty. Write actions are
 * declared but have not been exercised against a real site, and `describe`
 * says so.
 */

import { roleLabel } from '../tools/common.js'
import { requireId } from './core.js'

function userStatusLabel(status) {
  if (status === 1) return '启用'
  if (status === 2) return '禁用'
  if (status === 3) return '已删除'
  return status === null || status === undefined ? '未知' : `状态 ${status}`
}

const USER_FIELDS = {
  username: { type: 'string', description: '登录名。' },
  password: { type: 'string', description: '密码；新建时必填。' },
  displayName: { type: 'string', wire: 'display_name', description: '显示名。' },
  email: { type: 'string', description: '邮箱。' },
  role: { type: 'integer', enum: [1, 10, 100], description: '1=普通用户，10=管理员，100=Root。' },
  status: { type: 'integer', enum: [1, 2], description: '1=启用，2=禁用。' },
  quota: { type: 'integer', description: '额度（quota 单位）。' },
  group: { type: 'string', description: '用户分组。' },
  remark: { type: 'string', description: '备注。' },
  setting: { type: 'json', description: '用户设置（原样透传的 JSON）。' },
}

export const userResource = {
  name: 'user',
  title: '用户',
  scope: 'admin',
  summary: '管理员维护用户：列出、搜索、查看、新建、修改、启停用、删除，以及邀请额度转移。',
  note: '字段名按真实实例 GET /api/user/ 的响应形态推导；写动作未在真实站点验证过，首次写建议先传 dryRun=true 看请求体。',
  readBack: { labelKeys: ['username', 'display_name', 'id'] },
  view(item) {
    return {
      id: item.id ?? null,
      username: item.username ?? null,
      displayName: item.display_name ?? null,
      role: item.role ?? null,
      roleLabel: roleLabel(item.role),
      status: item.status ?? null,
      statusLabel: userStatusLabel(item.status),
      group: item.group ?? null,
      quota: item.quota ?? null,
      usedQuota: item.used_quota ?? null,
      requestCount: item.request_count ?? null,
      remark: item.remark ?? null,
      createdAt: item.created_at ?? null,
      lastLoginAt: item.last_login_at ?? null,
    }
  },
  actions: {
    list: { method: 'GET', path: '/api/user/', paged: true, tier: 'R', summary: '列出用户' },
    search: {
      method: 'GET',
      path: '/api/user/search',
      paged: true,
      tier: 'R',
      summary: '按关键词/分组/角色搜索用户',
      query: { keyword: 'keyword', group: 'group' },
    },
    get: {
      method: 'GET',
      path: (args) => `/api/user/${requireId(args.id, 'user.get')}`,
      tier: 'R',
      summary: '查看单个用户',
    },
    create: {
      method: 'POST',
      path: '/api/user/',
      tier: 'S',
      summary: '新建用户',
      body: {
        ...USER_FIELDS,
        username: { ...USER_FIELDS.username, required: true },
        password: { ...USER_FIELDS.password, required: true },
      },
    },
    update: {
      method: 'PUT',
      path: '/api/user/',
      tier: 'S',
      summary: '修改用户资料/角色/额度/分组',
      body: { id: { type: 'integer', required: true, description: '用户 ID。' }, ...USER_FIELDS },
    },
    manage: {
      method: 'POST',
      path: '/api/user/manage',
      tier: 'S',
      summary: '启用或禁用用户',
      body: {
        id: { type: 'integer', required: true, description: '用户 ID。' },
        action: { type: 'string', required: true, enum: ['enable', 'disable'], description: '启停用动作。' },
      },
    },
    delete: {
      method: 'DELETE',
      path: (args) => `/api/user/${requireId(args.id, 'user.delete')}`,
      tier: 'D',
      summary: '删除用户（不可恢复）',
    },
  },
}

export const groupResource = {
  name: 'group',
  title: '分组',
  scope: 'admin',
  summary: '分组与预填分组（prefill group）维护。',
  note: 'list 返回的是分组名字符串数组。prefill_group 在本实例返回 404，说明该站点版本未提供此端点。',
  actions: {
    list: { method: 'GET', path: '/api/group/', tier: 'R', summary: '列出全部分组名' },
    prefillList: { method: 'GET', path: '/api/group/prefill_group', tier: 'R', summary: '列出预填分组' },
    prefillCreate: {
      method: 'POST',
      path: '/api/group/prefill_group',
      tier: 'S',
      passthroughBody: true,
      summary: '新建预填分组（字段未验证，fields 原样透传）',
    },
    prefillUpdate: {
      method: 'PUT',
      path: '/api/group/prefill_group',
      tier: 'S',
      passthroughBody: true,
      summary: '更新预填分组（字段未验证）',
    },
    prefillDelete: {
      method: 'DELETE',
      path: (args) => `/api/group/prefill_group/${requireId(args.id, 'group.prefillDelete')}`,
      tier: 'D',
      summary: '删除预填分组',
    },
  },
}
