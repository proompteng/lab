import { setTimeout as sleep } from 'node:timers/promises'

import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { z } from 'zod'

import { retryAfterSeconds } from '../server/retry-after'
import { BodyTooLargeError, readBoundedChunks, readBoundedText } from './body'

type UpstreamCode =
  | 'catalog_definition_unavailable'
  | 'upstream_cancelled'
  | 'upstream_chat_error'
  | 'upstream_chat_incomplete'
  | 'upstream_http_error'
  | 'upstream_invalid_response'
  | 'upstream_model_unavailable'
  | 'upstream_response_too_large'
  | 'upstream_timeout'
  | 'upstream_unavailable'
  | 'upstream_unhealthy'

export class AutoOntologyUpstreamError extends Error {
  constructor(
    readonly code: UpstreamCode,
    message: string,
    readonly httpStatus?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

const modelUnavailable = (seconds?: number) =>
  new AutoOntologyUpstreamError(
    'upstream_model_unavailable',
    'The Auto Ontology model is unavailable. Retry later; catalog tools do not require the model.',
    undefined,
    seconds,
  )

const invalidResponse = () =>
  new AutoOntologyUpstreamError('upstream_invalid_response', 'Auto Ontology returned an incompatible response')

const object = z.record(z.string(), z.unknown())
const healthPayload = z.object({ status: z.string() })
const statusPayload = z.object({ calculated: z.boolean() })
const catalogPayload = z.object({
  data: z.array(z.object({ id: z.string(), name: z.string().nullish() })),
})
const termPayload = z.object({
  data: z.object({ id: z.string(), name: z.string().nullish(), description: z.string().trim().nullish() }),
})
const chatPayload = z.object({
  response: z.string(),
  sql_code: z.string().nullish(),
  sql_response_from_db: z.unknown().optional(),
})

const decodeJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    throw invalidResponse()
  }
}

const decodeAnswer = async (chunks: AsyncIterable<string>) => {
  // NVIDIA 1.3.0 emits heartbeats and step events before its terminal result.
  let buffer = ''
  const boundary = /\r?\n\r?\n/g
  for await (const chunk of chunks) {
    // Recheck only the bytes at the end of the previous chunk that can start a delimiter.
    boundary.lastIndex = Math.max(0, buffer.length - 3)
    buffer += chunk
    let frameStart = 0
    for (let separator = boundary.exec(buffer); separator; separator = boundary.exec(buffer)) {
      const frame = buffer.slice(frameStart, separator.index)
      frameStart = boundary.lastIndex
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (!data) continue
      if (data === '[DONE]') {
        throw new AutoOntologyUpstreamError(
          'upstream_chat_incomplete',
          'Auto Ontology ended the stream without an answer',
        )
      }
      const event = object.parse(decodeJson(data))
      if (event.type === 'error') {
        if (event.error_type === 'UpstreamModelError') throw modelUnavailable()
        throw new AutoOntologyUpstreamError('upstream_chat_error', 'Auto Ontology could not answer the question')
      }
      if (event.type !== 'result') continue

      const answer = chatPayload.parse(event.answer)
      let rows = answer.sql_response_from_db
      if (Array.isArray(rows) && rows.length === 1 && typeof rows[0] === 'string') rows = decodeJson(rows[0])
      const records = z.array(object).parse(rows == null ? [] : Array.isArray(rows) ? rows : [rows])
      return {
        answer: answer.response,
        sql: answer.sql_code ?? '',
        rows: records.slice(0, 100),
        row_count: records.length,
        truncated: records.length > 100,
      }
    }
    buffer = buffer.slice(frameStart)
  }
  throw new AutoOntologyUpstreamError('upstream_chat_incomplete', 'Auto Ontology ended the stream without an answer')
}

type Query = Record<string, string | number | undefined>
type Question = { question: string; max_distance?: number }
type ChatQuestion = { question: string; evidence?: string }
type UpstreamOptions = {
  url: URL
  token: string
  maxResponseBytes: number
  timeoutMs: number
  chatTimeoutMs: number
  modelConcurrency?: number
  fetch?: FetchLike
}

const createModelGate = (maxConcurrent = 1) => {
  // Two gateway replicas share one backend model pod; default 1 slot per replica caps
  // cluster-wide concurrent ReAct loops at 2 so parallel waves queue instead of timing out.
  let available = Math.max(1, Math.trunc(maxConcurrent))
  const queue = new Set<() => void>()
  const acquire = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    if (available > 0) {
      available--
      return
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        queue.delete(grant)
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      queue.add(grant)
    })
  }
  const release = () => {
    const next = queue.values().next().value
    if (next) {
      queue.delete(next)
      next()
    } else available++
  }
  return async <T>(signal: AbortSignal, run: () => Promise<T>) => {
    await acquire(signal)
    try {
      return await run()
    } finally {
      release()
    }
  }
}

const MODEL_COOLDOWN_SECONDS = 30

export const createAutoOntologyUpstream = (options: UpstreamOptions) => {
  const fetchImpl = options.fetch ?? fetch
  const withModelSlot = createModelGate(options.modelConcurrency)
  let modelRetryAt = 0
  const json = (text: string) => {
    const value = decodeJson(text)
    return Array.isArray(value) ? { data: value } : object.parse(value)
  }

  const request = async <T>(
    path: `/api/${string}`,
    decode: (response: Response, maxBytes: number, signal: AbortSignal) => Promise<T>,
    requestOptions: {
      signal?: AbortSignal
      query?: Query
      body?: Question | ChatQuestion
      accept?: 'application/json' | 'text/event-stream'
      timeoutMs?: number
      authenticated?: boolean
    },
  ) => {
    const url = new URL(options.url)
    url.pathname = path
    for (const [key, value] of Object.entries(requestOptions.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    const budget = requestOptions.timeoutMs ?? options.timeoutMs
    const expiresAt = Date.now() + budget
    const deadline = AbortSignal.timeout(budget)
    const signal = requestOptions.signal ? AbortSignal.any([deadline, requestOptions.signal]) : deadline
    const accept = requestOptions.accept ?? 'application/json'
    const headers = new Headers({ accept })
    if (requestOptions.authenticated !== false) headers.set('x-api-key', options.token)
    const body = requestOptions.body && JSON.stringify(requestOptions.body)
    if (body) headers.set('content-type', 'application/json')

    let stage = 'admission'
    const send = async () => {
      signal.throwIfAborted()
      stage = 'headers'
      const response = await fetchImpl(url, { method: body ? 'POST' : 'GET', headers, body, signal, redirect: 'error' })
      stage = 'result'
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        throw new AutoOntologyUpstreamError(
          'upstream_http_error',
          `Auto Ontology returned HTTP ${response.status}`,
          response.status,
          retryAfterSeconds(response.headers),
        )
      }
      if (response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== accept) {
        void response.body?.cancel().catch(() => undefined)
        throw invalidResponse()
      }
      return decode(response, options.maxResponseBytes, signal)
    }

    const chat = async () => {
      const remaining = modelRetryAt - Date.now()
      if (remaining > 0) throw modelUnavailable(Math.ceil(remaining / 1000))
      let firstFailure: UpstreamCode | undefined
      for (;;) {
        try {
          const result = await send()
          modelRetryAt = 0
          return result
        } catch (error) {
          if (!(error instanceof AutoOntologyUpstreamError) || signal.aborted) throw error
          const modelFailed = error.code === 'upstream_model_unavailable'
          // During an engine restart the frontend stays healthy and returns HTTP 200 with an SSE error.
          if (modelFailed && firstFailure === error.code) {
            modelRetryAt = Date.now() + MODEL_COOLDOWN_SECONDS * 1000
            throw modelUnavailable(MODEL_COOLDOWN_SECONDS)
          }
          if (firstFailure || !(modelFailed || [429, 502, 503, 504].includes(error.httpStatus ?? 0))) throw error
          const delay = Math.max(1000 + Math.random() * 1000, (error.retryAfterSeconds ?? 0) * 1000)
          if (Date.now() + delay >= expiresAt) throw error
          firstFailure = error.code
          stage = 'retry'
          await sleep(delay, undefined, { signal })
        }
      }
    }

    try {
      if (!body) return await send()
      return await withModelSlot(signal, path === '/api/chat/completions' ? chat : send)
    } catch (error) {
      if (deadline.aborted) {
        throw new AutoOntologyUpstreamError(
          'upstream_timeout',
          `Auto Ontology ${path} timed out waiting for ${stage} (${budget}ms)`,
        )
      }
      if (signal.aborted) throw new AutoOntologyUpstreamError('upstream_cancelled', 'Auto Ontology request cancelled')
      if (error instanceof AutoOntologyUpstreamError) throw error
      if (error instanceof BodyTooLargeError) {
        throw new AutoOntologyUpstreamError(
          'upstream_response_too_large',
          'Auto Ontology response exceeded the size limit',
        )
      }
      if (error instanceof z.ZodError) throw invalidResponse()
      throw new AutoOntologyUpstreamError('upstream_unavailable', 'Could not reach Auto Ontology')
    }
  }
  const readJson =
    <T>(decode: (text: string) => T) =>
    async (response: Response, maxBytes: number, signal: AbortSignal) =>
      decode(await readBoundedText(response, maxBytes, signal))
  const readCatalog = readJson(json)

  return {
    get: (path: `/api/${string}`, signal: AbortSignal, query?: Query) => request(path, readCatalog, { signal, query }),
    getTermDefinition: async (id: string, signal: AbortSignal) => {
      const { data } = await request(
        `/api/terms/${id}`,
        readJson((text) => termPayload.parse(decodeJson(text))),
        { signal },
      )
      if (data.id !== id) throw invalidResponse()
      return data
    },
    checkHealth: async (signal?: AbortSignal) => {
      const health = await request(
        '/api/health',
        readJson((text) => healthPayload.parse(decodeJson(text))),
        {
          signal,
          authenticated: false,
        },
      )
      if (health.status !== 'ok') {
        throw new AutoOntologyUpstreamError('upstream_unhealthy', 'Auto Ontology reported unhealthy status')
      }
      return health
    },
    checkReadiness: async (signal?: AbortSignal) => {
      // Run authenticated checks sequentially so one tool call does not contend on Better Auth's single apikey row lock.
      const status = await request(
        '/api/semantic-compilation/status',
        readJson((text) => statusPayload.parse(decodeJson(text))),
        {
          signal,
        },
      )
      const catalog = await request(
        '/api/datasources/dbs',
        readJson((text) => catalogPayload.parse(decodeJson(text))),
        {
          signal,
        },
      )
      return {
        ready: status.calculated && catalog.data.length > 0,
        semantic_layer_built: status.calculated,
        catalog_present: catalog.data.length > 0,
        databases: catalog.data.map(({ id, name }) => name || id),
      }
    },
    checkAnswerable: ({ question, max_distance }: Question, signal: AbortSignal) =>
      request('/api/question-entity-coverage', readCatalog, {
        signal,
        body: { question, max_distance },
        timeoutMs: options.chatTimeoutMs,
      }),
    askQuestion: ({ question, evidence }: ChatQuestion, signal: AbortSignal) =>
      // A conversation_id makes the API persist the turn. Never accept or send one.
      request(
        '/api/chat/completions',
        (response, maxBytes, signal) => decodeAnswer(readBoundedChunks(response, maxBytes, signal)),
        {
          signal,
          body: { question, evidence },
          accept: 'text/event-stream',
          timeoutMs: options.chatTimeoutMs,
        },
      ),
  }
}

export type AutoOntologyUpstream = ReturnType<typeof createAutoOntologyUpstream>
