import { sql } from 'kysely'

import type { Db } from './db'
import { reflectKnowledge, validateKnowledgeSources, type KnowledgeSource } from './memory-knowledge'

export type KnowledgePageInput = {
  repository: string
  name?: string
  query?: string
  refresh?: boolean
}
type Page = {
  id: string
  repository: string
  name: string
  query: string
  body: string | null
  evidence: KnowledgeSource[]
  refreshed_at: Date | null
  last_error: string | null
}

export const readKnowledgePage = async (
  db: Db,
  input: KnowledgePageInput,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> => {
  if (!input.name) {
    const pages = await sql<{ name: string; query: string; refreshedAt: Date | null; lastError: string | null }>`
      SELECT name, query, refreshed_at AS "refreshedAt", last_error AS "lastError"
      FROM memories.knowledge_pages WHERE repository = ${input.repository} ORDER BY name
    `.execute(db)
    return { repository: input.repository, pages: pages.rows }
  }
  if (input.query) {
    await sql`
      INSERT INTO memories.knowledge_pages(repository, name, query)
      VALUES (${input.repository}, ${input.name}, ${input.query})
      ON CONFLICT (repository, name) DO UPDATE SET query = EXCLUDED.query,
        body = NULL, evidence = '[]'::jsonb, refresh_after = now()
      WHERE memories.knowledge_pages.query IS DISTINCT FROM EXCLUDED.query
    `.execute(db)
  }
  if (input.refresh || input.query) await refreshKnowledgePage(db, input.repository, input.name, signal)
  const result = await sql<Page>`SELECT * FROM memories.knowledge_pages
    WHERE repository = ${input.repository} AND name = ${input.name}`.execute(db)
  const page = result.rows[0]
  if (!page) throw new Error('Knowledge page not found.')
  const evidence = await validateKnowledgeSources(db, page.evidence, { repository: input.repository })
  const current = Boolean(page.body) && evidence.length > 0 && evidence.length === page.evidence.length
  return {
    id: page.id,
    repository: page.repository,
    name: page.name,
    query: page.query,
    state: current ? 'current' : 'stale',
    refreshedAt: page.refreshed_at,
    ...(current
      ? { text: page.body, evidence }
      : { message: 'Source evidence changed or is still being indexed. Refresh is pending.' }),
  }
}

export const refreshKnowledgePage = async (db: Db, repository: string, name: string, signal?: AbortSignal) => {
  const claimed = await sql<Page & { lease_token: string }>`
    UPDATE memories.knowledge_pages SET lease_token = gen_random_uuid(), lease_until = now() + interval '10 minutes'
    WHERE repository = ${repository} AND name = ${name} AND (lease_until IS NULL OR lease_until < now())
    RETURNING *
  `.execute(db)
  const page = claimed.rows[0]
  if (!page) return
  try {
    const answer = await reflectKnowledge(db, { repository, query: page.query }, signal)
    await sql`
      UPDATE memories.knowledge_pages SET body = ${answer.text}, evidence = ${JSON.stringify(answer.evidence)}::jsonb,
        refreshed_at = now(), refresh_after = now() + interval '15 minutes', last_error = NULL,
        lease_token = NULL, lease_until = NULL
      WHERE id = ${page.id}::uuid AND lease_token = ${page.lease_token}::uuid AND query = ${page.query}
    `.execute(db)
  } catch (error) {
    await sql`UPDATE memories.knowledge_pages SET last_error = 'refresh_failed', refresh_after = now() + interval '5 minutes',
      lease_token = NULL, lease_until = NULL WHERE id = ${page.id}::uuid AND lease_token = ${page.lease_token}::uuid`.execute(
      db,
    )
    throw error
  }
}

export const refreshNextKnowledgePage = async (db: Db) => {
  // Every repository in the canonical corpus receives a maintained knowledge
  // page. Existing/custom page definitions are preserved on subsequent passes.
  await sql`
    INSERT INTO memories.knowledge_pages(repository, name, query)
    SELECT DISTINCT metadata->>'repository', 'engineering',
      'Summarize the architecture, operational lessons, important decisions and unresolved issues of this repository. Cite dated evidence and distinguish historical decisions from current state.'
    FROM memories.entries WHERE retired_at IS NULL AND metadata->>'repository' IS NOT NULL
    ON CONFLICT (repository, name) DO NOTHING
  `.execute(db)
  const result = await sql<{ repository: string; name: string }>`
    SELECT repository, name FROM memories.knowledge_pages WHERE refresh_after <= now()
      AND (lease_until IS NULL OR lease_until < now()) ORDER BY refresh_after LIMIT 1
  `.execute(db)
  const page = result.rows[0]
  if (page) await refreshKnowledgePage(db, page.repository, page.name)
}
