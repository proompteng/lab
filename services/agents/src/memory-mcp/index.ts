import { createKyselyDb } from '../server/db'
import { validateMemoryConfig } from '../server/memory-config'
import { createPostgresMemoriesStore } from '../server/memory-notes-store'
import { createMemoryMcpIdentityVerifier } from '../server/mcp-run-identity'
import { MEMORY_MCP_GATEWAY } from './config'
import { createMemoryMcpHandler, maxMemoryMcpRequestBytes } from './server'

const namespaces = (process.env.AGENTS_MEMORY_MCP_NAMESPACES ?? '').split(',').map((name) => name.trim())
if (namespaces.some((name) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name))) {
  throw new Error('AGENTS_MEMORY_MCP_NAMESPACES must list the allowed AgentRun namespaces')
}

validateMemoryConfig()
const store = createPostgresMemoriesStore({ createDb: createKyselyDb })
const server = Bun.serve({
  port: 8080,
  idleTimeout: 165,
  maxRequestBodySize: maxMemoryMcpRequestBytes,
  fetch: createMemoryMcpHandler({ verify: createMemoryMcpIdentityVerifier(namespaces), store }),
})
console.info(`[${MEMORY_MCP_GATEWAY}] listening on port ${server.port}`)

const stop = async () => {
  await server.stop(false)
  await store.close()
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
