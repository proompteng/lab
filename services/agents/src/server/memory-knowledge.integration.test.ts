import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { AgentsDatabase } from './db'
import * as initial from './migrations/20260521_agents_memory_notes'
import * as retirement from './migrations/20261111_agents_memory_note_retirement'
import * as knowledge from './migrations/20261213_agents_memory_knowledge'
import { createHindsightClient, reflectKnowledge, sourceReference, validateKnowledgeSources } from './memory-knowledge'
import {
  claimKnowledgeEvent,
  knowledgeRetainItem,
  processKnowledgeEvent,
  type KnowledgeEvent,
} from './memory-knowledge-projector'
import { readKnowledgePage } from './memory-knowledge-pages'

const url = process.env.AGENTS_STORE_TEST_DATABASE_URL
describe.skipIf(!url)('Canonical knowledge projection on PostgreSQL', () => {
  const databaseName = `knowledge_test_${crypto.randomUUID().replaceAll('-', '')}`
  let admin: Pool
  let db: Kysely<AgentsDatabase>
  const savedEnv = { ...process.env }
  const seed = async (retired = false) => {
    const id = crypto.randomUUID()
    await sql`INSERT INTO memories.entries(id, task_name, content, summary, tags, metadata, source, embedding, encoder_model, retired_at, retirement_reason)
      VALUES (${id}::uuid, 'engineering', 'Ceph stores persistent Kubernetes volumes.', 'Storage architecture', ARRAY['storage'],
      '{"repository":"proompteng/lab"}', 'test', '[1,0,0]'::vector, 'test', CASE WHEN ${retired} THEN now() ELSE NULL END, CASE WHEN ${retired} THEN 'superseded' ELSE NULL END)`.execute(
      db,
    )
    return id
  }
  const eventFor = async (id: string) => {
    const result =
      await sql<KnowledgeEvent>`SELECT id::text, note_id, revision::text, operation_id, checksum, snapshot, lease_token
      FROM memories.knowledge_events WHERE note_id = ${id}::uuid ORDER BY revision DESC LIMIT 1`.execute(db)
    return result.rows[0]!
  }
  const complete = async (id: string) => {
    await sql`UPDATE memories.knowledge_events SET completed_at = now(), lease_token = NULL, lease_until = NULL WHERE note_id = ${id}::uuid`.execute(
      db,
    )
    return eventFor(id)
  }

  beforeAll(async () => {
    process.env.OPENAI_EMBEDDING_DIMENSION = '3'
    process.env.AGENTS_HINDSIGHT_URL = 'http://hindsight.test'
    process.env.AGENTS_HINDSIGHT_API_KEY = 'test-only-key'
    admin = new Pool({ connectionString: url })
    await admin.query(`CREATE DATABASE "${databaseName}"`)
    const testUrl = new URL(url!)
    testUrl.pathname = `/${databaseName}`
    db = new Kysely<AgentsDatabase>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: testUrl.toString() }) }),
    })
    await sql`CREATE EXTENSION vector; CREATE EXTENSION pgcrypto`.execute(db)
    await initial.up(db)
    await retirement.up(db)
    await seed()
    await seed(true)
    await db.transaction().execute((transaction) => knowledge.up(transaction))
  })
  afterAll(async () => {
    vi.unstubAllGlobals()
    for (const key of ['OPENAI_EMBEDDING_DIMENSION', 'AGENTS_HINDSIGHT_URL', 'AGENTS_HINDSIGHT_API_KEY']) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await db?.destroy()
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
      await admin.end()
    }
  })

  it('backfills active notes and retirement tombstones without changing source history', async () => {
    const result = await sql<{ notes: number; events: number; retired: number }>`SELECT
      (SELECT count(*)::int FROM memories.entries) notes, count(*)::int events,
      count(*) FILTER (WHERE snapshot->>'retiredAt' IS NOT NULL)::int retired FROM memories.knowledge_events`.execute(
      db,
    )
    expect(result.rows[0]).toEqual({ notes: 2, events: 2, retired: 1 })
    await sql`UPDATE memories.knowledge_events SET completed_at = now()`.execute(db)
  })

  it('versions material edits and retirement, while access timestamps do not enqueue work', async () => {
    const id = await seed()
    await sql`UPDATE memories.entries SET last_accessed_at = now() WHERE id = ${id}::uuid`.execute(db)
    expect((await eventFor(id)).revision).toBe('1')
    await sql`UPDATE memories.entries SET metadata = metadata || '{"repository":"another/repo"}'::jsonb WHERE id = ${id}::uuid`.execute(
      db,
    )
    expect((await eventFor(id)).revision).toBe('2')
    await sql`UPDATE memories.entries SET retired_at = now(), retirement_reason = 'superseded' WHERE id = ${id}::uuid`.execute(
      db,
    )
    expect((await eventFor(id)).revision).toBe('3')
    await complete(id)
  })

  it('concurrent workers claim only the first unfinished revision for a note', async () => {
    const id = await seed()
    await sql`UPDATE memories.entries SET content = 'Updated Ceph architecture.' WHERE id = ${id}::uuid`.execute(db)
    const claims = (await Promise.all(Array.from({ length: 8 }, () => claimKnowledgeEvent(db)))).filter(Boolean)
    expect(claims).toHaveLength(1)
    expect(claims[0]!.revision).toBe('1')
    await complete(id)
  })

  it('recovers acceptance-before-ack crashes using the same external operation ID', async () => {
    const id = await seed()
    const event = (await claimKnowledgeEvent(db))!
    const operations = new Set<string>()
    let submissions = 0
    const request = vi.fn(async (path: string, body?: unknown) => {
      if (path.startsWith('/operations/'))
        return { status: operations.has(event.operation_id) ? 'completed' : 'not_found' }
      if (path === '/memories') {
        submissions++
        const input = body as { operation_id: string }
        operations.add(input.operation_id)
        throw new Error('connection lost after acceptance')
      }
      return null
    }) as ReturnType<typeof createHindsightClient>['request']
    await expect(processKnowledgeEvent(db, { request }, event)).rejects.toThrow('connection lost')
    await sql`UPDATE memories.knowledge_events SET lease_until = now() - interval '1 second' WHERE note_id = ${id}::uuid`.execute(
      db,
    )
    const recovered = (await claimKnowledgeEvent(db))!
    expect(recovered.operation_id).toBe(event.operation_id)
    expect(recovered.lease_token).not.toBe(event.lease_token)
    await processKnowledgeEvent(db, { request }, recovered)
    expect(submissions).toBe(1)
    const references = [{ id, revision: recovered.revision, checksum: recovered.checksum }]
    expect(await validateKnowledgeSources(db, references)).toHaveLength(1)
  })

  it('fences expired acknowledgements and blocks retired sources before remote cleanup', async () => {
    const id = await seed()
    const old = (await claimKnowledgeEvent(db))!
    await sql`UPDATE memories.knowledge_events SET lease_until = now() - interval '1 second' WHERE note_id = ${id}::uuid`.execute(
      db,
    )
    const current = (await claimKnowledgeEvent(db))!
    const request = vi.fn(async () => ({ status: 'completed' })) as ReturnType<typeof createHindsightClient>['request']
    await processKnowledgeEvent(db, { request }, old)
    const result = await sql<{
      completed: boolean
    }>`SELECT completed_at IS NOT NULL AS completed FROM memories.knowledge_events WHERE id = ${old.id}::bigint`.execute(
      db,
    )
    expect(result.rows[0]!.completed).toBe(false)
    await processKnowledgeEvent(db, { request }, current)
    const refs = [{ id, revision: current.revision, checksum: current.checksum }]
    expect(await validateKnowledgeSources(db, refs, { repository: 'another/repo' })).toHaveLength(0)
    expect(await validateKnowledgeSources(db, refs, { repository: 'proompteng/lab' })).toHaveLength(1)
    await sql`UPDATE memories.entries SET retired_at = now(), retirement_reason = 'superseded' WHERE id = ${id}::uuid`.execute(
      db,
    )
    expect(await validateKnowledgeSources(db, refs)).toHaveLength(0)
    const tombstone = (await claimKnowledgeEvent(db))!
    const deleted: string[] = []
    const deleteClient = {
      request: vi.fn(async (path: string) => {
        deleted.push(path)
        return null
      }) as ReturnType<typeof createHindsightClient>['request'],
    }
    await processKnowledgeEvent(db, deleteClient, tombstone)
    expect(deleted).toContain(`/documents/${encodeURIComponent(`${id}:1`)}`)
  })

  it('maps hydrated fact citations to canonical notes and publishes a current page', async () => {
    const id = await seed()
    const uncitedId = await seed()
    const event = await complete(id)
    const uncitedEvent = await complete(uncitedId)
    const item = knowledgeRetainItem(event)
    const uncitedItem = knowledgeRetainItem(uncitedEvent)
    const first = { id: crypto.randomUUID(), document_id: item.document_id, metadata: item.metadata }
    const second = { ...first, id: crypto.randomUUID() }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/memories/recall')) return Response.json({ results: [first, uncitedItem] })
        const body = JSON.parse(String(init?.body))
        expect(body.budget).toBe('low')
        expect(body.max_tokens).toBe(1024)
        expect(body.include).toEqual({ facts: {} })
        expect(body.tag_groups[1]).toEqual({ tags: [`source:${id}:1`, `source:${uncitedId}:1`], match: 'any_strict' })
        return Response.json({
          text: `Ceph stores volumes (${first.id}, 2026-12-13). Evidence: ${second.id}.`,
          based_on: { memories: [first, second] },
        })
      }),
    )
    try {
      const page = await readKnowledgePage(db, {
        repository: 'proompteng/lab',
        name: 'canonical-citations',
        query: 'storage',
      })
      expect(page.state).toBe('current')
      expect(page.text).toBe(`Ceph stores volumes (${id}, 2026-12-13). Evidence: ${id}.`)
      expect(page.refreshedAt).toBeTruthy()
      expect((page.evidence as Array<{ id: string }>).map((source) => source.id)).toEqual([id, uncitedId])
      // Uncited members of the allowlist still fence a saved synthesis.
      await sql`UPDATE memories.entries SET retired_at = now(), retirement_reason = 'superseded' WHERE id = ${uncitedId}::uuid`.execute(
        db,
      )
      const stale = await readKnowledgePage(db, { repository: 'proompteng/lab', name: 'canonical-citations' })
      expect(stale.state).toBe('stale')
      expect(stale.text).toBeUndefined()
      await complete(uncitedId)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects missing, malformed, or out-of-allowlist fact provenance', async () => {
    const id = await seed()
    const foreignId = await seed()
    const item = knowledgeRetainItem(await complete(id))
    const foreign = knowledgeRetainItem(await complete(foreignId))
    const fact = { id: crypto.randomUUID(), document_id: item.document_id, metadata: item.metadata }
    const cases = [
      { memories: undefined, message: 'no verifiable source facts' },
      { memories: [], message: 'no verifiable source facts' },
      { memories: [{ ...fact, document_id: null }], message: 'outside the validated source allowlist' },
      {
        memories: [{ ...fact, metadata: { ...fact.metadata, content_hash: '0'.repeat(64) } }],
        message: 'outside the validated source allowlist',
      },
      {
        memories: [{ ...fact, document_id: foreign.document_id, metadata: foreign.metadata }],
        message: 'outside the validated source allowlist',
      },
    ]
    try {
      for (const testCase of cases) {
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string | URL | Request) =>
            String(url).endsWith('/memories/recall')
              ? Response.json({ results: [fact] })
              : Response.json({ text: `Storage (${fact.id}).`, based_on: { memories: testCase.memories } }),
          ),
        )
        await expect(reflectKnowledge(db, { query: 'storage', repository: 'proompteng/lab' })).rejects.toThrow(
          testCase.message,
        )
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects reflection when any allowed source retires during generation', async () => {
    const id = await seed()
    const event = await complete(id)
    const item = knowledgeRetainItem(event)
    const fact = { document_id: item.document_id, metadata: item.metadata }
    expect(sourceReference(fact)).toEqual({ id, revision: '1', checksum: event.checksum })
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      if (String(_url).endsWith('/memories/recall')) return Response.json({ results: [fact] })
      expect(body.tag_groups[1]).toEqual({ tags: [`source:${id}:1`], match: 'any_strict' })
      expect(body.fact_types).toEqual(['world', 'experience'])
      expect(body.exclude_mental_models).toBe(true)
      await sql`UPDATE memories.entries SET retired_at = now(), retirement_reason = 'superseded' WHERE id = ${id}::uuid`.execute(
        db,
      )
      return Response.json({ text: 'A now stale storage answer.' })
    })
    vi.stubGlobal('fetch', fetcher)
    await expect(reflectKnowledge(db, { query: 'storage', repository: 'proompteng/lab' })).rejects.toThrow(
      'changed during synthesis',
    )
    vi.unstubAllGlobals()
    await complete(id)
  })

  it('withholds a cached page after source revision or scope changes', async () => {
    const id = await seed()
    const event = await complete(id)
    const evidence = await validateKnowledgeSources(db, [{ id, revision: '1', checksum: event.checksum }])
    await sql`INSERT INTO memories.knowledge_pages(repository, name, query, body, evidence)
      VALUES ('proompteng/lab', 'test', 'storage', 'Current Ceph evidence.', ${JSON.stringify(evidence)}::jsonb)`.execute(
      db,
    )
    expect((await readKnowledgePage(db, { repository: 'proompteng/lab', name: 'test' })).state).toBe('current')
    await sql`UPDATE memories.entries SET content = 'Superseding storage design.' WHERE id = ${id}::uuid`.execute(db)
    const page = await readKnowledgePage(db, { repository: 'proompteng/lab', name: 'test' })
    expect(page.state).toBe('stale')
    expect(page.text).toBeUndefined()
    await complete(id)
  })
})
