//
// SPDX-FileCopyrightText: Contributors to the Gardener project
//
// SPDX-License-Identifier: Apache-2.0
//

import kubeClientModule from '@gardener-dashboard/kube-client'
import monitorModule from '@gardener-dashboard/monitor'
import cache, { getCache } from './cache/index.js'
import config from './config/index.js'
import * as watches from './watches/index.js'
import io from './io/index.js'
import logger from './logger/index.js'
const { createDashboardClient, abortWatcher } = kubeClientModule
const { monitorCache, monitorHttpServer, monitorInformer, monitorSocketIO } = monitorModule

function monitorCaches (informers, cache, workspace) {
  for (const [name, informer] of Object.entries(informers)) {
    const metricName = workspace ? `${workspace};${name}` : name
    monitorCache(metricName, () => informer.store.size)
    monitorInformer(metricName, informer)
  }
  const ticketCache = cache.getTicketCache()
  monitorCache(workspace ? `${workspace};github_issues` : 'github_issues', () => ticketCache.getIssueCount())
  monitorCache(workspace ? `${workspace};github_comments` : 'github_comments', () => ticketCache.getCommentCount())
}

class LifecycleHooks {
  constructor (client, kcpMode) {
    // KCP Mode
    this.kcpMode = kcpMode
    // client
    this.client = client
    // abort controller
    this.ac = new AbortController()
    // io instance
    this.io = undefined
    // workspace watchers
    this.watchers = {}
  }

  cleanup () {
    this.ac.abort()
    for (const watcher of Object.values(this.watchers)) {
      watcher.ac.abort()
    }
    abortWatcher()
    return new Promise(resolve => {
      if (this.io) {
        this.io.close(resolve)
      } else {
        resolve()
      }
    })
  }

  static createInformers (client) {
    return ResourceWatcher.createInformers(client)
  }

  beforeListen (server) {
    if (this.kcpMode) {
      logger.info('Starting watches in KCP workspace aware mode')
      const workspacesInformer = this.client['tenancy.kcp.io'].workspaces.informer()

      workspacesInformer.on('add', async workspace => {
        const workspacepath = `${workspace.spec.type.path}:${workspace.metadata.name}`
        logger.debug('Starting watches for workspace %s', workspacepath)
        const watcher = new ResourceWatcher(server, workspacepath, new AbortController())
        this.watchers[workspace.metadata.uid] = watcher
        const untilSynced = watcher.watchResourcesInWorkspace()
        this.io = watcher.io
        await untilSynced
      })

      workspacesInformer.on('delete', workspace => {
        const workspacepath = `${workspace.spec.type.path}:${workspace.metadata.name}`
        logger.debug('Stopping watches for workspace %s', workspacepath)
        const watcher = this.watchers[workspace.metadata.uid]
        if (watcher) {
          watcher.ac.abort()
          delete this.watchers[workspace.metadata.uid]
        }
      })

      // Start the informer with an abort controller if applicable
      workspacesInformer.run(this.ac.signal)

      monitorHttpServer(server)
      return
    }
    logger.info('Starting watches in regular mode')
    const watcher = new ResourceWatcher(server, undefined, this.ac, this.client)
    const untilSynced = watcher.watchResourcesInWorkspace(this.constructor.createInformers(this.client))
    this.io = watcher.io
    monitorHttpServer(server)
    return untilSynced
  }
}

class ResourceWatcher {
  constructor (server, workspace, ac, client = createDashboardClient({ id: `watch-${workspace}`, workspace })) {
    // server
    this.server = server
    // workspace
    this.workspace = workspace
    // client
    this.client = client
    // cache
    this.cache = workspace ? getCache(workspace) : cache
    // io instance
    this.io = undefined
    // abort controller
    this.ac = ac
  }

  watchResourcesInWorkspace (informers = this.constructor.createInformers(this.client)) {
    // initialize cache
    this.cache.initialize(informers)
    monitorCaches(informers, this.cache, this.workspace)
    this.cache.indexProjectsByNamespace(informers.projects)
    this.cache.indexShootsBySeedName(informers.shoots)
    this.cache.indexShootsByNamespace(informers.shoots)
    this.cache.indexResourceQuotasByNamespace(informers.resourcequotas)
    // run informers
    const untilHasSyncedList = []
    for (const informer of Object.values(informers)) {
      informer.run(this.ac.signal)
      untilHasSyncedList.push(informer.store.untilHasSynced)
    }
    // create io instance
    this.io = io(this.server, this.workspace)
    // register watches
    for (const [key, watch] of Object.entries(watches)) {
      const informer = informers[key] // eslint-disable-line security/detect-object-injection
      if (informer) {
        if (key === 'leases') {
          watch(this.io, informer, { signal: this.ac.signal, ...(this.workspace && { workspace: this.workspace }) })
        } else if (this.workspace) {
          watch(this.io, informer, { workspace: this.workspace })
        } else {
          watch(this.io, informer)
        }
      }
    }

    monitorSocketIO(this.workspace ? this.io.of(`/${this.workspace}`) : this.io)

    return Promise.all(untilHasSyncedList)
  }

  static createInformers (client) {
    const resourceKey = (group, resource) => `${group ?? ''}/${resource}`
    const resources = config.kubeClient?.reflector?.resources ?? []
    const reflectorOptionsByResource = new Map(
      resources.map(({ apiGroup, resource, ...options }) => [resourceKey(apiGroup, resource), options]),
    )
    const reflectorOptionsFor = observable => {
      const { group, names: { plural } } = observable.constructor
      return reflectorOptionsByResource.get(resourceKey(group, plural))
    }
    const gardenerResources = client['core.gardener.cloud']
    const seedManagementResources = client['seedmanagement.gardener.cloud']
    const coreResources = client.core
    const informers = {
      // core.gardener
      cloudprofiles: gardenerResources.cloudprofiles.informer(undefined, reflectorOptionsFor(gardenerResources.cloudprofiles)),
      controllerregistrations: gardenerResources.controllerregistrations.informer(undefined, reflectorOptionsFor(gardenerResources.controllerregistrations)),
      projects: gardenerResources.projects.informer(undefined, reflectorOptionsFor(gardenerResources.projects)),
      quotas: gardenerResources.quotas.informerAllNamespaces(undefined, reflectorOptionsFor(gardenerResources.quotas)),
      seeds: gardenerResources.seeds.informer(undefined, reflectorOptionsFor(gardenerResources.seeds)),
      shoots: gardenerResources.shoots.informerAllNamespaces(undefined, reflectorOptionsFor(gardenerResources.shoots)),
      // seedmanagement.gardener
      managedseeds: seedManagementResources.managedseeds.informer('garden', undefined, reflectorOptionsFor(seedManagementResources.managedseeds)),
      // core
      resourcequotas: coreResources.resourcequotas.informerAllNamespaces(undefined, reflectorOptionsFor(coreResources.resourcequotas)),
    }

    if (config.gitHub?.webhookSecret) {
      const informerOpts = { fieldSelector: 'metadata.name=gardener-dashboard-github-webhook' }
      const namespace = process.env.POD_NAMESPACE || 'garden'
      const leases = client['coordination.k8s.io'].leases
      informers.leases = leases.informer(namespace, informerOpts, reflectorOptionsFor(leases))
    }

    return informers
  }
}

export default () => {
  const kcpMode = config.kcpMode === true
  const client = createDashboardClient({ id: 'watch', ...(kcpMode && { workspace: 'root' }) })
  return new LifecycleHooks(client, kcpMode)
}

export { LifecycleHooks, ResourceWatcher }
