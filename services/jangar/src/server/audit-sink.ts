import { resolveAuditSinkConfig as resolveRuntimeAuditSinkConfig } from './runtime-tooling-config'

export type AuditEventRecord = {
  id: string
  entityType: string
  entityId: string
  eventType: string
  payload: Record<string, unknown>
  createdAt: string | Date
}

type AuditSinkType = 'none' | 'stdout' | 'http'

type AuditHttpSinkConfig = {
  url: string
  headers: Record<string, string>
  timeoutMs: number
}

type AuditSinkConfig = { type: 'none' } | { type: 'stdout' } | { type: 'http'; http: AuditHttpSinkConfig }

let cachedConfig: AuditSinkConfig | null = null

const resolveConfig = (): AuditSinkConfig => {
  if (cachedConfig) return cachedConfig

  const resolved = resolveRuntimeAuditSinkConfig(process.env)
  const type: AuditSinkType = resolved.type

  if (type === 'stdout') {
    cachedConfig = { type: 'stdout' }
    return cachedConfig
  }

  if (type === 'http') {
    const url = resolved.url
    if (!url) {
      cachedConfig = { type: 'none' }
      return cachedConfig
    }
    cachedConfig = {
      type: 'http',
      http: {
        url,
        headers: { ...resolved.headers },
        timeoutMs: resolved.timeoutMs,
      },
    }
    return cachedConfig
  }

  cachedConfig = { type: 'none' }
  return cachedConfig
}

export const emitAuditEventToOptionalSink = async (event: AuditEventRecord) => {
  const config = resolveConfig()
  if (config.type === 'none') return

  if (config.type === 'stdout') {
    console.info('[jangar][audit]', {
      id: event.id,
      entityType: event.entityType,
      entityId: event.entityId,
      eventType: event.eventType,
      createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
      ...event.payload,
    })
    return
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.http.timeoutMs)
  try {
    await fetch(config.http.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...config.http.headers,
      },
      body: JSON.stringify({
        id: event.id,
        entityType: event.entityType,
        entityId: event.entityId,
        eventType: event.eventType,
        createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
        payload: event.payload,
      }),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timeout)
  }
}

export const __test__ = {
  resetConfigCache: () => {
    cachedConfig = null
  },
}
