import { clampUtf8, readMemoryNote } from '@proompteng/agent-contracts'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import type { MemoryMcpRunIdentity } from '../server/mcp-run-identity'
import type { MemoriesStore, MemoryRecord, PersistMemoryInput } from '../server/memory-notes-store'
import { isSensitiveMemoryText } from './disclosure'
import { knowledgeEnabled, type KnowledgeSource } from '../server/memory-knowledge'
import {
  researchExperimentSchema,
  type ResearchExperimentUpsert,
  structuredResearchNotes,
} from './research-experiments'

type MemoryStore = Pick<MemoriesStore, 'persist' | 'retrieve' | 'list' | 'get' | 'retire'> &
  Partial<Pick<MemoriesStore, 'reflect' | 'knowledgePages'>>
type Context = { store: MemoryStore; identity: MemoryMcpRunIdentity; signal: AbortSignal }

export class MemoryToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const byteLength = (text: string) => Buffer.byteLength(text, 'utf8')
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => byteLength(value) <= max)
const id = z.uuid().transform((value) => value.toLowerCase())
const repository = z
  .string()
  .max(200)
  .regex(/^[\w.-]+\/[\w.-]+$/)
const commit = z
  .string()
  .regex(/^[a-f0-9]{40}$/i)
  .transform((value) => value.toLowerCase())
const namespace = text(100)
const maxNoteBytes = 8_000
const filters = {
  namespace: namespace.optional().describe('Omit to search all memory namespaces.'),
  repository: repository.optional(),
  tags: z.array(text(64)).max(12).optional().describe('Results must have all supplied tags.'),
  limit: z.int().min(1).max(10).default(5),
}

const artifactUri = z
  .string()
  .max(500)
  .regex(/^s3:\/\/(?:bayn-research|agents-artifacts)\/[A-Za-z0-9][A-Za-z0-9/_.-]*$/)
const safe = (...fields: unknown[]): boolean =>
  fields.every((field) => {
    if (typeof field === 'string') return !isSensitiveMemoryText(field)
    if (field && typeof field === 'object') return Object.entries(field).every(([key, value]) => safe(key, value))
    return true
  })

const sensitiveInput = () =>
  new MemoryToolError('sensitive_input', 'Remove credentials and personal data before using memory.')

const memoryNoteSchema = z.strictObject({
  namespace,
  content: text(maxNoteBytes),
  summary: text(300),
  tags: filters.tags,
  commit,
  verification: text(500),
  artifactUri: artifactUri.optional(),
})

const memoryNoteInput = (
  { namespace, content, summary, tags, commit, verification, artifactUri }: z.output<typeof memoryNoteSchema>,
  { agentRun, agentRunUid, namespace: agentRunNamespace, providerName, repository }: MemoryMcpRunIdentity,
): PersistMemoryInput => {
  if (
    !safe(
      namespace,
      content,
      summary,
      tags,
      verification,
      artifactUri,
      repository,
      agentRun,
      agentRunUid,
      agentRunNamespace,
      providerName,
    )
  ) {
    throw sensitiveInput()
  }
  return {
    namespace,
    content,
    summary,
    tags,
    metadata: {
      agentRunName: agentRun,
      agentRunUid,
      agentRunNamespace,
      agentProvider: providerName,
      ...(repository && { repository }),
      commit,
      verification,
      ...(artifactUri && { artifactUri }),
    },
  }
}

const readableNote = (note: MemoryRecord) =>
  safe(
    note.namespace,
    note.summary,
    note.content,
    note.tags,
    note.retirementReason,
    note.metadata.repository,
    note.metadata.noteModel,
    note.metadata.verification,
    note.metadata.artifactUri,
    note.metadata.agentRunName,
    note.metadata.agentRunUid,
    note.metadata.agentRunNamespace,
    note.metadata.agentProvider,
  )

const noteProvenance = (note: MemoryRecord) => {
  const {
    agentRunName,
    agentRunUid,
    agentRunNamespace,
    agentProvider,
    verification,
    artifactUri: artifact,
  } = note.metadata
  const commitResult = commit.safeParse(note.metadata.commit)
  return {
    ...(typeof agentRunName === 'string' && { agentRunName: clampUtf8(agentRunName, 253).value }),
    ...(typeof agentRunUid === 'string' && { agentRunUid: clampUtf8(agentRunUid, 64).value }),
    ...(typeof agentRunNamespace === 'string' && { agentRunNamespace: clampUtf8(agentRunNamespace, 63).value }),
    ...(typeof agentProvider === 'string' && { agentProvider: clampUtf8(agentProvider, 253).value }),
    ...(commitResult.success && { commit: commitResult.data }),
    ...(typeof verification === 'string' && { verification: clampUtf8(verification, 500).value }),
    ...(artifactUri.safeParse(artifact).success && { artifactUri: artifact }),
  }
}

const defineTool = <S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  readOnly: boolean,
  call: (args: z.output<S>, context: Context) => Promise<Record<string, unknown>>,
  annotations?: Tool['annotations'],
) => ({
  definition: {
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Tool['inputSchema'],
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      ...annotations,
    },
  } satisfies Tool,
  call: (args: unknown, context: Context) => call(schema.parse(args), context),
})

const tools = [
  defineTool(
    'retrieve_memory',
    'Search active shared lessons. The default combines semantic and text matching. Set mode to lexical for text-only search when embeddings are unavailable. Query with task concepts, not raw prompts or logs. Use memory_get for the full note.',
    z.strictObject({ ...filters, query: text(1_000), mode: z.enum(['hybrid', 'lexical']).optional() }),
    true,
    async ({ mode, ...args }, { store, identity, signal }) => {
      if (!safe(args.query, args.namespace, args.tags, args.repository)) throw sensitiveInput()
      const result = await store.retrieve(args, signal, { readOnly: identity.memoryReadOnly, ...(mode && { mode }) })
      return {
        ...(mode && { mode }),
        status: result.status,
        ...(result.status.state === 'degraded' ? { degraded: true, message: result.status.message } : {}),
        memories: result.memories.filter(readableNote).map((note) => {
          const { memory, content, nextOffset } = readMemoryNote(note, 0, 1_600)
          return {
            ...memory,
            namespace: clampUtf8(note.namespace, 200).value,
            ...noteProvenance(note),
            content,
            nextOffset,
            distance: note.distance,
          }
        }),
      }
    },
  ),
  defineTool(
    'persist_memory',
    'Save one verified, reusable finding. Use a full source commit, the actual verification performed and, if needed, a private S3 receipt URI. Identical saves by this AgentRun return the same note ID. Do not save logs, personal data, credentials or speculation.',
    memoryNoteSchema,
    false,
    async (args, { store, identity, signal }) => {
      const memory = await store.persist(memoryNoteInput(args, identity), signal)
      return { id: memory.id, createdAt: memory.createdAt }
    },
  ),
  defineTool(
    'memory_list',
    'List compact note summaries. Follow nextCursor with the same filters; includeRetired shows supersede history.',
    z.strictObject({ ...filters, includeRetired: z.boolean().optional(), cursor: id.optional() }),
    true,
    async (args, { store }) => {
      const page = await store.list(args)
      return {
        memories: page.memories.filter(({ summary, repository, model }) => safe(summary, repository, model)),
        nextCursor: page.nextCursor,
      }
    },
  ),
  defineTool(
    'memory_get',
    'Read a note, including retirement reason and replacement ID. Follow nextOffset for remaining content.',
    z.strictObject({ id, offset: z.int().min(0).default(0) }),
    true,
    async ({ id, offset }, { store }) => {
      const note = await store.get(id)
      if (!note || !readableNote(note)) throw new MemoryToolError('not_found', 'Memory note not found or withheld.')
      if (offset > Array.from(note.content).length) {
        throw new MemoryToolError('argument_denied', 'Use nextOffset from the previous memory_get response.')
      }
      return {
        ...readMemoryNote(note, offset),
        namespace: clampUtf8(note.namespace, 200).value,
        provenance: noteProvenance(note),
      }
    },
  ),
  defineTool(
    'memory_retire',
    'Supersede a stale note. First save verified replacement evidence in the same memory namespace and repository. Retains the old note and its replacement ID for audit.',
    z.strictObject({ id, replacementId: id, retirementReason: text(500) }),
    false,
    async ({ id, replacementId, retirementReason }, { store, identity }) => {
      if (!safe(retirementReason)) throw sensitiveInput()
      const [note, replacement] = await Promise.all([store.get(id), store.get(replacementId)])
      if (
        !note ||
        !replacement ||
        id === replacementId ||
        replacement.namespace !== note.namespace ||
        replacement.metadata.agentRunUid !== identity.agentRunUid ||
        replacement.metadata.agentRunNamespace !== identity.namespace ||
        (identity.repository
          ? note.metadata.repository !== identity.repository
          : note.metadata.repository != null || note.metadata.agentRunNamespace !== identity.namespace)
      ) {
        throw new MemoryToolError(
          'replacement_denied',
          'Use a different replacement saved by this run for the same memory namespace and repository.',
        )
      }
      const memory = await store.retire({ id, replacementId, reason: retirementReason })
      return { id: memory.id, retiredAt: memory.retiredAt, replacementId: memory.replacementId }
    },
  ),
]

const researchExperimentTool = (upsert: ResearchExperimentUpsert) =>
  defineTool(
    'record_research_experiment',
    'Upsert a completed Bayn research experiment by ID and save a summary to Agents memory. Submit verified aggregate evidence only. A research verdict does not grant trading authority.',
    researchExperimentSchema,
    false,
    async (record, { store, identity, signal }) => {
      if (!safe(record, structuredResearchNotes(record.notes))) throw sensitiveInput()
      const { experiment_id, verdict } = record
      const note = memoryNoteInput(
        {
          namespace: 'bayn-alpha-research',
          summary: `${experiment_id}: ${verdict}`,
          content: JSON.stringify({
            experiment_id,
            verdict,
            ...(Object.keys(record.holdout_cost_surface).length === 0 ? { evidence_scope: 'development' } : {}),
            date: record.date,
            hypothesis: clampUtf8(record.hypothesis, 512).value,
            compute_target: clampUtf8(record.compute_target, 128).value,
            dev_cpcv_pbo: record.dev_cpcv_pbo,
            dev_dsr: record.dev_dsr,
            corr_vs_b0: record.corr_vs_b0,
            corr_vs_macro_v3: record.corr_vs_macro_v3,
            artifact_sha256: record.artifact_sha256,
          }),
          tags: [experiment_id, verdict],
          commit: record.git_commit,
          verification:
            'Bayn accepted the schema-validated upsert; metrics, verdict and artifact were supplied by the AgentRun.',
          artifactUri: artifactUri.safeParse(record.artifact_s3_uri).data,
        },
        identity,
      )
      try {
        signal.throwIfAborted()
        await upsert(record)
      } catch {
        throw new MemoryToolError(
          'research_write_unconfirmed',
          'Bayn did not confirm the upsert. No memory save was attempted.',
        )
      }
      // The stores commit separately. A failed note save must not look like a failed Bayn upsert.
      try {
        const memory = await store.persist(note, signal)
        return { experiment_id, verdict, memory_id: memory.id }
      } catch {
        throw new MemoryToolError(
          'research_memory_unconfirmed',
          'Bayn saved the experiment, but Agents memory did not confirm the summary. Retry the same input if it is still current.',
        )
      }
    },
    { destructiveHint: true, idempotentHint: false },
  )

const knowledgeResult = (result: Record<string, unknown>) => {
  if (typeof result.text === 'string' && !safe(result.text))
    throw new MemoryToolError('withheld', 'Synthesis contains withheld data.')
  const evidence = Array.isArray(result.evidence) ? (result.evidence as KnowledgeSource[]) : []
  if (evidence.some((source) => !readableNote(source.note)))
    throw new MemoryToolError('withheld', 'Source evidence contains withheld data.')
  return {
    ...result,
    ...(result.evidence
      ? {
          evidence: evidence.map((source) => ({
            id: source.id,
            revision: source.revision,
            checksum: source.checksum,
            summary: source.note.summary,
            ...noteProvenance(source.note),
          })),
        }
      : {}),
  }
}

const scopedRepository = (requested: string | undefined, identity: MemoryMcpRunIdentity) => {
  if (identity.repository && requested && requested !== identity.repository) {
    throw new MemoryToolError('scope_denied', 'Use this AgentRun repository for synthesized knowledge.')
  }
  const repository = identity.repository ?? requested
  if (!repository) throw new MemoryToolError('scope_required', 'A repository is required for synthesized knowledge.')
  return repository
}

const knowledgeTools = [
  defineTool(
    'memory_reflect',
    'Synthesize an answer from current Hindsight-indexed source notes. Returns the entire source evidence set with canonical revisions. Treat it as dated evidence and verify current code independently.',
    z.strictObject({ ...filters, query: text(2_000) }),
    true,
    async (args, { store, identity, signal }) => {
      if (!safe(args)) throw sensitiveInput()
      if (!store.reflect) throw new MemoryToolError('unavailable', 'Knowledge synthesis is unavailable.')
      const answer = await store.reflect({ ...args, repository: scopedRepository(args.repository, identity) }, signal)
      return knowledgeResult(answer)
    },
  ),
  defineTool(
    'memory_page',
    'List maintained repository knowledge pages, read one by name, or create/update one with a source query. Set refresh to regenerate. Stale source evidence is withheld automatically.',
    z.strictObject({
      repository: repository.optional(),
      name: text(100).optional(),
      query: text(2_000).optional(),
      refresh: z.boolean().optional(),
    }),
    false,
    async (args, { store, identity, signal }) => {
      if (!safe(args)) throw sensitiveInput()
      if (identity.memoryReadOnly && (args.query || args.refresh))
        throw new MemoryToolError('read_only', 'This run has read-only memory access.')
      if (!store.knowledgePages) throw new MemoryToolError('unavailable', 'Knowledge pages are unavailable.')
      return knowledgeResult(
        await store.knowledgePages({ ...args, repository: scopedRepository(args.repository, identity) }, signal),
      )
    },
  ),
]

export const createMemoryMcpTools = (upsert?: ResearchExperimentUpsert) => [
  ...tools,
  ...(knowledgeEnabled() ? knowledgeTools : []),
  ...(upsert ? [researchExperimentTool(upsert)] : []),
]

export type { MemoryStore }
