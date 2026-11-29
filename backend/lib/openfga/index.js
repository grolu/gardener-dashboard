//
// SPDX-FileCopyrightText: 2024 SAP SE or an SAP affiliate company and Gardener contributors
//
// SPDX-License-Identifier: Apache-2.0
//

import _ from 'lodash-es'
import request from '@gardener-dashboard/request'
import config from '../config/index.js'
import logger from '../logger/index.js'
import { getCache } from '../cache/index.js'
import getPermissionMappings from './permissionMappings.js'

const { extend } = request

const {
  fgaApiUrl,
  fgaStoreId,
  fgaApiToken,
  fgaAuthorizationModelId,
} = config

const fgaClient = fgaApiUrl && fgaStoreId && fgaApiToken
  ? extend({
    url: `${fgaApiUrl}/stores/${fgaStoreId}`,
    responseType: 'json',
    auth: {
      bearer: fgaApiToken,
    },
  })
  : null

const projectType = 'gardener_project'

function projectPrefix (workspace) {
  const scope = workspace ? `${encodeURIComponent(workspace)}/` : ''
  return `${projectType}:${scope}`
}

function projectObject (namespace, workspace) {
  return `${projectPrefix(workspace)}${encodeURIComponent(namespace)}`
}

function writeProject (namespace, accountId, workspace) {
  return fgaClient.request('write', {
    method: 'POST',
    json: {
      writes: {
        tuple_keys: [
          {
            object: projectObject(namespace, workspace),
            relation: 'parent',
            user: `account:${accountId}`,
          },
        ],
      },
    },
  })
}

function deleteProject (namespace, accountId, workspace) {
  return fgaClient.request('write', {
    method: 'POST',
    json: {
      deletes: {
        tuple_keys: [
          {
            object: projectObject(namespace, workspace),
            relation: 'parent',
            user: `account:${accountId}`,
          },
        ],
      },
    },
  })
}

async function listProjects (username, { relation = 'viewer', workspace } = {}) {
  const { objects = [] } = await fgaClient.request('list-objects', {
    method: 'POST',
    json: {
      user: `user:${username}`,
      relation,
      type: projectType,
    },
  })
  logger.debug('OpenFGA list projects response objects: %s', objects)
  const projects = []
  const prefix = projectPrefix(workspace)
  const cache = getCache(workspace)
  for (const object of objects) {
    if (!object.startsWith(prefix)) {
      continue
    }
    const namespace = object.slice(prefix.length)
    if (!namespace || namespace.includes('/')) {
      continue
    }
    try {
      const project = cache.findProjectByNamespace(namespace)
      projects.push(project.metadata.name)
    } catch (err) {
      logger.debug('OpenFGA gardener project "%s" not found', namespace)
    }
  }
  return projects
}

function batchCheck (checks) {
  const body = {
    checks,
  }

  if (fgaAuthorizationModelId) {
    body.authorization_model_id = fgaAuthorizationModelId
  }

  return fgaClient.request('batch-check', {
    method: 'POST',
    json: body,
  })
}

async function getDerivedResourceRules (username, namespace, accountId, workspace) {
  const permissionMappings = getPermissionMappings(accountId, namespace && projectObject(namespace, workspace))
  if (_.isEmpty(permissionMappings)) {
    logger.debug('No permission mappings for user "%s", account "%s", namespace "%s"', username, accountId, namespace)
    return []
  }

  const checks = permissionMappings.map(({ correlationId, relation, object }) => ({
    tuple_key: {
      user: `user:${username}`,
      relation,
      object,
    },
    correlation_id: correlationId,
  }))

  let fgaResult
  try {
    const response = await batchCheck(checks)
    fgaResult = response.result
    logger.debug('OpenFGA batch check result: %s', JSON.stringify(fgaResult))
  } catch (error) {
    logger.error('Error performing batch permission checks:', error)
    throw new Error('Error performing batch permission checks')
  }

  const isAllowed = ({ correlationId }) => {
    return _.get(fgaResult, [correlationId, 'allowed'], false)
  }

  return _
    .chain(permissionMappings)
    .filter(isAllowed)
    .map(({ verbs, apiGroups, resources }) => ({ verbs, apiGroups, resources }))
    .value()
}

export default {
  client: fgaClient,
  listProjects,
  writeProject,
  deleteProject,
  getDerivedResourceRules,
}
