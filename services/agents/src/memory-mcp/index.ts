import { Pool } from 'pg'

import { createKyselyDb } from '../server/db'
import { validateMemoryConfig } from '../server/memory-config'
import { createPostgresMemoriesStore } from '../server/memory-notes-store'
import { createMemoryMcpIdentityVerifier } from '../server/mcp-run-identity'
import { resolveEffectiveSslMode, resolveSslConfig } from '../server/postgres-ssl'
import { baynResearchWriterDatabaseUrl, MEMORY_MCP_GATEWAY } from './config'
import { createResearchExperimentUpsert } from './research-experiments'
import { createMemoryMcpHandler, maxMemoryMcpRequestBytes } from './server'

const namespaces = (process.env.AGENTS_MEMORY_MCP_NAMESPACES ?? '').split(',').map((name) => name.trim())
if (namespaces.some((name) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name))) {
  throw new Error('AGENTS_MEMORY_MCP_NAMESPACES must list the allowed AgentRun namespaces')
}

validateMemoryConfig()
const writerUrl = baynResearchWriterDatabaseUrl(process.env.BAYN_RESEARCH_WRITER_DATABASE_URL)
const writerPool = writerUrl
  ? new Pool({
      connectionString: writerUrl.href,
      ssl: resolveSslConfig(
        resolveEffectiveSslMode(writerUrl.href),
        writerUrl.searchParams.get('sslrootcert') ??
          process.env.BAYN_RESEARCH_WRITER_SSLROOTCERT ??
          process.env.PGSSLROOTCERT ??
          undefined,
      ),
      max: 2,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
      query_timeout: 15_000,
      application_name: MEMORY_MCP_GATEWAY,
    })
  : undefined
writerPool?.on('error', () => console.warn(`[${MEMORY_MCP_GATEWAY}] Bayn research writer idle connection failed`))
const store = createPostgresMemoriesStore({ createDb: createKyselyDb })
const server = Bun.serve({
  port: 8080,
  idleTimeout: 165,
  maxRequestBodySize: maxMemoryMcpRequestBytes,
  fetch: createMemoryMcpHandler({
    verify: createMemoryMcpIdentityVerifier(namespaces),
    store,
    upsertExperiment: writerPool
      ? createResearchExperimentUpsert((text, values) => writerPool.query(text, values))
      : undefined,
  }),
})
console.info(`[${MEMORY_MCP_GATEWAY}] listening on port ${server.port}`)

const stop = async () => {
  await server.stop(false)
  await Promise.all([store.close(), writerPool?.end()])
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
