//
// SPDX-FileCopyrightText: Contributors to the Gardener project
//
// SPDX-License-Identifier: Apache-2.0
//

import { EventEmitter } from 'node:events'
import { Store } from '@gardener-dashboard/kube-client'
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import defaultCache, { getCache } from '../lib/cache/index.js'
import config from '../lib/config/index.js'
import dispatcher from '../lib/io/dispatcher.js'

vi.mock('../lib/services/authorization.js', async importOriginal => ({
  ...await importOriginal(),
  canListProjects: vi.fn().mockResolvedValue(false),
  canListShoots: vi.fn().mockResolvedValue(true),
  canListResourceQuotas: vi.fn().mockResolvedValue(true),
  canListSeeds: vi.fn().mockResolvedValue(true),
  canListManagedSeedsInGardenNamespace: vi.fn().mockResolvedValue(true),
  canListShootsInGardenNamespace: vi.fn().mockResolvedValue(true),
}))

const userId = 'user@example.org'
const quotaKey = 'count/shoots.core.gardener.cloud'

function createInformer (items) {
  const informer = new EventEmitter()
  informer.store = new Store()
  informer.store.replace(items)
  return informer
}

function initializeWorkspace (name, { quota, managedShoot }) {
  const cache = getCache(`root:${name}`)
  const project = {
    metadata: { name, uid: `${name}-project` },
    spec: { namespace: 'garden', members: [{ kind: 'User', name: userId }] },
    status: { phase: 'Ready' },
  }
  const seed = { metadata: { name: 'seed', uid: `${name}-seed` } }
  const shoot = {
    metadata: {
      name: 'shared',
      namespace: 'garden',
      uid: `${name}-shoot`,
      labels: { 'shoot.gardener.cloud/status': 'unhealthy' },
    },
    spec: { seedName: 'seed' },
  }
  const shoots = [shoot]
  if (managedShoot !== shoot.metadata.name) {
    shoots.push({
      metadata: { name: managedShoot, namespace: 'garden', uid: `${name}-other-shoot` },
      spec: { seedName: 'seed' },
    })
  }
  const resources = {
    projects: [project],
    seeds: [seed],
    shoots,
    managedseeds: [{
      metadata: { name: 'managed', namespace: 'garden', uid: `${name}-managed` },
      spec: { shoot: { name: managedShoot } },
    }],
    resourcequotas: [{
      metadata: { name: 'quota', namespace: 'garden', uid: `${name}-quota` },
      status: { hard: { [quotaKey]: String(quota) }, used: { [quotaKey]: String(shoots.length) } },
    }],
  }
  const informers = Object.fromEntries(Object.entries(resources).map(([kind, items]) => [kind, createInformer(items)]))
  cache.initialize(informers)
  cache.indexProjectsByNamespace(informers.projects)
  cache.indexShootsByNamespace(informers.shoots)
  cache.indexShootsBySeedName(informers.shoots)
  cache.indexResourceQuotasByNamespace(informers.resourcequotas)
  for (const informer of Object.values(informers)) {
    for (const item of informer.store.list()) {
      informer.emit('add', item)
    }
  }
}

function createSocket (name) {
  const rooms = new Set()
  return {
    rooms,
    join (names) {
      for (const name of names) {
        rooms.add(name)
      }
    },
    data: {
      user: {
        id: userId,
        workspace: `root:${name}`,
        profiles: { canListSeeds: true, canListShoots: true, canGetManagedSeedAndShootInGardenNs: true },
      },
    },
  }
}

const notFound = expect.objectContaining({ code: 404, reason: 'NotFound' })

describe('workspace caches', () => {
  beforeAll(() => {
    initializeWorkspace('alpha', { quota: 4, managedShoot: 'shared' })
    initializeWorkspace('beta', { quota: 8, managedShoot: 'other' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the socket workspace for project membership, counts, quotas, and ticket classification', async () => {
    const originalTicketConfig = config.frontend.ticket
    config.frontend.ticket = { hideClustersWithLabels: ['suppress'] }
    vi.spyOn(defaultCache, 'getTicketCache').mockReturnValue({
      getIssuesForShoot: ({ projectName }) => projectName === 'alpha'
        ? [{ data: { labels: [{ name: 'suppress' }] } }]
        : [],
    })
    try {
      const alpha = createSocket('alpha')
      const beta = createSocket('beta')
      await Promise.all([dispatcher.subscribe(alpha, 'projectstats'), dispatcher.subscribe(beta, 'projectstats')])

      expect(dispatcher.synchronize(alpha, 'projectstats', ['alpha-project', 'beta-project'])).toEqual([
        expect.objectContaining({
          counts: { shootCount: 1, unhealthyShoots: { byExclusion: [0, 0, 0, 0, 1, 0, 0, 0] } },
          shootQuota: { hard: 4, used: 1 },
        }),
        notFound,
      ])
      expect(dispatcher.synchronize(beta, 'projectstats', ['alpha-project', 'beta-project'])).toEqual([
        notFound,
        expect.objectContaining({
          counts: { shootCount: 2, unhealthyShoots: { byExclusion: [1, 0, 0, 0, 0, 0, 0, 0] } },
          shootQuota: { hard: 8, used: 2 },
        }),
      ])
    } finally {
      config.frontend.ticket = originalTicketConfig
    }
  })

  it('uses the workspace header for seed stats and managed seed endpoints', async () => {
    const agent = await createAgent()
    const cookie = await fixtures.auth.createUser({ id: userId }).cookie
    const get = (path, name) => agent.get(path).set('cookie', cookie).set('workspace', `root:${name}`).expect(200)

    try {
      const alphaStats = await get('/api/seedstats?unhealthyFilterMask=0', 'alpha')
      expect(alphaStats.body).toEqual([expect.objectContaining({
        metadata: { name: 'seed', uid: 'alpha-seed' },
        counts: expect.objectContaining({ shootCount: 1 }),
      })])

      const betaStat = await get('/api/seedstats/seed?unhealthyFilterMask=0', 'beta')
      expect(betaStat.body).toEqual(expect.objectContaining({
        metadata: { name: 'seed', uid: 'beta-seed' },
        counts: expect.objectContaining({ shootCount: 2 }),
      }))

      const managedSeeds = await get('/api/namespaces/garden/managedseeds', 'alpha')
      expect(managedSeeds.body.map(seed => seed.metadata.uid)).toEqual(['alpha-managed'])

      const managedShoots = await get('/api/namespaces/garden/managedseed-shoots', 'beta')
      expect(managedShoots.body.map(shoot => shoot.metadata.uid)).toEqual(['beta-other-shoot'])
    } finally {
      await agent.close()
    }
  })

  it('limits seed stats and managed seed shoot synchronization to the socket workspace', async () => {
    const beta = createSocket('beta')
    await expect(dispatcher.synchronize(beta, 'seedstats', ['alpha-seed', 'beta-seed'], { unhealthyFilterMask: 0 })).resolves.toEqual([
      notFound,
      expect.objectContaining({ counts: expect.objectContaining({ shootCount: 2 }) }),
    ])
    expect(dispatcher.synchronize(beta, 'managedseed-shoots', ['alpha-shoot', 'beta-shoot', 'beta-other-shoot'])).toEqual([
      notFound,
      notFound,
      expect.objectContaining({ metadata: expect.objectContaining({ uid: 'beta-other-shoot' }) }),
    ])
  })
})
