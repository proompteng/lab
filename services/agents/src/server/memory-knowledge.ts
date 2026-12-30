import { sql } from 'kysely'
import type { AgentsMemoryNoteFilters, AgentsRetrieveMemoryNotesInput } from '@proompteng/agent-contracts'

import type { Db } from './db'
import type { MemoryRecord } from './memory-notes-store'

export type KnowledgeSource = {
  id: string
  revision: string
  checksum: string
  documentId: string
  note: MemoryRecord
}
export type SourceReference = Pick<KnowledgeSource, 'id' | 'revision' | 'checksum'>
type Fact = { document_id?: string | null; metadata?: Record<string, string> | null }
type Reflection = { text: string; based_on?: { memories?: Array<Fact & { id: string }> } }
export type KnowledgeAnswer = {
  text: string
  evidence: KnowledgeSource[]
  generatedAt: string
  engine: 'hindsight'
}

export const knowledgeEnabled = () => Boolean(process.env.AGENTS_HINDSIGHT_URL)

export const knowledgeTags = (input: AgentsMemoryNoteFilters) => [
  'state:active',
  ...(input.repository ? [`repository:${input.repository}`] : []),
  ...(input.namespace ? [`namespace:${input.namespace}`] : []),
  ...(input.model ? [`model:${input.model}`] : []),
  ...(input.tags ?? []).map((tag) => `tag:${tag}`),
]

export const createHindsightClient = (fetcher: typeof fetch = fetch) => {
  const base = process.env.AGENTS_HINDSIGHT_URL?.replace(/\/+$/, '')
  const key = process.env.AGENTS_HINDSIGHT_API_KEY
  if (!base || !key) throw new Error('Hindsight service configuration is incomplete.')
  const bank = encodeURIComponent(process.env.AGENTS_HINDSIGHT_BANK ?? 'agents')
  return {
    async request<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal) {
      const timeout = path === '/reflect' ? 450_000 : 60_000
      const response = await fetcher(`${base}/v1/default/banks/${bank}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      })
      if (method === 'DELETE' && response.status === 404) return null as T
      if (!response.ok) throw new Error(`Hindsight ${method} ${path.split('?')[0]} returned ${response.status}.`)
      if (response.status === 204) return null as T
      return (await response.json()) as T
    },
  }
}

export const sourceReference = (fact: Fact): SourceReference | null => {
  const match = fact.document_id?.match(/^([a-f0-9-]{36}):([1-9][0-9]*)$/i)
  const checksum = fact.metadata?.content_hash
  if (!match || !/^[a-f0-9]{64}$/.test(checksum ?? '')) return null
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(match[1]!)) return null
  if (fact.metadata?.revision !== match[2]) return null
  return { id: match[1]!.toLowerCase(), revision: match[2]!, checksum: checksum! }
}

export const canonicalizeKnowledgeCitations = (text: string, canonicalIds: ReadonlyMap<string, string>) => {
  const uuid = /\b[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/gi
  const canonical = new Set(canonicalIds.values())
  // Bracketed UUIDs are citations. Keep unrelated domain UUIDs in prose, but
  // never publish a citation that the response's hydrated facts cannot resolve.
  for (const bracket of text.matchAll(/\[[^\]\n]*\]/g)) {
    for (const match of bracket[0].matchAll(uuid)) {
      const id = match[0].toLowerCase()
      if (!canonicalIds.has(id) && !canonical.has(id)) {
        throw new Error('Hindsight returned a citation without verified source provenance.')
      }
    }
  }
  return text.replace(uuid, (id) => canonicalIds.get(id.toLowerCase()) ?? id)
}

// Re-read the canonical row after every remote operation. A lagging projection,
// retired source, edited scope or restored database can never authorize a result.
export const validateKnowledgeSources = async (
  db: Db,
  references: SourceReference[],
  filters: AgentsMemoryNoteFilters = {},
): Promise<KnowledgeSource[]> => {
  if (references.length === 0) return []
  const predicates = [sql`e.retired_at IS NULL`, sql`k.completed_at IS NOT NULL`]
  if (filters.repository) predicates.push(sql`e.metadata->>'repository' = ${filters.repository}`)
  if (filters.namespace) predicates.push(sql`e.task_name = ${filters.namespace}`)
  if (filters.model) predicates.push(sql`e.metadata->>'noteModel' = ${filters.model}`)
  if (filters.tags?.length) predicates.push(sql`e.tags @> ${sql.value(filters.tags)}::text[]`)
  if (filters.createdAfter) predicates.push(sql`e.created_at >= ${filters.createdAfter}::timestamptz`)
  if (filters.createdBefore) predicates.push(sql`e.created_at < ${filters.createdBefore}::timestamptz`)
  const result = await sql<{ id: string; revision: string; checksum: string; note: MemoryRecord }>`
    SELECT e.id, e.knowledge_revision::text AS revision, k.checksum, k.snapshot AS note
    FROM jsonb_to_recordset(${JSON.stringify(references)}::jsonb) AS r(id uuid, revision bigint, checksum text)
    JOIN memories.entries e ON e.id = r.id AND e.knowledge_revision = r.revision
    JOIN memories.knowledge_events k ON k.note_id = e.id AND k.revision = r.revision AND k.checksum = r.checksum
    WHERE ${sql.join(predicates, sql` AND `)}
  `.execute(db)
  const valid = new Map(result.rows.map((row) => [`${row.id}:${row.revision}`, row]))
  return Array.from(
    new Map(
      references.flatMap((reference) => {
        const documentId = `${reference.id}:${reference.revision}`
        const row = valid.get(documentId)
        return row ? [[documentId, { ...row, documentId }] as const] : []
      }),
    ).values(),
  )
}

export const fetchKnowledgeReferences = async (
  input: AgentsRetrieveMemoryNotesInput,
  signal?: AbortSignal,
): Promise<SourceReference[]> => {
  const result = await createHindsightClient().request<{ results?: unknown }>(
    '/memories/recall',
    {
      query: input.query,
      types: ['world', 'experience'],
      budget: 'mid',
      max_tokens: 16_384,
      tags: knowledgeTags(input),
      tags_match: 'all_strict',
    },
    'POST',
    signal,
  )
  if (!Array.isArray(result?.results)) {
    throw new Error('Hindsight recall returned an invalid result list.')
  }
  return (result.results as Fact[]).map(sourceReference).filter((value): value is SourceReference => value !== null)
}

export const recallKnowledge = async (
  db: Db,
  input: AgentsRetrieveMemoryNotesInput,
  signal?: AbortSignal,
): Promise<KnowledgeSource[]> => {
  const references = await fetchKnowledgeReferences(input, signal)
  return (await validateKnowledgeSources(db, references, input)).slice(0, input.limit ?? 10)
}

export const reflectKnowledge = async (
  db: Db,
  input: AgentsRetrieveMemoryNotesInput,
  signal?: AbortSignal,
): Promise<KnowledgeAnswer> => {
  const evidence = await recallKnowledge(db, { ...input, limit: 30 }, signal)
  if (evidence.length === 0) throw new Error('No current, projected source notes support this question.')
  // Supply a closed set of immutable sources to EVERY reflect retrieval tool.
  // Keep the entire allowlist, rather than only model-selected citations.
  const result = await createHindsightClient().request<Reflection>(
    '/reflect',
    {
      // Hindsight shows request-local fact aliases to its model, then resolves
      // them to fact UUIDs. UUIDs inside note text can identify unrelated objects.
      query: `Answer only from the allowed source notes in at most 250 words. Explain uncertainty and distinguish dated evidence from current facts. Cite at most six retrieved facts using their exact id aliases in brackets, for example [f1]. Use only the id field of facts returned by retrieval tools; never copy identifiers from inside a fact's text. Question: ${input.query}`,
      budget: 'low',
      max_tokens: 1024,
      tag_groups: [
        { tags: knowledgeTags(input), match: 'all_strict' },
        { tags: evidence.map((source) => `source:${source.documentId}`), match: 'any_strict' },
      ],
      fact_types: ['world', 'experience'],
      exclude_mental_models: true,
      include: { facts: {} },
    },
    'POST',
    signal,
  )
  const current = await validateKnowledgeSources(db, evidence, input)
  if (current.length !== evidence.length)
    throw new Error('Knowledge sources changed during synthesis; retry against current notes.')
  if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('Hindsight returned an empty synthesis.')
  const facts = result.based_on?.memories
  if (!Array.isArray(facts) || facts.length === 0) throw new Error('Hindsight returned no verifiable source facts.')
  const canonicalIds = new Map<string, string>()
  for (const fact of facts) {
    const reference = sourceReference(fact)
    const source =
      reference &&
      current.find(
        (candidate) =>
          candidate.id === reference.id &&
          candidate.revision === reference.revision &&
          candidate.checksum === reference.checksum,
      )
    if (!source || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(fact.id)) {
      throw new Error('Hindsight returned a fact outside the validated source allowlist.')
    }
    const id = fact.id.toLowerCase()
    if (canonicalIds.has(id) && canonicalIds.get(id) !== source.id) {
      throw new Error('Hindsight returned conflicting source provenance for a fact.')
    }
    canonicalIds.set(id, source.id)
  }
  // Hindsight cites fact IDs. Its hydrated provenance maps them to immutable
  // canonical notes; the model is never trusted to invent that mapping.
  const text = canonicalizeKnowledgeCitations(result.text, canonicalIds)
  return { text, evidence: current, generatedAt: new Date().toISOString(), engine: 'hindsight' }
}

export const fuseKnowledgeNotes = (lexical: MemoryRecord[], knowledge: KnowledgeSource[], limit: number) => {
  const ranked = new Map<string, { note: MemoryRecord; score: number }>()
  for (const list of [lexical, knowledge.map((source) => source.note)]) {
    list.forEach((note, rank) => {
      const previous = ranked.get(note.id)
      ranked.set(note.id, { note: previous?.note ?? note, score: (previous?.score ?? 0) + 1 / (60 + rank + 1) })
    })
  }
  return [...ranked.values()]
    .sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id))
    .slice(0, limit)
    .map(({ note }) => note)
}
