/**
 * The endpoint registry: one entry per resource, assembled from the domain
 * modules. Coverage grows here as data, not as extra tool definitions.
 */

import { userResource, groupResource } from './users.js'
import { modelResource, vendorResource, redemptionResource } from './catalog.js'
import { channelResource } from './channels.js'
import { tokenResource } from './tokens.js'
import { taskResource, statsResource, optionResource, ratioSyncResource } from './ops.js'
import { logResource } from './logs.js'

const ALL = [
  userResource,
  groupResource,
  modelResource,
  vendorResource,
  redemptionResource,
  channelResource,
  tokenResource,
  logResource,
  taskResource,
  statsResource,
  optionResource,
  ratioSyncResource,
]

export const RESOURCES = Object.fromEntries(ALL.map((resource) => [resource.name, resource]))

export const RESOURCE_NAMES = ALL.map((resource) => resource.name)

/** Every action across the registry, for coverage reporting and tests. */
export function allActions() {
  const rows = []
  for (const resource of ALL) {
    for (const [actionName, action] of Object.entries(resource.actions)) {
      rows.push({
        id: `${resource.name}.${actionName}`,
        resource: resource.name,
        action: actionName,
        tier: action.tier,
        method: action.method,
        path: typeof action.path === 'string' ? action.path : '(dynamic)',
        summary: action.summary ?? null,
      })
    }
  }
  return rows
}
