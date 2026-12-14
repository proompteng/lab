import { EventEmitter } from 'node:events'
import { Client } from 'pg'

import { agentsPostgresConnection } from '../server/db'
import { SwarmError } from './schema'
import { SWARM_CHANNEL } from './store'

const unavailable = () => new SwarmError(503, 'Swarm notifications disconnected; retry with the same cursor')

export const createSwarmSignals = (url: string) => {
  const events = new EventEmitter().setMaxListeners(0)
  let listener: Promise<Client> | undefined
  let client: Client | undefined

  const connect = async () => {
    const connection = new Client(agentsPostgresConnection(url))
    client = connection
    const disconnect = () => {
      if (client !== connection) return
      client = undefined
      listener = undefined
      events.emit('disconnect')
      void connection.end().catch(() => undefined)
    }
    connection.on('notification', (event) => {
      if (event.channel === SWARM_CHANNEL && event.payload) events.emit('board:' + event.payload)
    })
    connection.on('error', disconnect)
    connection.on('end', disconnect)
    try {
      await connection.connect()
      await connection.query('LISTEN ' + SWARM_CHANNEL)
      return connection
    } catch {
      disconnect()
      throw unavailable()
    }
  }

  return {
    async subscribe(uid: string, signal: AbortSignal) {
      const connection = await (listener ??= connect())
      signal.throwIfAborted()
      if (connection !== client) throw unavailable()
      let pending = false
      let disconnected = false
      let resume: (() => void) | undefined
      const event = 'board:' + uid
      const wake = () => {
        pending = true
        resume?.()
      }
      const disconnect = () => {
        disconnected = true
        resume?.()
      }
      events.on(event, wake)
      events.on('disconnect', disconnect)
      signal.addEventListener('abort', wake, { once: true })
      return {
        async next() {
          if (!pending && !disconnected && !signal.aborted) {
            await new Promise<void>((resolve) => {
              resume = resolve
            })
          }
          resume = undefined
          pending = false
          signal.throwIfAborted()
          if (disconnected) throw unavailable()
        },
        close() {
          events.off(event, wake)
          events.off('disconnect', disconnect)
          signal.removeEventListener('abort', wake)
        },
      }
    },
    async close() {
      await client?.end()
    },
  }
}

export type SwarmSignals = ReturnType<typeof createSwarmSignals>
