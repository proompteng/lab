import { Pool } from 'pg'

import { createHistoryRelay } from '../command-history/relay'
import { commandStore } from '../command-history/store'
import { createKyselyDb } from '../server/db'
import { validateMemoryConfig } from '../server/memory-config'
import { createPostgresMemoriesStore } from '../server/memory-notes-store'
import { createHindsightClient, knowledgeEnabled } from '../server/memory-knowledge'
import { createMemoryMcpIdentityVerifier } from '../server/mcp-run-identity'
import { baynResearchWriterPoolConfig, MEMORY_MCP_GATEWAY } from './config'
import { createResearchExperimentUpsert } from './research-experiments'
import { createMemoryMcpHandler, maxMemoryMcpRequestBytes } from './server'

const namespaces = (process.env.AGENTS_MEMORY_MCP_NAMESPACES ?? '').split(',').map((name) => name.trim())
if (namespaces.some((name) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name))) {
  throw new Error('AGENTS_MEMORY_MCP_NAMESPACES must list the allowed AgentRun namespaces')
}

validateMemoryConfig()
const history =
  process.env.AGENTS_ATUIN_HOME && process.env.AGENTS_ATUIN_URL
    ? commandStore(process.env.AGENTS_ATUIN_HOME, process.env.AGENTS_ATUIN_URL, '/var/run/secrets/atuin-account')
    : undefined
const relay =
  history && process.env.AGENTS_ATUIN_RELAY === 'enabled'
    ? Bun.serve({
        port: 8081,
        idleTimeout: 45,
        maxRequestBodySize: 65_536,
        fetch: createHistoryRelay(history),
      })
    : undefined
const writerPoolConfig = baynResearchWriterPoolConfig(process.env.BAYN_RESEARCH_WRITER_DATABASE_URL, process.env)
const writerPool = writerPoolConfig ? new Pool(writerPoolConfig) : undefined
writerPool?.on('error', () => console.warn(`[${MEMORY_MCP_GATEWAY}] Bayn research writer idle connection failed`))
const store = createPostgresMemoriesStore({ createDb: createKyselyDb })
const handler = createMemoryMcpHandler({
  verify: createMemoryMcpIdentityVerifier(namespaces),
  store,
  history,
  upsertExperiment: writerPool
    ? createResearchExperimentUpsert((text, values) => writerPool.query(text, values))
    : undefined,
})
let readyUntil = 0
const server = Bun.serve({
  port: 8080,
  idleTimeout: 255,
  maxRequestBodySize: maxMemoryMcpRequestBytes,
  async fetch(request) {
    if (request.method === 'GET' && new URL(request.url).pathname === '/readyz') {
      try {
        if (Date.now() > readyUntil) {
          await Promise.all([
            store.count(),
            knowledgeEnabled()
              ? createHindsightClient().request('/config', undefined, 'GET', AbortSignal.timeout(5000))
              : Promise.resolve(),
          ])
          readyUntil = Date.now() + 5000
        }
        return Response.json({ status: 'ready' })
      } catch {
        return Response.json({ status: 'unavailable' }, { status: 503 })
      }
    }
    return handler(request)
  },
})
console.info(`[${MEMORY_MCP_GATEWAY}] listening on port ${server.port}`)

const stop = async () => {
  await Promise.all([server.stop(false), relay?.stop(false)])
  await Promise.all([store.close(), writerPool?.end()])
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
