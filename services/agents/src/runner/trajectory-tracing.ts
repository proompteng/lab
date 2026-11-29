import { ExportResultCode } from '@proompteng/otel/core'
import { OTLPTraceExporter } from '@proompteng/otel/exporter-trace-otlp-http'
import { Resource } from '@proompteng/otel/resources'
import { type SpanData, TracerProvider } from '@proompteng/otel/sdk-trace'

import { waitWithSignal } from './shutdown'

const MAX_SPANS = 256
const EXPORT_TIMEOUT_MS = 750

export const createTrajectoryTracing = (env: NodeJS.ProcessEnv, warn: (message: string) => void) => {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return
  let url: URL
  try {
    url = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('invalid endpoint')
    }
  } catch {
    warn('OTEL_EXPORTER_OTLP_ENDPOINT must be an uncredentialed HTTP(S) base URL')
    return
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`
  const exporter = new OTLPTraceExporter({
    url: url.href,
    protocol: 'http/protobuf',
    timeoutMillis: EXPORT_TIMEOUT_MS,
    logErrors: false,
  })
  const provider = new TracerProvider({
    resource: new Resource({ 'service.name': env.OTEL_SERVICE_NAME?.trim() || 'agents-codex-runner' }),
  })
  const queue: SpanData[] = []
  let inFlight: Promise<void> | undefined
  let warned = false
  const flush = () => {
    if (!inFlight && queue.length) {
      const batch = queue.splice(0)
      inFlight = new Promise<void>((resolve) => {
        // Defer encoding and transport off the app-server notification callback.
        setImmediate(() => {
          const complete = (code: ExportResultCode) => {
            if (code !== ExportResultCode.SUCCESS && !warned) {
              warned = true
              warn('OTLP trace export failed; continuing without waiting for the collector')
            }
            resolve()
          }
          try {
            exporter.export(batch, ({ code }) => complete(code))
          } catch {
            complete(ExportResultCode.FAILED)
          }
        })
      }).finally(() => {
        inFlight = undefined
      })
    }
    return inFlight
  }
  const timer = setInterval(flush, 5_000)
  timer.unref()
  const close = async () => {
    clearInterval(timer)
    const deadline = AbortSignal.timeout(EXPORT_TIMEOUT_MS)
    try {
      if (inFlight) await waitWithSignal(inFlight, deadline)
      await waitWithSignal(flush() ?? Promise.resolve(), deadline)
    } catch {
      // The terminal receipt is authoritative even when Tempo is unavailable.
    }
  }
  provider.addSpanProcessor({
    onStart() {},
    onEnd(span) {
      if (queue.length === MAX_SPANS) queue.shift()
      queue.push(span)
      if (queue.length >= 32) void flush()
    },
    forceFlush: close,
    shutdown: close,
  })
  return { tracer: provider.getTracer('agents.codex.trajectory'), close }
}
