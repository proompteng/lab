import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { checkServerIdentity, type ConnectionOptions, type PeerCertificate } from 'node:tls'

import type { PoolConfig } from 'pg'

export const MEMORY_MCP_AUDIENCE = 'agents.proompteng.ai/memory-mcp'
export const MEMORY_MCP_MOUNT_PATH = '/var/run/secrets/agents-memory-mcp'
export const MEMORY_MCP_TOKEN_PATH = `${MEMORY_MCP_MOUNT_PATH}/token`
export const MEMORY_MCP_GATEWAY = 'agents-memory-mcp-gateway'
export const MEMORY_MCP_SERVER = 'agents_memory'
export const MEMORY_MCP_BRIDGE = '/usr/local/bin/agents-memory-mcp-bridge'
export const MEMORY_ACCESS_ANNOTATION = 'agents.proompteng.ai/memory-access'

const BAYN_RESEARCH_WRITER_USER = 'bayn_research_writer'
const BAYN_WRITER_URL_ERROR = 'BAYN_RESEARCH_WRITER_DATABASE_URL must be a PostgreSQL URL for bayn_research_writer'
const DISALLOWED_WRITER_QUERY_PARAMS = new Set([
  'database',
  'dbname',
  'host',
  'hostaddr',
  'port',
  'ssl',
  'uselibpqcompat',
  'user',
])

const decodeUrlPart = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

const queryValuesCaseInsensitive = (url: URL, targetKey: string): string[] => {
  const values: string[] = []
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === targetKey) values.push(value)
  }
  return values
}

const loadPemCertificate = (rawValue: string): string => {
  const value = rawValue.trim()
  if (value.includes('-----BEGIN CERTIFICATE-----')) return value
  let pem: string
  try {
    pem = readFileSync(value, 'utf8')
  } catch {
    throw new Error('BAYN_RESEARCH_WRITER_SSLROOTCERT must point to a readable PEM CA certificate')
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error('BAYN_RESEARCH_WRITER_SSLROOTCERT must contain a PEM CA certificate')
  }
  return pem
}

export const baynResearchWriterDatabaseUrl = (value: string | undefined) => {
  const input = value?.trim()
  if (!input) return undefined
  const url = URL.parse(input)
  if (!url) throw new Error(BAYN_WRITER_URL_ERROR)

  const databasePath = url.pathname.slice(1)
  const decodedDatabase = databasePath ? decodeUrlPart(databasePath) : null
  const decodedHost = url.hostname ? decodeUrlPart(url.hostname.replace(/^\[|\]$/g, '')) : null
  const sslModes = queryValuesCaseInsensitive(url, 'sslmode')
  const sslRootCerts = queryValuesCaseInsensitive(url, 'sslrootcert')

  const hasDisallowedParam = Array.from(url.searchParams.keys()).some((key) =>
    DISALLOWED_WRITER_QUERY_PARAMS.has(key.toLowerCase()),
  )
  const hasInvalidSslMode = sslModes.some((mode) => mode.trim().toLowerCase() !== 'verify-full')
  const hasInvalidSslRootCert = sslRootCerts.length > 1 || sslRootCerts.some((cert) => cert.trim().length === 0)

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !decodedHost ||
    !decodedDatabase ||
    databasePath.includes('/') ||
    !decodedDatabase.trim() ||
    url.port === '0' ||
    url.username !== BAYN_RESEARCH_WRITER_USER ||
    (url.password && decodeUrlPart(url.password) === null) ||
    hasDisallowedParam ||
    hasInvalidSslMode ||
    hasInvalidSslRootCert ||
    url.hash
  ) {
    throw new Error(BAYN_WRITER_URL_ERROR)
  }
  return url
}

export const baynResearchWriterPoolConfig = (
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig | undefined => {
  const url = baynResearchWriterDatabaseUrl(value)
  if (!url) return undefined

  const host = decodeURIComponent(url.hostname.replace(/^\[|\]$/g, ''))
  const port = url.port ? Number(url.port) : 5432
  const database = decodeURIComponent(url.pathname.slice(1))
  const password = url.password ? decodeURIComponent(url.password) : ''
  const caSource =
    queryValuesCaseInsensitive(url, 'sslrootcert')[0]?.trim() ||
    env.BAYN_RESEARCH_WRITER_SSLROOTCERT?.trim() ||
    env.PGSSLROOTCERT?.trim() ||
    undefined
  const ca = caSource ? loadPemCertificate(caSource) : undefined

  const ssl: ConnectionOptions = {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    ...(ca ? { ca } : {}),
    ...(isIP(host) !== 0
      ? { checkServerIdentity: (_servername: string, cert: PeerCertificate) => checkServerIdentity(host, cert) }
      : {}),
  }

  // Pass explicit fields rather than connectionString so pg-connection-string cannot clobber ssl.ca.
  return {
    host,
    port,
    user: BAYN_RESEARCH_WRITER_USER,
    password,
    database,
    ssl,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    query_timeout: 15_000,
    application_name: MEMORY_MCP_GATEWAY,
  }
}

export const memoryMcpUrl = (value: string) => {
  const url = new URL(value)
  if (
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname.endsWith('.svc.cluster.local') || url.hostname.endsWith('.svc') || url.hostname === '127.0.0.1'))
    )
  )
    throw new Error('Memory MCP requires a credential-free HTTPS or cluster-local /mcp URL')
  return url
}
