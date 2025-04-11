//
// SPDX-FileCopyrightText: Contributors to the Gardener project
//
// SPDX-License-Identifier: Apache-2.0
//

import { Server } from 'socket.io'
import logger from '../logger/index.js'
import helper from './helper.js'
import dispatcher from './dispatcher.js'
import config from '../config/index.js'
import _ from 'lodash-es'

const workspaceServers = new WeakMap()

function init (httpServer, workspace) {
  const allowedOrigins = config.websocketAllowedOrigins
  if (!allowedOrigins?.length) {
    throw new Error('WebSocket allowed origins configuration is required')
  } else {
    logger.info('WebSocket allowed origins: %s', allowedOrigins.join(', '))
  }

  const allowAll = allowedOrigins.includes('*')
  if (allowAll) {
    const msg = config.isProd
      ? 'WebSocket allowing all origins (*) — this is unsafe in production. Restrict allowedOrigins.'
      : 'WebSocket allowing all origins (*) — OK for local/dev, but do not use in production.'
    logger.warn(msg)
  }

  let io = workspace ? workspaceServers.get(httpServer) : undefined

  if (!io) {
    io = new Server(httpServer, {
      path: '/api/events',
      serveClient: false,
      transports: ['websocket'],
      allowRequest: (req, callback) => {
        if (allowAll) {
          return callback(null, true)
        }
        const { origin } = req.headers
        if (!origin) {
          logger.warn('Socket connection rejected - request contains no origin')
          return callback(null, false)
        }
        const isAllowed = allowedOrigins.includes(origin)
        if (!isAllowed) {
          logger.warn('Socket connection from disallowed origin %s rejected', origin)
        }
        callback(null, isAllowed)
      },
    })
    if (workspace) {
      workspaceServers.set(httpServer, io)
    }
  }

  const handleConnection = async socket => {
    const socketId = socket.id
    const timeoutId = socket.data.timeoutId
    delete socket.data.timeoutId

    await helper.joinPrivateRoom(socket)

    const user = helper.getUserFromSocket(socket)
    if (_.get(user, ['profiles', 'canListSeeds'], false)) {
      await socket.join('seeds')
      logger.debug('Socket %s auto-joined seeds room', socket.id)
    }

    if (_.get(user, ['profiles', 'canGetManagedSeedAndShootInGardenNs'], false)) {
      await Promise.all([
        socket.join('managedseeds;garden'),
        socket.join('managedseed-shoots;garden'),
      ])
      logger.debug('Socket %s auto-joined managed seed garden rooms', socket.id)
    }

    // handle 'subscribe' events
    socket.on('subscribe', async (key, ...args) => {
      logger.debug('Socket %s subscribed to %s', socket.id, key)
      const hasCallback = typeof args[args.length - 1] === 'function'
      const done = hasCallback ? args.pop() : null
      try {
        await dispatcher.subscribe(socket, key, ...args)
        done?.({ statusCode: 200 })
      } catch (err) {
        logger.error('Socket %s subscribe error in workspace %s: %s', socket.id, workspace, err.message)
        const { statusCode = 500, name, message } = err
        done?.({ statusCode, name, message })
      }
    })

    // handle 'unsubscribe' events
    socket.on('unsubscribe', async (key, ...args) => {
      const hasCallback = typeof args[args.length - 1] === 'function'
      const done = hasCallback ? args.pop() : null
      try {
        await dispatcher.unsubscribe(socket, key)
        done?.({ statusCode: 200 })
      } catch (err) {
        logger.error('Socket %s unsubscribe error in workspace %s: %s', socket.id, workspace, err.message)
        const { statusCode = 500, name, message } = err
        done?.({ statusCode, name, message })
      }
    })

    // Handle 'synchronize' events
    socket.on('synchronize', async (key, ...args) => {
      const hasCallback = typeof args[args.length - 1] === 'function'
      const done = hasCallback ? args.pop() : null
      try {
        const items = await dispatcher.synchronize(socket, key, ...args)
        done?.({ statusCode: 200, items })
      } catch (err) {
        logger.error('Socket %s synchronize error in workspace %s: %s', socket.id, workspace, err.message)
        const { statusCode = 500, name, message } = err
        done?.({ statusCode, name, message })
      }
    })

    // Handle the 'disconnect' event
    socket.once('disconnect', reason => {
      clearTimeout(timeoutId)
      logger.debug('Socket %s disconnected from workspace %s. Reason: %s', socketId, workspace, reason)
    })
  }

  if (workspace) {
    // Each workspace gets its own namespace
    const nsp = io.of(`/${workspace}`)

    // middleware
    nsp.use(helper.authenticationMiddleware(workspace))

    // handle connections (see https://socket.io/docs/v4/server-application-structure)
    nsp.on('connection', handleConnection)

    return io
  } else {
    // middleware
    io.use(helper.authenticationMiddleware())

    // handle connections (see https://socket.io/docs/v4/server-application-structure)
    io.on('connection', handleConnection)

    // return io instance
    return io
  }
}

export default init
