import {
  listMemoryNotesFromAgentsService,
  getMemoryNoteFromAgentsService,
  fitMemoryNotesPage,
  readMemoryNote,
  persistMemoryNoteToAgentsService,
  retireMemoryNoteInAgentsService,
  retrieveRepoContextFromAgentsService,
  fitRepoContext,
  postAgentsJson,
  clampUtf8,
  type AgentsServiceJsonResult,
  type RepoContextInput,
  type AgentsListMemoryNotesInput,
  type AgentsPersistMemoryNoteInput,
  type AgentsPersistMemoryNoteResult,
  type AgentsRetireMemoryNoteInput,
} from '@proompteng/agent-contracts'
import { Effect, Schema } from 'effect'

import {
  READ_SCOPES,
  WRITE_SCOPES,
  REPLY_META_RESERVE_BYTES,
  readOnlyAnnotations,
  writeAnnotations,
} from '../constants'
import { agentsShellErrorFromUnknown } from '../errors'
import { type EffectTool, toolSecurityMeta } from '../mcp-adapter'
import { jsonTextResult } from '../results'

const filters = {
  namespace: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  model: Schema.optionalKey(Schema.String),
  createdAfter: Schema.optionalKey(Schema.String),
  createdBefore: Schema.optionalKey(Schema.String),
  includeRetired: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(
    Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  ),
  cursor: Schema.optionalKey(
    Schema.String.annotate({ description: 'nextCursor from the previous page. Keep the same filters.' }),
  ),
}

type SaveInput = Omit<AgentsPersistMemoryNoteInput, 'metadata'> & { repository?: string; commit: string }

const responseBody = <T extends { ok: boolean }>(response: AgentsServiceJsonResult<T>) => {
  if (!response.ok) throw new Error(`Memory API failed (${response.status}): ${response.error ?? 'request failed'}`)
  if (!response.body.ok) throw new Error('Memory API did not return a successful response.')
  return response.body
}

const replyBytes = (value: Record<string, unknown>) =>
  Buffer.byteLength(JSON.stringify(jsonTextResult(value))) + REPLY_META_RESERVE_BYTES

const mutationResult = (response: AgentsServiceJsonResult<AgentsPersistMemoryNoteResult>) => {
  const note = responseBody(response).memory
  if (!note) throw new Error('Memory API returned no mutation receipt.')
  return jsonTextResult({
    ok: true,
    memory: {
      id: note.id,
      createdAt: note.createdAt,
      retiredAt: note.retiredAt,
      replacementId: note.replacementId,
    },
  })
}

const knowledgeReply = (body: Record<string, unknown>, maxBytes: number) => {
  const result: Record<string, unknown> = { ...body }
  if (Array.isArray(body.evidence))
    result.evidence = body.evidence.map((source) => ({
      id: source.id,
      revision: source.revision,
      checksum: source.checksum,
      repository: source.note?.metadata?.repository,
      commit: source.note?.metadata?.commit,
    }))
  if (typeof result.text === 'string') {
    const room = Math.max(0, maxBytes - replyBytes({ ...result, text: '', textTruncated: true }) - 256)
    const clamped = clampUtf8(result.text, room)
    result.text = clamped.value
    result.textTruncated = clamped.value !== body.text
  }
  if (replyBytes(result) > maxBytes)
    throw new Error('Knowledge response exceeds the reply budget; request a more focused query.')
  return jsonTextResult(result)
}

export const createMemoryTools = (): EffectTool[] => [
  {
    name: 'memory_reflect',
    title: 'Synthesize repository knowledge',
    auditArguments: false,
    auditResult: false,
    description:
      'Synthesize a focused answer from current memory revisions. Returns source evidence; verify code and deployments independently.',
    inputSchema: Schema.Struct({
      query: Schema.String.pipe(Schema.check(Schema.isMinLength(1)), Schema.check(Schema.isMaxLength(2000))),
      repository: Schema.optionalKey(Schema.String),
    }),
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (input: { query: string; repository?: string }, { config }) =>
      Effect.tryPromise({
        try: async (signal) =>
          knowledgeReply(
            responseBody(
              await postAgentsJson<{ ok: boolean } & Record<string, unknown>>(
                '/v1/memory-knowledge',
                { action: 'reflect', ...input, repository: input.repository ?? 'proompteng/lab' },
                { signal },
              ),
            ),
            config.defaultOutputBytes,
          ),
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'memory_page',
    title: 'Maintain repository knowledge pages',
    auditArguments: false,
    auditResult: false,
    description:
      'List or read knowledge pages. Supply a query to create/update; refresh regenerates. Stale source evidence is withheld.',
    inputSchema: Schema.Struct({
      repository: Schema.optionalKey(Schema.String),
      name: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(100)))),
      query: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(2000)))),
      refresh: Schema.optionalKey(Schema.Boolean),
    }),
    annotations: writeAnnotations,
    scopes: WRITE_SCOPES,
    ...toolSecurityMeta([WRITE_SCOPES[0]]),
    handler: (input: { repository?: string; name?: string; query?: string; refresh?: boolean }, { config }) =>
      Effect.tryPromise({
        try: async (signal) =>
          knowledgeReply(
            responseBody(
              await postAgentsJson<{ ok: boolean } & Record<string, unknown>>(
                '/v1/memory-knowledge',
                { action: 'page', ...input, repository: input.repository ?? 'proompteng/lab' },
                { signal },
              ),
            ),
            config.defaultOutputBytes,
          ),
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'retrieve_context',
    title: 'Retrieve repository context',
    auditArguments: false,
    auditResult: false,
    description:
      'Search code and notes together. Supply expectedCommit for freshness. Open note IDs with memory_get. Reports degraded/unavailable sources.',
    inputSchema: Schema.Struct({
      query: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      repository: Schema.optionalKey(Schema.String),
      expectedCommit: Schema.optionalKey(Schema.String),
      pathPrefix: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Schema.Array(Schema.String)),
      limit: Schema.optionalKey(
        Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
      ),
    }),
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (input: RepoContextInput, { config }) =>
      Effect.tryPromise({
        try: async (signal) => {
          const body = responseBody(
            await retrieveRepoContextFromAgentsService(
              {
                ...input,
                maxBytes: Math.min(config.defaultOutputBytes, 64_000),
              },
              process.env,
              { signal },
            ),
          )
          return jsonTextResult(
            fitRepoContext(
              body,
              config.defaultOutputBytes,
              (value) => Buffer.byteLength(JSON.stringify(jsonTextResult(value))) + REPLY_META_RESERVE_BYTES,
            ),
          )
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'memory_get',
    title: 'Read an engineering note',
    auditArguments: false,
    auditResult: false,
    description:
      'Read a note by ID, including retired history. Follow nextOffset for the remaining content. No embedding request.',
    inputSchema: Schema.Struct({
      id: Schema.String.annotate({ description: 'Note ID returned by retrieve_context or memory_list.' }),
      offset: Schema.optionalKey(
        Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
          description: 'nextOffset from the previous response. Omit for the first chunk.',
        }),
      ),
    }),
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (input: { id: string; offset?: number }, { config }) =>
      Effect.tryPromise({
        try: async () => {
          const note = responseBody(await getMemoryNoteFromAgentsService(input.id)).memory
          if (!note) throw new Error('Memory API returned no note.')
          return jsonTextResult(readMemoryNote(note, input.offset, config.defaultOutputBytes, replyBytes))
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'memory_list',
    title: 'List latest engineering notes',
    auditArguments: false,
    auditResult: false,
    description:
      'Browse compact note summaries newest first. Follow nextCursor with the same filters. Use memory_get to read a note.',
    inputSchema: Schema.Struct(filters),
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (input: AgentsListMemoryNotesInput, { config }) =>
      Effect.tryPromise({
        try: async () =>
          jsonTextResult(
            fitMemoryNotesPage(
              responseBody(await listMemoryNotesFromAgentsService({ ...input, limit: input.limit ?? 5 })),
              config.defaultOutputBytes,
              replyBytes,
            ),
          ),
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'memory_save',
    title: 'Save engineering memory',
    auditArguments: false,
    auditResult: false,
    description:
      'Save requested durable knowledge with repository and commit provenance. Identical saves reuse their note ID. Never save secrets.',
    inputSchema: Schema.Struct({
      namespace: Schema.optionalKey(Schema.String),
      content: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      summary: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Schema.Array(Schema.String)),
      repository: Schema.optionalKey(
        Schema.String.pipe(
          Schema.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)),
          Schema.check(Schema.isMaxLength(200)),
        ).annotate({
          description: 'Repository owner/name. Defaults to proompteng/lab.',
        }),
      ),
      commit: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{40}$/i))).annotate({
        description: 'Full source commit SHA from the checkout. Never invent a commit.',
      }),
    }),
    annotations: { ...writeAnnotations, idempotentHint: true },
    scopes: WRITE_SCOPES,
    ...toolSecurityMeta([WRITE_SCOPES[0]]),
    handler: (input: SaveInput) =>
      Effect.tryPromise({
        try: async () => {
          const { repository = 'proompteng/lab', commit, ...note } = input
          return mutationResult(
            await persistMemoryNoteToAgentsService({ ...note, metadata: { repository, commit: commit.toLowerCase() } }),
          )
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'memory_retire',
    title: 'Retire obsolete engineering memory',
    auditArguments: false,
    auditResult: false,
    description:
      'Retire a verified obsolete note with a reason and optional active replacement. Preserves history. Never retire solely by age.',
    inputSchema: Schema.Struct({
      id: Schema.String,
      reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      replacementId: Schema.optionalKey(Schema.String),
    }),
    annotations: { ...writeAnnotations, idempotentHint: true },
    scopes: WRITE_SCOPES,
    ...toolSecurityMeta([WRITE_SCOPES[0]]),
    handler: (input: AgentsRetireMemoryNoteInput) =>
      Effect.tryPromise({
        try: async () => mutationResult(await retireMemoryNoteInAgentsService(input)),
        catch: agentsShellErrorFromUnknown,
      }),
  },
]
