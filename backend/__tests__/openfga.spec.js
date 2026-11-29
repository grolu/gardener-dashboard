// SPDX-FileCopyrightText: Contributors to the Gardener project
//
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events'
import { mockRequest } from '@gardener-dashboard/request'
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { getCache } from '../lib/cache/index.js'
import openfga from '../lib/openfga/index.js'

vi.mock('../lib/config/index.js', async importOriginal => ({
  default: {
    ...(await importOriginal()).default,
    fgaApiUrl: 'https://fga.test',
    fgaStoreId: 'store',
    fgaApiToken: 'test-token',
  },
}))

describe('OpenFGA project workspaces', () => {
  const namespace = 'garden-shared'
  const alphaObject = 'gardener_project:root%3Aalpha/garden-shared'
  const betaObject = 'gardener_project:root%3Abeta/garden-shared'
  const defaultObject = 'gardener_project:garden-shared'

  beforeEach(() => {
    mockRequest.mockReset()
  })

  it('looks up grants in the project cache for the requested workspace', async () => {
    for (const [workspace, name] of [
      ['root:alpha', 'project-alpha'],
      ['root:beta', 'project-beta'],
      [undefined, 'project-default'],
    ]) {
      const informer = new EventEmitter()
      getCache(workspace).indexProjectsByNamespace(informer)
      informer.emit('add', { metadata: { name, uid: name }, spec: { namespace } })
    }
    mockRequest.mockResolvedValue({ objects: [alphaObject, defaultObject] })

    await expect(openfga.listProjects('user', { workspace: 'root:alpha' })).resolves.toEqual(['project-alpha'])
    await expect(openfga.listProjects('user', { workspace: 'root:beta' })).resolves.toEqual([])
    await expect(openfga.listProjects('user')).resolves.toEqual(['project-default'])
  })

  it('writes and checks relations with the same workspace-qualified project object', async () => {
    mockRequest.mockResolvedValue({})
    await openfga.writeProject(namespace, 'account', 'root:alpha')
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ ':path': '/stores/store/write' }),
      { writes: { tuple_keys: [{ object: alphaObject, relation: 'parent', user: 'account:account' }] } },
    )

    mockRequest.mockResolvedValue({ result: {} })
    await openfga.getDerivedResourceRules('user', namespace, undefined, 'root:beta')
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ ':path': '/stores/store/batch-check' }),
      {
        checks: expect.arrayContaining([expect.objectContaining({
          tuple_key: { object: betaObject, relation: 'gardener_project_delete', user: 'user:user' },
        })]),
      },
    )
  })
})
