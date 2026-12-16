import { resolveStoreDb } from '../server/db'
import { runnerErrorMessage } from '../runner-redact'
import { ensureMigrations } from '../server/kysely-migrations'
import { createHindsightClient } from '../server/memory-knowledge'
import { refreshNextKnowledgePage } from '../server/memory-knowledge-pages'
import {
  claimKnowledgeEvent,
  configureKnowledgeBank,
  deferKnowledgeEvent,
  knowledgeStatus,
  processKnowledgeEvent,
} from '../server/memory-knowledge-projector'

const resolved = resolveStoreDb()
const db = resolved.db
if (!db) throw new Error('Agents database is required by the knowledge projector.')
await ensureMigrations(db)
const client = createHindsightClient()
await configureKnowledgeBank(client)
let stopping = false
let healthyAt = Date.now()
const server = Bun.serve({
  port: 9098,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/health/live') return new Response('ok')
    if (path === '/health/ready')
      return new Response('ok', { status: !stopping && Date.now() - healthyAt < 90_000 ? 200 : 503 })
    if (path === '/status' || path === '/metrics') {
      try {
        const status = await knowledgeStatus(db)
        return path === '/status'
          ? Response.json(status)
          : new Response(
              Object.entries(status)
                .map(([name, value]) => `agents_memory_knowledge_${name} ${value}`)
                .join('\n') + '\n',
              { headers: { 'content-type': 'text/plain; version=0.0.4' } },
            )
      } catch {
        return new Response('database unavailable', { status: 503 })
      }
    }
    return new Response('not found', { status: 404 })
  },
})

const run = async () => {
  while (!stopping) {
    try {
      const event = await claimKnowledgeEvent(db)
      healthyAt = Date.now()
      if (!event) {
        await Bun.sleep(1000)
        continue
      }
      try {
        await processKnowledgeEvent(db, client, event)
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'knowledge_projection_failed',
            id: event.id,
            type: error instanceof Error ? error.name : 'unknown',
          }),
        )
        await deferKnowledgeEvent(db, event)
      }
    } catch {
      console.error(JSON.stringify({ event: 'knowledge_projection_database_unavailable' }))
      await Bun.sleep(5000)
    }
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    stopping = true
  })
const pages = async () => {
  while (!stopping) {
    try {
      const status = await knowledgeStatus(db)
      if (status.current > 0) await refreshNextKnowledgePage(db)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'knowledge_page_refresh_failed',
          errorType: error instanceof Error ? error.name : typeof error,
          error: runnerErrorMessage(error).slice(0, 1000),
        }),
      )
    }
    await Bun.sleep(5000)
  }
}
await Promise.all([...Array.from({ length: 16 }, run), pages()])
await server.stop()
if (!resolved.shared) await db.destroy()
