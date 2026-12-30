import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import { asRecord, asString } from '../server/primitives'
import type { AcceptanceCheckResult } from './receipts'
import { redactSensitiveText } from './redact'

export type ApprovedAppCheckSpec = {
  readonly id: string
  readonly application: string
  readonly description: string
  readonly method: 'GET' | 'POST'
  readonly baseUrl: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly validate: (status: number, body: string) => { ok: boolean; summary: string }
}

const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_MAX_BYTES = 64 * 1024

const expectHttp200 = (label: string) => (status: number, _body: string) => ({
  ok: status === 200,
  summary: status === 200 ? `${label} returned HTTP 200` : `${label} returned HTTP ${status}`,
})

const validateSaigakModels = (status: number, body: string) => {
  if (status !== 200) return { ok: false, summary: `Saigak /v1/models returned HTTP ${status}` }
  try {
    const parsed = asRecord(JSON.parse(body))
    const items = Array.isArray(parsed?.data) ? parsed.data : []
    const hasModel = items.some((entry) => asString(asRecord(entry)?.id) === 'qwen3-embedding-saigak:8b')
    return {
      ok: hasModel,
      summary: hasModel
        ? 'Saigak interactive lane exposes qwen3-embedding-saigak:8b'
        : 'Saigak interactive lane /v1/models is missing qwen3-embedding-saigak:8b',
    }
  } catch {
    return { ok: false, summary: 'Saigak /v1/models returned invalid JSON' }
  }
}

const validateSaigakEmbedding1024 = (status: number, body: string) => {
  if (status !== 200) return { ok: false, summary: `Saigak interactive /v1/embeddings returned HTTP ${status}` }
  try {
    const parsed = asRecord(JSON.parse(body))
    const data = Array.isArray(parsed?.data) ? parsed.data : []
    const first = asRecord(data[0])
    const embedding = Array.isArray(first?.embedding) ? first.embedding : null
    const valid =
      embedding !== null &&
      embedding.length === 1024 &&
      embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
    return {
      ok: valid,
      summary: valid
        ? 'Saigak interactive /v1/embeddings returned finite 1024-dim vector'
        : `Saigak interactive /v1/embeddings returned invalid vector (length=${embedding?.length ?? 'none'})`,
    }
  } catch {
    return { ok: false, summary: 'Saigak interactive /v1/embeddings returned invalid JSON' }
  }
}

const validateSaigakMetrics = (status: number, body: string) => {
  if (status !== 200) return { ok: false, summary: `Saigak /metrics returned HTTP ${status}` }
  const ok = body.includes('saigak_embedding_requests_total') && body.includes('saigak_embedding_cache_')
  return {
    ok,
    summary: ok
      ? 'Saigak /metrics exposes fair-scheduler and cache telemetry'
      : 'Saigak /metrics is missing expected embedding scheduler/cache metrics',
  }
}

export const APPROVED_APP_CHECKS: readonly ApprovedAppCheckSpec[] = [
  {
    id: 'saigak_readyz_default',
    application: 'saigak',
    description: 'Saigak default embeddings port (11434) /readyz probe',
    method: 'GET',
    baseUrl: 'http://saigak.saigak.svc.cluster.local:11434',
    path: '/readyz',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Saigak default /readyz'),
  },
  {
    id: 'saigak_readyz_interactive',
    application: 'saigak',
    description: 'Saigak interactive lane port (11436) /readyz probe',
    method: 'GET',
    baseUrl: 'http://saigak.saigak.svc.cluster.local:11436',
    path: '/readyz',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Saigak interactive /readyz'),
  },
  {
    id: 'saigak_models_list',
    application: 'saigak',
    description: 'Saigak interactive /v1/models advertises qwen3-embedding-saigak:8b',
    method: 'GET',
    baseUrl: 'http://saigak.saigak.svc.cluster.local:11436',
    path: '/v1/models',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: validateSaigakModels,
  },
  {
    id: 'saigak_interactive_embedding_smoke',
    application: 'saigak',
    description: 'Saigak interactive lane deterministic 1024-dim embedding smoke check',
    method: 'POST',
    baseUrl: 'http://saigak.saigak.svc.cluster.local:11436',
    path: '/v1/embeddings',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-embedding-saigak:8b',
      input: 'deployment-mcp-readiness-probe',
      dimensions: 1024,
    }),
    timeoutMs: 12_000,
    maxResponseBytes: 128 * 1024,
    validate: validateSaigakEmbedding1024,
  },
  {
    id: 'saigak_metrics_smoke',
    application: 'saigak',
    description: 'Saigak Prometheus /metrics exposes scheduler and reuse-cache series',
    method: 'GET',
    baseUrl: 'http://saigak.saigak.svc.cluster.local:11434',
    path: '/metrics',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: 128 * 1024,
    validate: validateSaigakMetrics,
  },
  {
    id: 'agents_control_plane_health',
    application: 'agents',
    description: 'Agents control-plane /health probe',
    method: 'GET',
    baseUrl: 'http://agents.agents.svc.cluster.local',
    path: '/health',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Agents control-plane /health'),
  },
  {
    id: 'agents_control_plane_ready',
    application: 'agents',
    description: 'Agents control-plane /ready probe',
    method: 'GET',
    baseUrl: 'http://agents.agents.svc.cluster.local',
    path: '/ready',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Agents control-plane /ready'),
  },
  {
    id: 'agents_memory_mcp_health',
    application: 'agents',
    description: 'Agents Memory MCP gateway /healthz probe',
    method: 'GET',
    baseUrl: 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080',
    path: '/healthz',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Agents Memory MCP /healthz'),
  },
  {
    id: 'agents_memory_mcp_ready',
    application: 'agents',
    description: 'Agents Memory MCP gateway /readyz probe (DB + Hindsight/Saigak wiring)',
    method: 'GET',
    baseUrl: 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080',
    path: '/readyz',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Agents Memory MCP /readyz'),
  },
  {
    id: 'agents_auto_ontology_mcp_health',
    application: 'agents',
    description: 'Agents Auto Ontology MCP gateway /healthz probe',
    method: 'GET',
    baseUrl: 'http://agents-auto-ontology-mcp-gateway.agents.svc.cluster.local:8080',
    path: '/healthz',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_BYTES,
    validate: expectHttp200('Agents Auto Ontology MCP /healthz'),
  },
]

const CHECK_BY_ID = new Map(APPROVED_APP_CHECKS.map((check) => [check.id, check]))

export const getApprovedAppCheck = (id: string): ApprovedAppCheckSpec | undefined => CHECK_BY_ID.get(id)

export const listApprovedChecksForApplication = (application: string): ApprovedAppCheckSpec[] =>
  APPROVED_APP_CHECKS.filter((check) => check.application === application)

const isPermittedInternalTarget = (url: URL, allowLocalhostForTests: boolean): boolean => {
  if (url.username || url.password) return false
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.hostname.endsWith('.svc') || url.hostname.endsWith('.svc.cluster.local')) return true
  return allowLocalhostForTests && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
}

export type AppCheckRunner = {
  runChecks: (application: string, checkIds: readonly string[], signal: AbortSignal) => Promise<AcceptanceCheckResult[]>
}

export const createBoundedAppCheckRunner = (
  options: {
    fetchImpl?: (url: URL, init: RequestInit) => Promise<Response>
    /** Test-only override map keyed by check ID or baseUrl; never populated from user input or env. */
    testBaseUrlOverrides?: Readonly<Record<string, string>>
  } = {},
): AppCheckRunner => {
  const fetchImpl = options.fetchImpl ?? fetch
  const allowLocalhostForTests = Boolean(options.testBaseUrlOverrides)

  return {
    runChecks: async (application, checkIds, callerSignal) => {
      const results: AcceptanceCheckResult[] = []
      for (const checkId of checkIds) {
        const spec = CHECK_BY_ID.get(checkId)
        if (!spec || spec.application !== application) {
          throw new Error(`Check "${checkId}" is not in the approved catalog for application "${application}"`)
        }
        const resolvedBase =
          options.testBaseUrlOverrides?.[spec.id] ?? options.testBaseUrlOverrides?.[spec.baseUrl] ?? spec.baseUrl
        const targetUrl = new URL(spec.path, resolvedBase)
        if (!isPermittedInternalTarget(targetUrl, allowLocalhostForTests)) {
          throw new Error(`Check "${spec.id}" resolved to a non-internal destination`)
        }
        const started = performance.now()
        const deadline = AbortSignal.timeout(spec.timeoutMs)
        const signal = AbortSignal.any([callerSignal, deadline])
        const observedAt = new Date().toISOString()
        try {
          const response = await fetchImpl(targetUrl, {
            method: spec.method,
            redirect: 'error',
            headers: {
              accept: 'application/json, text/plain;q=0.9',
              ...(spec.headers ?? {}),
            },
            ...(spec.body ? { body: spec.body } : {}),
            signal,
          })
          const body = await readBoundedText(response, spec.maxResponseBytes, signal)
          const outcome = spec.validate(response.status, body)
          results.push({
            id: spec.id,
            application: spec.application,
            target: `${targetUrl.origin}${targetUrl.pathname}`,
            status: outcome.ok ? 'passed' : 'failed',
            httpStatus: response.status,
            durationMs: Math.round(performance.now() - started),
            observedAt,
            summary: redactSensitiveText(outcome.summary, 400),
          })
        } catch (error) {
          const summary =
            error instanceof BodyTooLargeError
              ? `Check "${spec.id}" exceeded ${spec.maxResponseBytes} byte response limit`
              : deadline.aborted
                ? `Check "${spec.id}" timed out after ${spec.timeoutMs}ms`
                : `Check "${spec.id}" failed: ${error instanceof Error ? error.message : 'request error'}`
          results.push({
            id: spec.id,
            application: spec.application,
            target: `${targetUrl.origin}${targetUrl.pathname}`,
            status: 'failed',
            durationMs: Math.round(performance.now() - started),
            observedAt,
            summary: redactSensitiveText(summary, 400),
          })
        }
      }
      return results
    },
  }
}
